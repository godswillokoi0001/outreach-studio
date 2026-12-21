import assert from "node:assert/strict";
import test from "node:test";
import { composeInitialServer, validateEmailQuality } from "./compose";
import { composeDraftMessageId } from "./pipeline-client";
import { resolveSenderEmail, selectComposeQueue } from "./compose-batch";
import { LLMGatewayError } from "./llm/gateway";
import { resetGatewayCachesForTests, seedGatewayCachesForTests, encryptGatewayKey } from "./llm/store";
import { clearRouterStateForTests } from "./llm/router";
import { runProtocol } from "./protocol/pipeline";
import type { AdminAiKeyRecord, AdminAiSettings, GatewayModelConfig } from "./llm/types";
import type { CampaignConfig, Lead, ResearchResult, Settings } from "./types";

function adminSettings(): AdminAiSettings {
  return {
    id: "default",
    masterMode: "auto",
    strategy: "balanced",
    fallbackChain: [],
    updatedAt: new Date().toISOString(),
  };
}

function adminKey(
  id: string,
  provider: AdminAiKeyRecord["provider"],
  modelId: string,
): AdminAiKeyRecord {
  const { encryptedKey, maskedKey } = encryptGatewayKey(`test-key-${id}`);
  const now = new Date().toISOString();
  const model: GatewayModelConfig = {
    id: modelId,
    displayName: modelId,
    enabled: true,
    seats: ["smart", "balanced", "fast"],
    capabilities: { json: true, tools: true, vision: false, reasoning: false },
  };
  return {
    id,
    provider,
    label: `${provider}-${id}`,
    encryptedKey,
    maskedKey,
    accountId: null,
    baseUrl: null,
    enabled: true,
    models: [model],
    rpmLimit: 60,
    rpdLimit: 5000,
    healthStatus: "healthy",
    cooldownUntil: null,
    cooldownStep: 0,
    lastError: null,
    lastCheckedAt: now,
    createdAt: now,
    updatedAt: now,
  };
}

function seedAuto(ownerId: string, keys: AdminAiKeyRecord[]): void {
  resetGatewayCachesForTests();
  clearRouterStateForTests();
  seedGatewayCachesForTests({
    adminSettings: adminSettings(),
    adminKeys: keys,
    userSettings: {
      [ownerId]: {
        ownerId,
        mode: "system_auto",
        activeKeyId: null,
        activeProvider: null,
        activeModel: null,
        fallbackToSystemAuto: false,
        updatedAt: new Date().toISOString(),
      },
    },
    userKeys: { [ownerId]: [] },
  });
}

const NOW = new Date().toISOString();

const VERIFIED_RESEARCH = {
  business_name_confirmed: true,
  industry: "Dental",
  summary: "Harbor Dental offers family dentistry with an online booking page.",
  website_status: "reachable",
  website_facts: ["Live site reachable at https://harbordental.com (HTTP 200)."],
  verified_facts: [],
  findings: [],
  inferences: [],
  opportunities: [],
  recommended_angle: "mobile booking friction",
  confidence: 82,
  insufficient_data: false,
  notes: "",
  research_status: "verified",
  checked_at: NOW,
  appreciation_hooks: ["Their new-patient page keeps families informed before the first visit."],
  verified_site_issues: [
    {
      category: "performance_mobile",
      issue: "No mobile viewport",
      fix: "Add a viewport meta tag",
      evidence_type: "dom_verified",
      proof: "Live HTML had no viewport meta tag.",
      source_url: "https://harbordental.com/",
      checked_at: NOW,
    },
    {
      category: "layout_visual",
      issue: "Booking takes six taps on mobile",
      fix: "Shorten the booking path",
      evidence_type: "dom_verified",
      proof: "Booking flow measured at six taps from the hero.",
      source_url: "https://harbordental.com/",
      checked_at: NOW,
    },
  ],
  audit_evidence: [
    {
      evidence_type: "dom_visible",
      issue: "No mobile viewport",
      proof: "Live HTML had no viewport meta tag.",
      source_url: "https://harbordental.com/",
      checked_at: NOW,
    },
  ],
} as unknown as ResearchResult;

const LIMITED_RESEARCH = {
  business_name_confirmed: true,
  industry: "Dental",
  summary: "No public website was available for this prospect, so no site observations were made.",
  website_status: "no_site_known",
  website_facts: [],
  verified_facts: [],
  findings: [],
  inferences: [],
  opportunities: [],
  recommended_angle: "Lead with a specific observation about their business, not generic praise.",
  confidence: 30,
  insufficient_data: true,
  notes: "",
  research_status: "limited_public_info",
  checked_at: NOW,
  appreciation_hooks: [],
  verified_site_issues: [],
  audit_evidence: [],
} as unknown as ResearchResult;

const CAMPAIGN = {
  id: "camp-1",
  objective: "Book site audits",
  services: ["site audit"],
  tone: "direct",
  extra_instructions: "",
  identity: "personal",
} as unknown as CampaignConfig;

const SETTINGS = {
  sender_name: "Alex Rivera",
  sender_role: "Founder",
  sender_company: "",
  sender_email: "",
  include_opt_out_footer: false,
  physical_address: "",
} as unknown as Settings;

function leadWithResearch(research: ResearchResult | null, website = ""): Lead {
  return {
    id: "lead-1",
    ownerId: "owner-drafting",
    campaign_id: "camp-1",
    business: "Harbor Dental",
    contact_name: null,
    role: "Office Manager",
    email: "office@harbordental.com",
    website,
    status: "qualified",
    score: 85,
    research,
    research_at: NOW,
  } as unknown as Lead;
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function draftResponse(body: { subject: string; body: string; rationale?: string }) {
  const payload = {
    template_id: "T1",
    subject: body.subject,
    body: body.body,
    angle: "mobile booking friction",
    rationale: body.rationale ?? "Verified mobile observation from the site audit.",
    service: "site audit",
    evidence: ["booking page takes six taps"],
  };
  return jsonResponse({ choices: [{ message: { content: JSON.stringify(payload) } }] });
}

const PASSING_DRAFT_BODY =
  "Hi there,\n\n" +
  "Harbor Dental's new-patient page makes one thing clear: your team cares about keeping families informed, and your booking flow is where that breaks down — a visitor needs six taps before they can pick a time, and on a phone most stop at step two.\n\n" +
  "Your team likely never sees those dropped requests.\n\n" +
  "If you want, a short teardown of your booking flow can show exactly where visitors leave.\n\n" +
  "Worth a look?";

test("invalid JSON from the first provider fails over to the next healthy provider and returns a usable draft", async () => {
  const prevFetch = globalThis.fetch;
  const ownerId = "owner-drafting-failover";
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "Sure! Here is your email: not valid json" } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return draftResponse({ subject: "quick mobile check", body: PASSING_DRAFT_BODY });
  }) as typeof fetch;

  try {
    seedAuto(ownerId, [
      adminKey("adm_groq", "groq", "llama-3.3-70b-versatile"),
      adminKey("adm_cerebras", "cerebras", "llama-3.3-70b"),
    ]);
    const composed = await composeInitialServer(
      leadWithResearch(VERIFIED_RESEARCH, "https://harbordental.com"),
      VERIFIED_RESEARCH,
      CAMPAIGN,
      SETTINGS,
      "We fix mobile booking drop-off for dental practices.",
      undefined,
      { ownerId },
    );
    assert.ok(calls >= 2, "an invalid JSON reply must trigger a provider failover call");
    assert.equal(composed.check?.passed, true, composed.check?.issues.join("; "));
    assert.equal(composed.needs_attention, undefined);
    assert.ok(composed.provider && composed.model, "the winning provider/model must be reported");
    assert.equal(typeof composed.latency_ms, "number");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
  }
});

test("an empty provider response fails over instead of returning an empty email", async () => {
  const prevFetch = globalThis.fetch;
  const ownerId = "owner-drafting-empty";
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return jsonResponse({ choices: [{ message: { content: "   " } }] });
    }
    return draftResponse({ subject: "quick mobile check", body: PASSING_DRAFT_BODY });
  }) as typeof fetch;

  try {
    seedAuto(ownerId, [
      adminKey("adm_groq2", "groq", "llama-3.3-70b-versatile"),
      adminKey("adm_cerebras2", "cerebras", "qwen-3-32b"),
    ]);
    const composed = await composeInitialServer(
      leadWithResearch(VERIFIED_RESEARCH, "https://harbordental.com"),
      VERIFIED_RESEARCH,
      CAMPAIGN,
      SETTINGS,
      "",
      undefined,
      { ownerId },
    );
    assert.ok(calls >= 2);
    assert.equal(composed.check?.passed, true, composed.check?.issues.join("; "));
    assert.ok(composed.body.trim().length > 0);
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
  }
});

test("when every provider is unavailable, drafting fails with a clear gateway error (never a silent fake draft)", async () => {
  const prevFetch = globalThis.fetch;
  const ownerId = "owner-drafting-down";
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: "Service unavailable" } }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

  try {
    seedAuto(ownerId, [adminKey("adm_down", "groq", "llama-3.3-70b-versatile")]);
    await assert.rejects(
      () =>
        composeInitialServer(
          leadWithResearch(VERIFIED_RESEARCH, "https://harbordental.com"),
          VERIFIED_RESEARCH,
          CAMPAIGN,
          SETTINGS,
          "",
          undefined,
          { ownerId },
        ),
      (err: unknown) => {
        assert.ok(err instanceof LLMGatewayError, "must surface as a provider error, not a content verdict");
        assert.ok(String(err.message).length > 0);
        return true;
      },
    );
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
  }
});

test("a provider outage during corrective retry preserves the generated draft and flags the provider error", async () => {
  const prevFetch = globalThis.fetch;
  const ownerId = "owner-drafting-retry-outage";
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return draftResponse({
        subject: "quick note",
        body: "Hi there,\n\nI came across your website and wanted to reach out. Would a quick chat make sense?",
      });
    }
    return new Response(JSON.stringify({ error: { message: "Too many requests" } }), {
      status: 429,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    seedAuto(ownerId, [adminKey("adm_retry", "groq", "llama-3.3-70b-versatile")]);
    const composed = await composeInitialServer(
      leadWithResearch(VERIFIED_RESEARCH, "https://harbordental.com"),
      VERIFIED_RESEARCH,
      CAMPAIGN,
      SETTINGS,
      "",
      undefined,
      { ownerId },
    );
    assert.ok(composed.body.includes("I came across"), "the generated content must be preserved");
    assert.equal(composed.needs_attention, true);
    assert.equal(composed.check?.passed, false);
    assert.ok((composed.check?.issues ?? []).length > 0, "the quality failure must carry explicit reasons");
    assert.ok(composed.validation_provider_error, "the provider failure must be reported separately");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
  }
});

test("the best usable draft is kept when later regenerations are worse", async () => {
  const prevFetch = globalThis.fetch;
  const ownerId = "owner-drafting-best";
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      // One single issue (one banned word) and otherwise clean.
      return draftResponse({
        subject: "quick mobile check",
        body: `${PASSING_DRAFT_BODY}\n\nWe can leverage this.`,
      });
    }
    if (calls === 2) {
      return draftResponse({
        subject: "A fresh homepage concept for Harbor Dental",
        body: "Hi ,\n\nI wanted to reach out. hope this email finds you well. Best, Alex",
      });
    }
    return new Response(JSON.stringify({ error: { message: "Service unavailable" } }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    seedAuto(ownerId, [adminKey("adm_best", "groq", "llama-3.3-70b-versatile")]);
    const composed = await composeInitialServer(
      leadWithResearch(VERIFIED_RESEARCH, "https://harbordental.com"),
      VERIFIED_RESEARCH,
      CAMPAIGN,
      SETTINGS,
      "",
      undefined,
      { ownerId },
    );
    assert.ok(calls >= 2);
    assert.equal(composed.needs_attention, true);
    assert.ok(
      composed.body.includes("Harbor Dental's new-patient page"),
      "the first draft (fewer issues) must win over the worse regeneration",
    );
    assert.ok(!composed.body.includes("hope this email finds you well"), "the worse draft must not replace it");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
  }
});

test("missing research (limited public info) still drafts an honest observation-free email and passes the protocol", async () => {
  const prevFetch = globalThis.fetch;
  const ownerId = "owner-drafting-limited";
  const body =
    "Hi there,\n\n" +
    "Caring for patients in your community is demanding work, and it is clear your team shows up for people every day. Many practices lose new patients before the first visit simply because the first step to book is hard to find on a phone.\n\n" +
    "Where it slips: a short, clear booking link on the first screen would make that step easy for a first-time visitor. It takes one simple change, and your front desk sees the benefit in booked appointments.\n\n" +
    "Would you be open to a short example of how that could read?";
  globalThis.fetch = (async () =>
    draftResponse({ subject: "A simpler way to book", body, rationale: "Honest note without site claims." })) as typeof fetch;

  try {
    seedAuto(ownerId, [adminKey("adm_limited", "groq", "llama-3.3-70b-versatile")]);
    const composed = await composeInitialServer(
      leadWithResearch(null, ""),
      LIMITED_RESEARCH,
      CAMPAIGN,
      SETTINGS,
      "",
      undefined,
      { ownerId },
    );
    assert.equal(composed.protocol?.passed, true, composed.check?.issues.join("; "));
    assert.equal(composed.needs_attention, undefined, composed.check?.issues.join("; "));
    assert.equal(validateEmailQuality({
      subject: composed.subject,
      body: composed.body,
      kind: "initial",
      research: LIMITED_RESEARCH,
      includeOptOutFooter: false,
    }).passed, true);
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
  }
});

test("protocol refuses a draft flagged for manual research but accepts an honest limited record", () => {
  const base = {
    message: { id: "draft_1", subject: "A simpler way to book", body: "Hi there,\n\nA short note. Worth a look?", kind: "initial" as const, status: "pending_approval" },
    lead: { id: "lead-1", business: "Harbor Dental", email: "office@harbordental.com", research: LIMITED_RESEARCH as never },
    senderName: "Alex Rivera",
    intent: "draft" as const,
  };
  const limited = runProtocol(base);
  const stage2 = limited.stages.find((stage) => stage.stage === 2);
  assert.equal(stage2?.passed, true, stage2?.reasons.join("; "));
  assert.equal(limited.passed, true, limited.stages.flatMap((s) => s.reasons).join("; "));

  const manual = runProtocol({
    ...base,
    lead: {
      ...base.lead,
      research: { ...LIMITED_RESEARCH, needs_manual_research: true, manual_research_reason: "thin" } as never,
    },
  });
  assert.equal(manual.stages.find((stage) => stage.stage === 2)?.passed, false);

  const noResearch = runProtocol({ ...base, lead: { ...base.lead, research: null } });
  assert.equal(noResearch.stages.find((stage) => stage.stage === 2)?.passed, false);
});

test("bulk drafting keeps leads whose research blob was omitted from the list read", () => {
  // listLeads projects columns without `research`, so every queued lead arrives
  // with research: undefined. That must never drop the lead from the queue.
  const leads = Array.from({ length: 12 }, (_, index) =>
    ({
      id: `lead-${index}`,
      campaign_id: "camp-1",
      business: `Prospect ${index}`,
      email: `office${index}@prospect${index}.org`,
      email_norm: `office${index}@prospect${index}.org`,
      email_verified: true,
      status: "qualified",
      research: undefined,
    }) as unknown as Lead,
  );
  const queue = selectComposeQueue({ leads, messages: [], campaignId: "camp-1", limit: 10 });
  assert.equal(queue.length, 10, "ten queued leads must all be draftable");
  assert.equal(queue.every((lead) => lead.id.startsWith("lead-")), true);
});

test("bulk drafting queue skips live drafts, retries failed ones and never mixes campaigns", () => {
  const leads = [
    { id: "l1", email: "office@church1.org", email_norm: "office@church1.org", email_verified: true, campaign_id: "camp-1", status: "qualified" },
    { id: "l2", email: "office@church2.org", email_norm: "office@church2.org", email_verified: true, campaign_id: "camp-1", status: "qualified" },
    { id: "l3", email: "office@church3.org", email_norm: "office@church3.org", email_verified: true, campaign_id: "camp-1", status: "qualified" },
    { id: "l4", email: "office@church4.org", email_norm: "office@church4.org", email_verified: true, campaign_id: "camp-2", status: "qualified" },
    { id: "l5", email: "office@church5.org", email_norm: "office@church5.org", email_verified: true, campaign_id: "camp-1", status: "researched" },
  ] as unknown as Lead[];
  const messages = [
    { lead_id: "l1", kind: "initial", status: "pending_approval" },
    { lead_id: "l2", kind: "initial", status: "failed" },
    { lead_id: "l3", kind: "followup", status: "pending_approval" },
  ] as unknown as Parameters<typeof selectComposeQueue>[0]["messages"];
  const queue = selectComposeQueue({ leads, messages, campaignId: "camp-1", limit: 10 });
  assert.deepEqual(queue.map((lead) => lead.id), ["l2", "l3"]);
});

test("sender identity falls back to the connected Gmail address and never needs Gmail for drafting", () => {
  assert.equal(resolveSenderEmail("", "owner@gmail.com"), "owner@gmail.com");
  assert.equal(resolveSenderEmail("  sender@studio.com ", "owner@gmail.com"), "sender@studio.com");
  assert.equal(resolveSenderEmail("", ""), "");
  assert.equal(resolveSenderEmail("", "not-an-email"), "");
});

test("draft message ids are deterministic so retries update the same row instead of duplicating", () => {
  const a = composeDraftMessageId("lead-abc", "camp-1", "initial", 1);
  const b = composeDraftMessageId("lead-abc", "camp-1", "initial", 1);
  const otherKind = composeDraftMessageId("lead-abc", "camp-1", "followup", 1);
  const otherLead = composeDraftMessageId("lead-xyz", "camp-1", "initial", 1);
  assert.equal(a, b);
  assert.notEqual(a, otherKind);
  assert.notEqual(a, otherLead);
  assert.ok(a.startsWith("draft_"));
  assert.ok(a.length <= 128);
});
