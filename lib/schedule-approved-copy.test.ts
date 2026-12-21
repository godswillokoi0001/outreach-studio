import assert from "node:assert/strict";
import test from "node:test";
import { contentHash } from "./gatekeeper/hash";
import { __configurePromoteDepsForTests, resolveAndPromote } from "./promote-server";
import { __configureEmailRewriteStoreForTests } from "./email-rewrite-server";

const GOOD_SUBJECT = "A quick idea for Grace";
const GOOD_BODY =
  "Hi Shane,\n\nYour food pantry serves 200 families every week, and that steady care is rare.\n\nLooking at how people reach you on a phone, the menu is unusable: the tap targets are 18px, so visitors can't find your service times.\n\nI help churches fix exactly that. Would you like me to send a quick example?\n\nBest,\nGodswill Okoi";
const GENERIC_BODY =
  "Hi there,\n\nI noticed your church website could be better. We help churches like yours grow online with many services.\n\nWarm regards,\nSarah Lee";

function fixture(rowsInit: Record<string, { subject: string; body: string; hash?: string }>) {
  const now = new Date().toISOString();
  const rows = new Map<string, Record<string, unknown>>();
  for (const [id, copy] of Object.entries(rowsInit)) {
    rows.set(id, {
      id,
      ownerId: "owner_exact",
      lead_id: `lead_${id}`,
      campaign_id: null,
      step: 1,
      kind: "initial",
      subject: copy.subject,
      body: copy.body,
      angle: null,
      rationale: null,
      service: null,
      status: "approved",
      gmail_id: null,
      thread_id: null,
      rfc_message_id: null,
      sent_at: null,
      error: null,
      approved_at: now,
      gatekeeper_status: "passed",
      gatekeeper_verified_hash: copy.hash ?? contentHash(copy.subject, copy.body),
      gatekeeper_report: { verifiedContentHash: copy.hash ?? contentHash(copy.subject, copy.body) },
      scheduled_for: null,
      created_at: now,
      updated_at: now,
    });
  }
  const leads = Object.keys(rowsInit).map((id) => ({
    id: `lead_${id}`,
    ownerId: "owner_exact",
    business: "Grace Community Church",
    contact_name: "Shane",
    role: "Pastor",
    contact_name_verified: true,
    email: "dlanier@christcentralchurch.com",
    website: "https://gracechurch.org",
    contact_name_evidence: { sourceUrl: "https://gracechurch.org/about", quote: "Shane Miller, Lead Pastor", matchedRole: "Lead Pastor", method: "live_site_quote" },
    status: "new",
    location: "Pittsburgh, PA",
    industry: "Church",
    research: {
      business_name_confirmed: true,
      industry: "Church",
      summary: "Grace Community Church runs a weekly food pantry and Sunday services.",
      checked_at: now,
      website_status: "reachable",
      website_facts: ["Live site reachable."],
      verified_facts: [{ fact: "Weekly food pantry serves 200 families", source: "https://gracechurch.org/about" }],
      findings: [],
      inferences: [],
      opportunities: [],
      recommended_angle: "",
      confidence: 70,
      insufficient_data: false,
      notes: "",
      appreciation_hooks: ["Weekly food pantry serves 200 families"],
      verified_site_issues: [{ category: "performance_mobile", severity: "major", issue: "Mobile menu is unusable", proof: "tap targets are 18px", fix: "Rebuild the navigation" }],
    },
  }));
  const workspace = {
    ownerId: "owner_exact",
    activeJobId: null,
    lastScope: "all",
    pausedForQuota: false,
    pausedMessage: null,
    kbSectionsUsed: [],
    kbGaps: [],
    crossLeadSummary: null,
    itemsByMessageId: {},
    updatedAt: now,
  };
  __configureEmailRewriteStoreForTests({
    loadOwnerSnapshot: async () =>
      ({
        messages: Array.from(rows.values()),
        leads,
        campaigns: [],
        replies: [],
        opens: [],
        userContext: { variables: { USER_NAME: "Godswill Okoi" } },
        onboarding: null,
        structuredKb: null,
        settings: { sender_name: "Godswill Okoi" },
      }) as never,
    loadWorkspace: async () => workspace as never,
    saveWorkspace: async () => undefined,
    updateMessageFields: async (_owner: string, messageId: string, patch: Record<string, unknown>) => {
      const row = rows.get(messageId);
      if (!row) return null;
      Object.assign(row, patch);
      return { id: messageId, status: row.status, subject: row.subject, body: row.body, approved_at: row.approved_at } as never;
    },
  } as never);
  return rows;
}

test("scheduling approved email queues exact approved copy/hash, never rewrites", async () => {
  const rows = fixture({ m_good: { subject: GOOD_SUBJECT, body: GOOD_BODY } });
  let rewriteCalls = 0;
  let verifyCalls = 0;
  let researchCalls = 0;
  try {
    __configurePromoteDepsForTests({
      rewrite: async () => {
        rewriteCalls += 1;
        return { passed: true, issues: [], subject: "Generic", body: GENERIC_BODY };
      },
      verifyEmail: async () => {
        verifyCalls += 1;
        throw new Error("must not hunt recipient during schedule");
      },
      ensureResearch: async (_o: string, lead: never) => {
        researchCalls += 1;
        return lead;
      },
      findDecisionMaker: async () => {
        throw new Error("must not lookup during schedule");
      },
      schedule: async (_owner: string, ids: string[]) => {
        for (const id of ids) {
          const row = rows.get(id)!;
          row.status = "scheduled";
          row.scheduled_for = "2026-12-22T15:00:00.000Z";
          row.schedule_timezone = "America/New_York";
        }
        return { scheduled: ids.length, info: "ok" };
      },
      readScheduled: async (_owner: string, ids: string[]) =>
        ids.map((id: string) => ({
          id,
          status: String(rows.get(id)?.status ?? ""),
          scheduled_for: (rows.get(id)?.scheduled_for as string) ?? null,
          schedule_timezone: "America/New_York",
          schedule_reason: null,
        })),
    } as never);

    // Client/workspace generic draft must be ignored for approved mail.
    const res = await resolveAndPromote({
      ownerId: "owner_exact",
      items: [{ messageId: "m_good", subject: "Quick idea", body: GENERIC_BODY }],
      targetStatus: "scheduled",
      attempt: 1,
      maxAttempts: 8,
    });
    assert.deepEqual(res.promotedIds, ["m_good"]);
    assert.equal(res.promoted[0]?.subject, GOOD_SUBJECT);
    assert.equal(res.promoted[0]?.body, GOOD_BODY);
    assert.equal(rows.get("m_good")?.subject, GOOD_SUBJECT);
    assert.equal(rows.get("m_good")?.body, GOOD_BODY);
    assert.equal(rewriteCalls, 0);
    assert.equal(verifyCalls, 0);
    assert.equal(researchCalls, 0);
    assert.equal(res.needsAnotherPass.length, 0);
  } finally {
    __configurePromoteDepsForTests(null);
    __configureEmailRewriteStoreForTests(null);
  }
});

test("exact approved copy failing recheck is held unchanged, no rewrite loop", async () => {
  const rows = fixture({
    m_bad: { subject: "Quick idea", body: GENERIC_BODY },
    m_hash: { subject: GOOD_SUBJECT, body: GOOD_BODY, hash: contentHash("Other", "Other body") },
  });
  let rewriteCalls = 0;
  try {
    __configurePromoteDepsForTests({
      rewrite: async () => {
        rewriteCalls += 1;
        return { passed: true, issues: [], subject: GOOD_SUBJECT, body: GOOD_BODY };
      },
      schedule: async () => ({ scheduled: 0, info: "must not schedule" }),
      readScheduled: async () => [],
    } as never);

    for (const id of ["m_bad", "m_hash"]) {
      const before = { subject: rows.get(id)?.subject, body: rows.get(id)?.body, status: rows.get(id)?.status };
      const res = await resolveAndPromote({
        ownerId: "owner_exact",
        items: [{ messageId: id, subject: GOOD_SUBJECT, body: GOOD_BODY }],
        targetStatus: "scheduled",
        attempt: 1,
        maxAttempts: 8,
      });
      assert.equal(res.promotedIds.length, 0, id);
      assert.equal(res.heldItems.length, 1, id);
      assert.ok(res.heldItems[0]?.reason, id);
      assert.equal(res.needsAnotherPass.length, 0, id);
      assert.equal(rows.get(id)?.subject, before.subject, id);
      assert.equal(rows.get(id)?.body, before.body, id);
      assert.equal(rows.get(id)?.status, before.status, id);
    }
    assert.equal(rewriteCalls, 0);
  } finally {
    __configurePromoteDepsForTests(null);
    __configureEmailRewriteStoreForTests(null);
  }
});
