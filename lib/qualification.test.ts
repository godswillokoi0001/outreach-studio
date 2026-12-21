import assert from "node:assert/strict";
import test from "node:test";
import {
  categoryForScore,
  isInfrastructureFailureReason,
  normalizeQualification,
  scoreBandLabel,
  statusAfterQualification,
  tierForScore,
} from "./qualification";
import { isNameLabel, mapHeaders, pickBusinessName } from "./columns";
import { dedupeReasonText, partitionApprovalCandidates } from "./approval";
import type { QualificationResult, ResearchResult } from "./types";

function raw(patch: Partial<QualificationResult> = {}): QualificationResult {
  return {
    score: 0,
    category: "not_qualified",
    reasons: [],
    opportunity: "",
    value_tier: "unknown",
    recommended_service: "",
    kill_switch_triggered: true,
    disqualification_reason: "None due to infrastructure failure",
    ...patch,
  };
}

const completeResearch = {
  summary: "Grace Presbyterian serves families through a food pantry.",
  website_status: "reachable",
  insufficient_data: false,
  checked_at: "2026-12-21T08:00:00.000Z",
  verified_facts: [{ fact: "Food pantry", source: "https://gracepresbyterian.org/about" }],
} as unknown as ResearchResult;

test("infrastructure failure never disqualifies or zeroes the score", () => {
  const result = normalizeQualification(raw(), { research: null, previousScore: 62 });
  assert.equal(result.category, "needs_research");
  assert.equal(result.score, 62, "previous score is preserved");
  assert.equal(result.kill_switch_triggered, false);
  assert.equal(result.tier, undefined);
  assert.match(result.qualification_failure_reason ?? "", /infrastructure failure/i);
  assert.equal(statusAfterQualification(result, 65), "needs_research");

  const noPrevious = normalizeQualification(raw(), { research: null, previousScore: null });
  assert.equal(noPrevious.score, null, "score stays unset, never faked as 0");
});

test("zero verifiable facts / unreachable site is needs_research, not a kill switch", () => {
  for (const reason of [
    "KILL-4: zero verifiable facts",
    "Website unreachable during research",
    "Provider rate limit exceeded",
    "Limited public info available",
  ]) {
    assert.equal(isInfrastructureFailureReason(reason), true, reason);
    const result = normalizeQualification(raw({ disqualification_reason: reason }), {
      research: completeResearch,
      previousScore: null,
    });
    assert.equal(result.category, "needs_research", reason);
  }
});

test("evidence-based disqualification still disqualifies", () => {
  const optedOut = normalizeQualification(
    raw({ disqualification_reason: "Contact opted out of outreach" }),
    { research: completeResearch, previousScore: 70 },
  );
  assert.equal(optedOut.category, "not_qualified");
  assert.equal(optedOut.score, 0);
  assert.equal(statusAfterQualification(optedOut, 65), "disqualified");

  const closed = normalizeQualification(
    raw({ disqualification_reason: "Church permanently closed in 2024" }),
    { research: completeResearch, previousScore: null },
  );
  assert.equal(closed.category, "not_qualified");
});

test("score thresholds are consistent and documented", () => {
  assert.equal(tierForScore(80), "A");
  assert.equal(categoryForScore(80), "high");
  assert.equal(tierForScore(65), "B");
  assert.equal(categoryForScore(65), "medium");
  // 55 and 62 are both low / tier C; 50 is the low-fit floor.
  for (const score of [50, 55, 62, 64]) {
    assert.equal(tierForScore(score), "C", String(score));
    assert.equal(categoryForScore(score), "low", String(score));
  }
  assert.equal(tierForScore(49), "DISQUALIFIED");
  assert.equal(categoryForScore(0), "not_qualified");
  assert.match(scoreBandLabel(55), /Low fit \(50–64\)/);
  assert.equal(scoreBandLabel(null), "Not scored yet");

  // Category/tier derive from the score, not the model's label.
  const normalised = normalizeQualification(
    raw({ score: 62, category: "high", kill_switch_triggered: false, disqualification_reason: null }),
    { research: completeResearch, previousScore: null },
  );
  assert.equal(normalised.category, "low");
  assert.equal(normalised.tier, "C");
  // Below the campaign minimum is researched, not disqualified.
  assert.equal(statusAfterQualification(normalised, 65), "researched");
  assert.equal(statusAfterQualification({ ...normalised, score: 70 }, 65), "qualified");
});

test("low score from completed research is honestly not_qualified", () => {
  const result = normalizeQualification(
    raw({ score: 42, category: "low", kill_switch_triggered: false, disqualification_reason: null }),
    { research: completeResearch, previousScore: null },
  );
  assert.equal(result.category, "not_qualified");
  assert.match(result.disqualification_reason ?? "", /Low fit score \(42\/100/);
  assert.equal(statusAfterQualification(result, 65), "disqualified");
});

test("'Verified Google listing' is a label, never a lead name", () => {
  assert.equal(isNameLabel("Verified Google listing"), true);
  assert.equal(isNameLabel("Grace Presbyterian Church"), false);

  const headers = ["Church Name", "Pastor Name", "Email", "Website", "Google Listing Status"];
  const mapping = mapHeaders(headers);
  assert.equal(mapping.business, 0, "Church Name maps to business");
  assert.notEqual(mapping.business, 4);
  assert.notEqual(mapping.contact_name, 4);

  const row = ["Grace Presbyterian Church", "Pastor", "office@gracepres.org", "gracepres.org", "Verified Google listing"];
  assert.equal(pickBusinessName("Verified Google listing", "Pastor", headers, row), "Grace Presbyterian Church");
  assert.equal(pickBusinessName("Grace Presbyterian Church", "", headers, row), "Grace Presbyterian Church");
  assert.equal(pickBusinessName("Verified Google listing", "Verified Google listing", [], []), "");
});

test("held/skip results carry prospect name + email and deduped reasons", () => {
  const { skipped } = partitionApprovalCandidates(
    [
      {
        id: "m1",
        lead_id: "l1",
        campaign_id: "c1",
        kind: "initial",
        step: 1,
        status: "pending_approval",
        subject: "Hello",
        body: "Body",
        gatekeeper_status: "held",
        prospectName: "Grace Presbyterian Church",
        prospectEmail: "office@gracepres.org",
      },
    ],
    () => ({
      research: completeResearch,
      research_at: completeResearch.checked_at,
      research_ok: true,
    }),
  );
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].category, "held");
  assert.equal(skipped[0].prospectName, "Grace Presbyterian Church");
  assert.equal(skipped[0].prospectEmail, "office@gracepres.org");

  assert.equal(
    dedupeReasonText("Contact is disqualified. Contact is disqualified."),
    "Contact is disqualified.",
  );
});
