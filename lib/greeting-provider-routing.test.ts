import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { repairUnverifiedGreeting } from "./contact-name";
import { GatewayProviderError } from "./llm/providers";
import {
  clearRouterStateForTests,
  isCandidateCoolingDown,
  rankPoolCandidates,
  recordCandidateFailure,
  recoverExpiredCooldowns,
} from "./llm/router";
import {
  getProviderMeta,
  repairCustomAdminKeyRecord,
  type AdminAiKeyRecord,
  type GatewayProviderId,
} from "./llm/types";

const RESEARCH = {
  summary: "Shiloh Baptist Church runs Sunday services and a food pantry.",
  website_status: "reachable",
  insufficient_data: false,
  checked_at: new Date().toISOString(),
  verified_facts: [{ fact: "Weekly food pantry serves 200 families", source: "https://shbcwv.com/about" }],
  appreciation_hooks: ["Weekly food pantry serves 200 families"],
  verified_site_issues: [{
    category: "performance_mobile",
    severity: "major" as const,
    issue: "Mobile menu is unusable",
    proof: "tap targets are 18px",
    fix: "Rebuild the navigation",
  }],
};

function body(greeting: string): string {
  return `${greeting}\n\nYour food pantry serves 200 families every week, and that steady care is rare.\n\nLooking at how people reach you on a phone, the menu is unusable: the tap targets are 18px, so visitors can't find your service times.\n\nI help churches fix exactly that. Would you like me to send a quick example?\n\nBest,\nGodswill Okoi`;
}

test("unverified/domain greetings repair deterministically to Hello team", () => {
  for (const greeting of ["Hi Pastor New,", "Hello shbcwv.com team,", "Hi Senior Pastor,"]) {
    const repaired = repairUnverifiedGreeting(body(greeting), {
      contactName: "Dana Lanier",
      companyName: "Shiloh Baptist Church",
      role: "Senior Pastor",
      verified: false,
      website: "https://shbcwv.com",
      email: "office@shbcwv.com",
    });
    assert.equal(repaired.changed, true, greeting);
    assert.match(repaired.body, /^Hello team,/);
  }
  const verified = repairUnverifiedGreeting(body("Hi Pastor Dana,"), {
    contactName: "Dana Lanier",
    companyName: "Shiloh Baptist Church",
    role: "Senior Pastor",
    verified: true,
  });
  assert.equal(verified.changed, false);
  assert.match(verified.body, /^Hi Pastor Dana,/);
});

test("greeting-only autofix passes Gatekeeper with no AI even after AI attempts exhausted", async () => {
  const {
    applyGatekeeperFixes,
    __configureGatekeeperStoreForTests,
    __configureGatekeeperAuditForTests,
    __configureGatekeeperRecipientVerifierForTests,
  } = await import("./gatekeeper/server");
  const rows = new Map<string, Record<string, unknown>>([[
    "msg-1",
    {
      id: "msg-1",
      lead_id: "lead-1",
      subject: "A quick idea for Shiloh",
      body: body("Hi Pastor New,"),
      kind: "initial",
      status: "pending_approval",
      to_email: "office@shbcwv.com",
      gatekeeper_status: "held",
      gatekeeper_report: {
        reasons: ["Greeting uses an unverified name (Pastor New) instead of the verified contact name."],
        autoFixAttempts: 3,
        cantBeFixed: true,
      },
    },
  ]]);
  const lead = {
    id: "lead-1",
    business: "Shiloh Baptist Church",
    email: "office@shbcwv.com",
    website: "https://shbcwv.com",
    status: "qualified",
    contact_name: "Dana Lanier",
    contact_name_verified: false,
    contact_name_evidence: null,
    research: RESEARCH,
    research_at: new Date().toISOString(),
    research_ok: true,
  };
  __configureGatekeeperStoreForTests({
    loadMessages: async (_o, ids) => ids.map((id) => rows.get(id)).filter(Boolean) as Record<string, unknown>[],
    loadLeads: async () => [lead] as unknown as Record<string, unknown>[],
    loadSettings: async () => ({ sender_name: "Godswill Okoi", sender_company: "Apex Web", sender_role: "" }),
    updateMessage: async (_o, id, patch) => {
      const row = rows.get(id);
      if (!row) return null;
      Object.assign(row, patch);
      return row;
    },
    loadKnowledge: async () => ({ masterKnowledge: "", samples: "" }),
  });
  let auditCalls = 0;
  __configureGatekeeperAuditForTests(async () => {
    auditCalls += 1;
    throw new Error("AI provider unavailable");
  });
  __configureGatekeeperRecipientVerifierForTests(async () => ({
    ok: true,
    email: "office@shbcwv.com",
    previousEmail: "office@shbcwv.com",
    recovered: false,
  }));
  try {
    const result = await applyGatekeeperFixes({
      ownerId: "owner-1",
      messageIds: ["msg-1"],
      intent: "approve",
    });
    assert.deepEqual(result.ready, ["msg-1"]);
    assert.equal(result.held.length, 0);
    assert.equal(auditCalls, 0, "greeting-only repair must not call AI");
    assert.match(String(rows.get("msg-1")!.body), /^Hello team,/);
    assert.equal(rows.get("msg-1")!.gatekeeper_status, "passed");
    const report = rows.get("msg-1")!.gatekeeper_report as Record<string, unknown>;
    assert.equal(report.autoFixAttempts, 3, "deterministic repair spends no AI attempt");
    assert.ok(result.verifiedHashes["msg-1"], "ready copy is hash-pinned for approval");
  } finally {
    __configureGatekeeperStoreForTests(null);
    __configureGatekeeperAuditForTests(null);
    __configureGatekeeperRecipientVerifierForTests(null);
  }
});

function keyFor(provider: GatewayProviderId): AdminAiKeyRecord {
  const meta = getProviderMeta(provider);
  const now = new Date().toISOString();
  return {
    id: `adm_${provider}`,
    provider,
    label: meta.label,
    encryptedKey: "x",
    maskedKey: "••••",
    accountId: null,
    baseUrl: meta.baseUrl,
    enabled: true,
    models: meta.defaultModels.map((model) => ({ ...model, enabled: false })),
    rpmLimit: meta.defaultRpmLimit,
    rpdLimit: meta.defaultRpdLimit,
    healthStatus: "cooldown",
    cooldownUntil: new Date(Date.now() + 60 * 60_000).toISOString(),
    cooldownStep: 2,
    lastError: "Model was retired and has been disabled automatically.",
    lastCheckedAt: now,
    createdAt: now,
    updatedAt: now,
  };
}

test("NVIDIA/OpenRouter all-models-disabled keys self-heal and route again", () => {
  clearRouterStateForTests();
  for (const provider of ["nvidia", "openrouter"] as const) {
    const repaired = repairCustomAdminKeyRecord(keyFor(provider));
    assert.ok(repaired.models.some((model) => model.enabled), provider);
    assert.equal(repaired.healthStatus, "healthy", provider);
    assert.equal(repaired.cooldownUntil, null, provider);
    assert.equal(repaired.lastError, null, provider);

    // Even a stale unrepaired record routes on catalog defaults.
    const ranked = rankPoolCandidates({
      keys: [{ ...keyFor(provider), healthStatus: "healthy", cooldownUntil: null }],
      settings: { id: "default", masterMode: "auto", strategy: "balanced", fallbackChain: [], updatedAt: new Date().toISOString() },
      taskType: "balanced",
      estimatedTokens: 3000,
      feature: "compose",
    });
    assert.ok(ranked.some((candidate) => candidate.key.provider === provider), provider);
  }
});

test("generic model-not-found is a short pair cooldown, never permanent disable", () => {
  clearRouterStateForTests();
  const key = { ...keyFor("openrouter"), models: getProviderMeta("openrouter").defaultModels, healthStatus: "healthy" as const, cooldownUntil: null };
  const model = key.models[0].id;
  const now = Date.now();
  const failure = recordCandidateFailure(
    key,
    model,
    new GatewayProviderError("Model not found", { status: 404, modelNotFound: true }),
    now,
  );
  assert.equal(failure.healthStatus, "healthy");
  assert.equal(isCandidateCoolingDown(key, model, now + 4 * 60_000), true);
  assert.equal(isCandidateCoolingDown(key, model, now + 6 * 60_000), false);
  assert.equal(key.models[0].enabled, true);

  const gateway = readFileSync(new URL("./llm/gateway.ts", import.meta.url), "utf8");
  assert.doesNotMatch(gateway, /gErr\.status === 404 \|\| gErr\.status === 410/);
  assert.match(gateway, /gErr\.status === 410 \|\| RETIRED_MODEL_RE/);
});

test("stale transient key cooldown is capped instead of benching for hours", () => {
  const now = Date.now();
  const key = {
    ...keyFor("nvidia"),
    models: getProviderMeta("nvidia").defaultModels,
    healthStatus: "cooldown" as const,
    cooldownUntil: new Date(now + 5 * 60 * 60_000).toISOString(),
    lastError: "504 timeout",
  };
  recoverExpiredCooldowns([key], now);
  const until = Date.parse(key.cooldownUntil ?? "");
  assert.ok(until > now && until <= now + 2 * 60_000 + 1000, key.cooldownUntil ?? "");
});
