import assert from "node:assert/strict";
import test from "node:test";
import { approvalGateRefusal, sendGateRefusal } from "./gatekeeper/approval-gate";
import {
  bulkApprovalSummaryText,
  dedupeIds,
  partitionApprovalCandidates,
  summarizeBulkApproval,
  type ApprovalCandidate,
} from "./approval";
import { assessResearchCompleteness } from "./research-completeness";
import { cleanRowValues, guardMessageWrite, resolveColumns, slimListColumns } from "./data-write";

const completeResearch = {
  summary: "Grace Church runs a food bank and Sunday services.",
  website_status: "reachable",
  insufficient_data: false,
  checked_at: "2026-12-20T10:00:00.000Z",
  verified_facts: [{ fact: "Runs a food bank", source: "https://example.org/about" }],
};
const lead = { research: completeResearch, research_at: completeResearch.checked_at, research_ok: true };

function candidate(patch: Partial<ApprovalCandidate>): ApprovalCandidate {
  return {
    id: "m1",
    lead_id: "l1",
    campaign_id: "c1",
    kind: "initial",
    step: 1,
    status: "pending_approval",
    subject: "Quick idea",
    body: "Hello, a short note.",
    gatekeeper_status: "passed",
    ...patch,
  };
}

test("only Gatekeeper-passed emails can be approved or sent", () => {
  for (const status of ["held", "blocked", "pending", "not_checked", null, undefined, "unknown", ""]) {
    assert.ok(
      approvalGateRefusal({ gatekeeperStatus: status, subject: "Hi", body: "Body" }),
      `status ${String(status)} must be refused`,
    );
    assert.ok(sendGateRefusal({ gatekeeperStatus: status, subject: "Hi", body: "Body" }));
  }
  assert.match(approvalGateRefusal({ gatekeeperStatus: "held", subject: "Hi", body: "B" }) ?? "", /held/);
  assert.match(approvalGateRefusal({ gatekeeperStatus: "blocked", subject: "Hi", body: "B" }) ?? "", /blocked/);
  assert.match(approvalGateRefusal({ gatekeeperStatus: "not_checked", subject: "Hi", body: "B" }) ?? "", /not passed/);
  assert.match(approvalGateRefusal({ gatekeeperStatus: null, subject: "Hi", body: "B" }) ?? "", /no valid Gatekeeper pass/);
  assert.equal(approvalGateRefusal({ gatekeeperStatus: "passed", subject: "Hi", body: "Body" }), null);
  assert.equal(sendGateRefusal({ gatekeeperStatus: "passed", subject: "Hi", body: "Body" }), null);
});

test("bulk approval partitions eligible vs explained skips with accurate counts", () => {
  const rows = [
    candidate({ id: "ok-1" }),
    candidate({ id: "ok-2", campaign_id: "c2" }),
    candidate({ id: "held-1", gatekeeper_status: "held" }),
    candidate({ id: "blocked-1", gatekeeper_status: "blocked" }),
    candidate({ id: "unchecked-1", gatekeeper_status: null }),
    candidate({ id: "pending-1", gatekeeper_status: "pending" }),
    candidate({ id: "approved-1", status: "approved" }),
    candidate({ id: "sent-1", status: "sent" }),
  ];
  const { eligibleIds, skipped } = partitionApprovalCandidates(rows, () => lead);
  assert.deepEqual(eligibleIds, ["ok-1", "ok-2"]); // no campaign required
  assert.equal(skipped.length, 6);
  assert.ok(skipped.every((s) => s.reason.length > 10));

  const result = summarizeBulkApproval({
    scope: "selected",
    requestedIds: rows.map((r) => r.id),
    eligibleIds,
    approvedIds: eligibleIds,
    skipped,
  });
  assert.deepEqual(result.counts, {
    requested: 8, eligible: 2, approved: 2, held: 1, blocked: 1, unchecked: 2, failed: 0, skipped: 6,
  });
  assert.match(bulkApprovalSummaryText(result), /2 of 8 approved/);
  assert.match(bulkApprovalSummaryText(result), /Nothing was sent/);

  // Campaign scope excludes other campaigns with a reason.
  const scoped = partitionApprovalCandidates(rows, () => lead, { campaignId: "c1" });
  assert.deepEqual(scoped.eligibleIds, ["ok-1"]);
  assert.ok(scoped.skipped.some((s) => s.id === "ok-2" && /different campaign/.test(s.reason)));
});

test("incomplete research blocks approval even when Gatekeeper passed", () => {
  const { eligibleIds, skipped } = partitionApprovalCandidates([candidate({})], () => ({
    research: { summary: "Thin", website_status: "not_checked", insufficient_data: true },
    research_at: null,
    research_ok: true, // stored claim must not override missing evidence
  }));
  assert.deepEqual(eligibleIds, []);
  assert.match(skipped[0].reason, /Research is incomplete/);
  assert.match(skipped[0].reason, /timestamp/);
});

test("duplicate ids are de-duplicated before approval", () => {
  assert.deepEqual(dedupeIds(["a", " a ", "b", "", null, "a"]), ["a", "b"]);
});

test("research completeness requires timestamp, website check and sourced evidence", () => {
  assert.equal(assessResearchCompleteness({ research: completeResearch }).complete, true);
  const noEvidence = assessResearchCompleteness({
    research: { ...completeResearch, verified_facts: [] },
  });
  assert.equal(noEvidence.complete, false);
  assert.ok(noEvidence.missing.some((m) => /evidence/.test(m)));
  assert.equal(assessResearchCompleteness({ research: null }).complete, false);
  const missingStamp = assessResearchCompleteness({
    research: { ...completeResearch, checked_at: undefined },
    researchAt: null,
  });
  assert.ok(missingStamp.missing.some((m) => /timestamp/.test(m)));
});

test("browser writes cannot forge Gatekeeper verdicts, but can read them", () => {
  const cleaned = cleanRowValues("messages", {
    status: "pending_approval",
    gatekeeper_status: "passed",
    gatekeeper_verified_hash: "forged",
  });
  assert.equal(cleaned.gatekeeper_status, undefined);
  assert.equal(cleaned.gatekeeper_verified_hash, undefined);
  assert.match(slimListColumns("messages", null), /gatekeeper_status/);
  assert.match(resolveColumns("messages", "id,gatekeeper_status"), /gatekeeper_status/);
  const leadCleaned = cleanRowValues("leads", { contact_name_verified: true, business: "Grace" });
  assert.equal(leadCleaned.contact_name_verified, undefined);
});

test("message write guard: approval requires pass, edits invalidate, sent is immutable", () => {
  // New row cannot be born approved.
  assert.ok(guardMessageWrite(null, { status: "approved" }).refusal);
  assert.equal(guardMessageWrite(null, { status: "pending_approval" }).refusal, null);
  assert.equal(
    guardMessageWrite(null, { status: "sent", kind: "reply", gmail_id: "g1" }).refusal,
    null,
  );
  // Unchecked/held cannot be approved or scheduled.
  for (const gatekeeper_status of ["held", "blocked", "pending", null]) {
    const existing = { status: "pending_approval", subject: "Hi", body: "Body", gatekeeper_status };
    assert.ok(guardMessageWrite(existing, { status: "approved" }).refusal);
    assert.ok(guardMessageWrite(existing, { status: "scheduled" }).refusal);
  }
  const passed = { status: "approved", subject: "Hi", body: "Body", gatekeeper_status: "passed" };
  assert.equal(guardMessageWrite(passed, { status: "scheduled" }).refusal, null);
  // Editing approved copy returns it to review and voids the pass.
  const edited = guardMessageWrite(passed, { subject: "Hi", body: "Changed body" });
  assert.equal(edited.refusal, null);
  assert.equal(edited.values.status, "pending_approval");
  assert.equal(edited.values.gatekeeper_status, "pending");
  assert.equal(edited.values.approved_at, null);
  // Edit + approve in one write still cannot approve unchecked copy.
  const sneaky = guardMessageWrite(passed, { body: "Changed", status: "approved" });
  assert.equal(sneaky.values.status, "pending_approval");
  // Sent copy is immutable; sent requires a Gmail id.
  assert.ok(guardMessageWrite({ ...passed, status: "sent" }, { body: "x" }).refusal);
  assert.ok(guardMessageWrite(passed, { status: "sent" }).refusal);
  assert.equal(guardMessageWrite(passed, { status: "sent", gmail_id: "g123" }).refusal, null);
});
