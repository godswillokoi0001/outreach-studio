import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { partitionCheckAndApprove } from "./approval";
import { contentHash } from "./gatekeeper/hash";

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

function fixture(count: number) {
  const rows = new Map<string, Record<string, unknown>>();
  const leads = new Map<string, Record<string, unknown>>();
  for (let i = 1; i <= count; i += 1) {
    rows.set(`msg-${i}`, {
      id: `msg-${i}`,
      lead_id: `lead-${i}`,
      subject: "A quick idea for Shiloh",
      body: body("Hi Pastor New,"),
      kind: "initial",
      status: "pending_approval",
      to_email: `office${i}@shbcwv.com`,
      gatekeeper_status: "held",
      gatekeeper_report: {
        reasons: ["Greeting uses an unverified name (Pastor New) instead of the verified contact name."],
        autoFixAttempts: 3,
        cantBeFixed: true,
      },
    });
    leads.set(`lead-${i}`, {
      id: `lead-${i}`,
      business: "Shiloh Baptist Church",
      email: `office${i}@shbcwv.com`,
      website: "https://shbcwv.com",
      status: "qualified",
      contact_name: "Dana Lanier",
      contact_name_verified: false,
      contact_name_evidence: null,
      research: RESEARCH,
      research_at: new Date().toISOString(),
      research_ok: true,
    });
  }
  return { rows, leads };
}

async function configure(rows: Map<string, Record<string, unknown>>, leads: Map<string, Record<string, unknown>>) {
  const server = await import("./gatekeeper/server");
  server.__configureGatekeeperStoreForTests({
    loadMessages: async (_o, ids) => ids.map((id) => rows.get(id)).filter(Boolean) as Record<string, unknown>[],
    loadLeads: async (_o, ids) => ids.map((id) => leads.get(id)).filter(Boolean) as Record<string, unknown>[],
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
  server.__configureGatekeeperAuditForTests(async () => {
    auditCalls += 1;
    throw new Error("AI provider unavailable");
  });
  server.__configureGatekeeperRecipientVerifierForTests(async (input) => ({
    ok: true,
    email: input.currentEmail ?? null,
    previousEmail: input.currentEmail ?? null,
    recovered: false,
  }) as never);
  return { server, auditCalls: () => auditCalls };
}

function reset(server: Awaited<ReturnType<typeof configure>>["server"]) {
  server.__configureGatekeeperStoreForTests(null);
  server.__configureGatekeeperAuditForTests(null);
  server.__configureGatekeeperRecipientVerifierForTests(null);
}

test("Gatekeeper check repairs greeting-only held email before any AI and hash-pins the pass", async () => {
  const { rows, leads } = fixture(1);
  const { server, auditCalls } = await configure(rows, leads);
  try {
    const result = await server.inspectGatekeeperBatch({
      ownerId: "owner-1",
      messageIds: ["msg-1"],
      intent: "approve",
    });
    assert.equal(result.passed.length, 1);
    assert.equal(result.held.length, 0);
    assert.equal(auditCalls(), 0, "greeting-only check must not call research/rewrite AI");
    const row = rows.get("msg-1")!;
    assert.match(String(row.body), /^Hello team,/);
    assert.equal(row.gatekeeper_status, "passed");
    const hash = contentHash(String(row.subject), String(row.body));
    assert.equal(row.gatekeeper_verified_hash, hash);
    assert.equal(result.passed[0].report.verifiedContentHash, hash);
    // Scheduling trusts exactly this hash/copy — no second subjective roll.
    const trusted = await server.verifyTrustedCopy({ ownerId: "owner-1", hashes: { "msg-1": hash } });
    assert.deepEqual(trusted.passed, ["msg-1"]);
  } finally {
    reset(server);
  }
});

test("bulk greeting repair releases all 66 greeting-only emails, leaves other blockers untouched", async () => {
  const { rows, leads } = fixture(66);
  // One extra email whose blocker is not greeting-only (research incomplete):
  // it must not be repaired into a pass or mutated at all.
  rows.set("msg-other", {
    id: "msg-other",
    lead_id: "lead-other",
    subject: "A quick idea for Shiloh",
    body: body("Hi Pastor New,"),
    kind: "initial",
    status: "pending_approval",
    to_email: "other@shbcwv.com",
    gatekeeper_status: "held",
    gatekeeper_report: { reasons: ["Greeting uses an unverified name.", "Research is incomplete."] },
  });
  leads.set("lead-other", {
    ...leads.get("lead-1")!,
    id: "lead-other",
    email: "other@shbcwv.com",
    research: null,
    research_ok: false,
  });
  const { server, auditCalls } = await configure(rows, leads);
  try {
    const ids = [...rows.keys()];
    const result = await server.repairGreetingBlockersBeforeApproval({ ownerId: "owner-1", messageIds: ids });
    assert.equal(result.ready.length, 66);
    assert.equal(auditCalls(), 0, "bulk greeting repair must not call AI");
    for (let i = 1; i <= 66; i += 1) {
      const row = rows.get(`msg-${i}`)!;
      assert.match(String(row.body), /^Hello team,/);
      assert.equal(row.gatekeeper_status, "passed");
      assert.equal(result.verifiedHashes[`msg-${i}`], contentHash(String(row.subject), String(row.body)));
      assert.equal(row.gatekeeper_verified_hash, result.verifiedHashes[`msg-${i}`]);
    }
    assert.ok(!result.ready.includes("msg-other"));
    assert.match(String(rows.get("msg-other")!.body), /^Hi Pastor New,/);
    assert.equal(rows.get("msg-other")!.gatekeeper_status, "held");
  } finally {
    reset(server);
  }
});

test("Check & approve partition rechecks greeting-only held, skips other held", () => {
  const partition = partitionCheckAndApprove([
    {
      id: "greeting",
      status: "pending_approval",
      gatekeeper_status: "held",
      gatekeeper_reasons: ["Greeting uses an unverified name (Pastor New)."],
    },
    {
      id: "other",
      status: "pending_approval",
      gatekeeper_status: "held",
      gatekeeper_reasons: ["Greeting uses an unverified name.", "Research is incomplete."],
    },
    { id: "unchecked", status: "pending_approval", gatekeeper_status: "not_checked" },
    { id: "passed", status: "pending_approval", gatekeeper_status: "passed" },
  ] as never);
  assert.deepEqual(partition.checkIds, ["greeting", "unchecked"]);
  assert.deepEqual(partition.passedIds, ["passed"]);
  assert.deepEqual(partition.skipped.map((s) => s.id), ["other"]);
});

test("greeting repair is wired before approve eligibility and autopilot research/rewrite", () => {
  const approval = readFileSync(new URL("./approval-server.ts", import.meta.url), "utf8");
  assert.ok(
    approval.indexOf("repairGreetingBlockersBeforeApproval") <
      approval.indexOf("partitionApprovalCandidates("),
    "approve/bulk must repair greeting blockers before eligibility partition",
  );
  const worker = readFileSync(new URL("./autopilot/worker.ts", import.meta.url), "utf8");
  const greetingAt = worker.indexOf("repairGreetingBlockersBeforeApproval({ ownerId: ctx.ownerId");
  assert.ok(greetingAt > 0);
  assert.ok(greetingAt < worker.indexOf("ensureFreshResearchForDraft(ctx.ownerId, lead, { forceRefresh: true })"));
  assert.ok(greetingAt < worker.indexOf("rewriteEmailsForOperator({"));
  const operator = readFileSync(new URL("./operator-batch-server.ts", import.meta.url), "utf8");
  assert.ok(operator.indexOf("repairGreetingBlockersBeforeApproval") < operator.indexOf("approvalGateRefusal({"));
  const store = readFileSync(new URL("./store.ts", import.meta.url), "utf8");
  assert.match(store, /"\/api\/emails\/approve"[\s\S]{0,400}timeoutMs: 55_000/);
});

test("clean Hello team greeting with stale held verdict/hash re-verifies in bulk repair", async () => {
  const { rows, leads } = fixture(66);
  for (const row of rows.values()) {
    row.body = body("Hello team,");
    row.gatekeeper_verified_hash = "0".repeat(64);
    row.gatekeeper_report = {
      reasons: ["Greeting uses an unverified name (Pastor New) instead of the verified contact name."],
      verifiedContentHash: "0".repeat(64),
      autoFixAttempts: 3,
      cantBeFixed: true,
    };
  }
  const { server, auditCalls } = await configure(rows, leads);
  try {
    const result = await server.repairGreetingBlockersBeforeApproval({
      ownerId: "owner-1",
      messageIds: [...rows.keys()],
    });
    assert.equal(result.ready.length, 66, "bulk must not stay 0/66 on stale hash");
    assert.equal(auditCalls(), 0);
    for (const row of rows.values()) {
      assert.equal(row.gatekeeper_status, "passed");
      assert.equal(row.gatekeeper_verified_hash, contentHash(String(row.subject), String(row.body)));
    }
  } finally {
    reset(server);
  }
});
