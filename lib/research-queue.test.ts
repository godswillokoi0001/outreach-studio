import assert from "node:assert/strict";
import test from "node:test";
import {
  buildResearchBatchPlan,
  needsBatchResearch,
  researchQueueDiagnostics,
  researchQueueEligibility,
  sortResearchQueue,
} from "./research-batch";
import type { Lead, ResearchResult } from "./types";

const NOW = Date.parse("2026-12-22T00:00:00.000Z");
const FRESH = new Date(NOW - 60_000).toISOString();
const STALE = new Date(NOW - 30 * 86_400_000).toISOString();

function completeResearch(checkedAt = FRESH): ResearchResult {
  return {
    business_name_confirmed: true,
    industry: "Church",
    summary: "Verified summary.",
    website_status: "reachable",
    website_facts: [],
    verified_facts: [{ fact: "Runs a food pantry.", source: "https://church.example/about" }],
    findings: [],
    inferences: [],
    opportunities: [],
    recommended_angle: "Community",
    confidence: 90,
    insufficient_data: false,
    notes: "",
    checked_at: checkedAt,
    missing_data: [],
  };
}

function lead(patch: Partial<Lead> & { id: string }): Lead {
  return {
    campaign_id: "campaign-1",
    business: patch.id,
    contact_name: null,
    role: null,
    email: `${patch.id}@church.example`,
    email_norm: `${patch.id}@church.example`,
    email_verified: true,
    do_not_contact: false,
    website: "https://church.example",
    phone: null,
    location: null,
    industry: null,
    notes: null,
    extra: null,
    source: null,
    source_ref: null,
    sheet_row: null,
    status: "needs_research",
    score: null,
    priority: null,
    score_reason: null,
    research: null,
    research_at: FRESH,
    research_ok: false,
    manual_research: null,
    last_contacted_at: null,
    created_at: FRESH,
    updated_at: FRESH,
    ...patch,
  };
}

test("verified incomplete leads fill the batch before unverified and stale leads", () => {
  const verifiedIncomplete = Array.from({ length: 116 }, (_, index) =>
    lead({
      id: `verified-${index}`,
      status: index % 3 === 0 ? "new" : index % 3 === 1 ? "queued_research" : "needs_research",
      research_at: index % 3 === 2 ? FRESH : null,
      research_ok: false,
    }),
  );
  const disqualified = Array.from({ length: 114 }, (_, index) =>
    lead({ id: `disqualified-${index}`, status: "disqualified", research_at: null }),
  );
  const unverifiedIncomplete = Array.from({ length: 40 }, (_, index) =>
    lead({
      id: `unverified-${index}`,
      status: "needs_contact",
      email_verified: false,
      research_at: null,
    }),
  );
  const complete = Array.from({ length: 242 }, (_, index) =>
    lead({
      id: `complete-${index}`,
      status: "researched",
      research_at: FRESH,
      research_ok: true,
    }),
  );
  const leads = [...unverifiedIncomplete, ...disqualified, ...complete, ...verifiedIncomplete];

  const next = buildResearchBatchPlan({ leads, mode: "next", limit: 25, now: NOW });
  assert.equal(next.leadIds.length, 25);
  assert.ok(next.leadIds.every((id) => id.startsWith("verified-")));
  assert.equal(next.skipped.length, 114);
  assert.ok(next.skipped.every((skip) => /disqualified/i.test(skip.reason)));

  const everyone = buildResearchBatchPlan({ leads, mode: "next", now: NOW });
  assert.equal(everyone.diagnostics.eligible, 156);
  assert.equal(everyone.diagnostics.verifiedIncomplete, 116);
  assert.equal(everyone.diagnostics.unverifiedIncomplete, 40);
  assert.equal(everyone.diagnostics.complete, 242);
  assert.equal(everyone.diagnostics.blockedDisqualified, 114);
  assert.deepEqual(everyone.leadIds.slice(0, 116).sort(), verifiedIncomplete.map((l) => l.id).sort());
  assert.ok(everyone.leadIds.slice(116).every((id) => id.startsWith("unverified-")));
  assert.ok(!everyone.leadIds.some((id) => id.startsWith("complete-") || id.startsWith("disqualified-")));
  assert.match(everyone.diagnostics.summary, /156 eligible/);
  assert.match(everyone.diagnostics.summary, /116 verified but research incomplete\/not run/);
});

test("queue tiers are verified incomplete, unverified incomplete, then stale complete", () => {
  const leads = [
    lead({ id: "stale-unverified", status: "researched", email_verified: false, research_at: STALE, research_ok: true }),
    lead({ id: "stale-verified", status: "researched", research_at: STALE, research_ok: true }),
    lead({ id: "unverified", status: "needs_contact", email_verified: false, research_at: null }),
    lead({ id: "verified", status: "needs_research", research_at: FRESH, research_ok: false }),
    lead({ id: "complete", status: "researched", research_at: FRESH, research_ok: true }),
  ];
  assert.deepEqual(sortResearchQueue(leads, NOW).map((l) => l.id), [
    "verified",
    "unverified",
    "stale-verified",
    "stale-unverified",
  ]);
  assert.equal(researchQueueEligibility(leads[4], NOW).category, "complete");
  assert.equal(needsBatchResearch(leads[4], NOW), false);
});

test("partial research with hooks is still incomplete; complete sourced research is not rescanned", () => {
  const partial = lead({
    id: "partial",
    status: "researched",
    research_at: FRESH,
    research_ok: false,
    research: {
      ...completeResearch(),
      insufficient_data: true,
      missing_data: ["sufficient public information"],
      appreciation_hooks: ["A warm hook exists"],
      verified_facts: [],
    },
  });
  const complete = lead({
    id: "complete-blob",
    status: "researched",
    research_at: FRESH,
    research_ok: false,
    research: completeResearch(),
  });
  assert.equal(needsBatchResearch(partial, NOW), true);
  assert.equal(researchQueueEligibility(partial, NOW).category, "verified_incomplete");
  assert.equal(needsBatchResearch(complete, NOW), false);
  assert.equal(researchQueueEligibility(complete, NOW).category, "complete");
});

test("selected mode skips complete and disqualified with reasons but repairs incomplete progressed leads", () => {
  const leads = [
    lead({ id: "complete", status: "researched", research_at: FRESH, research_ok: true }),
    lead({ id: "disqualified", status: "disqualified", research_at: null }),
    lead({ id: "drafted-incomplete", status: "email_generated", research_at: FRESH, research_ok: false }),
    lead({ id: "sent-incomplete", status: "sent", research_at: FRESH, research_ok: false }),
  ];
  const plan = buildResearchBatchPlan({
    leads,
    mode: "selected",
    selectedIds: leads.map((l) => l.id),
    now: NOW,
  });
  assert.deepEqual(plan.leadIds, ["drafted-incomplete"]);
  assert.equal(plan.skipped.length, 3);
  assert.match(plan.skipped.find((s) => s.leadId === "complete")?.reason ?? "", /already complete/);
  assert.match(plan.skipped.find((s) => s.leadId === "disqualified")?.reason ?? "", /disqualified/);
  assert.match(plan.skipped.find((s) => s.leadId === "sent-incomplete")?.reason ?? "", /already been contacted/);
});

test("diagnostics explain an empty queue instead of implying everyone was researched", () => {
  const diagnostics = researchQueueDiagnostics(
    [
      lead({ id: "complete", status: "researched", research_at: FRESH, research_ok: true }),
      lead({ id: "disqualified", status: "disqualified", research_at: null }),
    ],
    NOW,
  );
  assert.equal(diagnostics.eligible, 0);
  assert.match(diagnostics.summary, /0 eligible/);
  assert.match(diagnostics.summary, /1 complete \(not rescanned\)/);
  assert.match(diagnostics.summary, /1 blocked\/disqualified \(not rescanned\)/);
});
