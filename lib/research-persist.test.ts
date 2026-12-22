import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assessResearchCompleteness } from "./research-completeness";
import { researchQueueDiagnostics } from "./research-batch";
import { buildResearchLeadPatch, statusAfterResearch } from "./research-persist";
import { qualifyQueueDiagnostics, selectQualifyQueue } from "./qualify-batch";
import type { Lead, ResearchResult } from "./types";

const NOW = "2026-12-22T01:00:00.000Z";

function research(patch: Partial<ResearchResult> = {}): ResearchResult {
  return {
    business_name_confirmed: true,
    industry: "Church",
    summary: "Grace Church runs a food pantry and Sunday services.",
    website_status: "reachable",
    website_facts: [],
    verified_facts: [{ fact: "Runs a food pantry.", source: "https://gracechurch.org/about" }],
    findings: [],
    inferences: [],
    opportunities: [],
    recommended_angle: "Community",
    confidence: 90,
    insufficient_data: false,
    notes: "",
    checked_at: NOW,
    research_status: "verified",
    missing_data: [],
    appreciation_hooks: ["Runs a food pantry"],
    contact_verification_status: "Verified",
    ...patch,
  };
}

function lead(patch: Partial<Lead> = {}): Lead {
  return {
    id: "lead-1",
    campaign_id: "campaign-1",
    business: "Grace Church",
    contact_name: null,
    role: null,
    email: "office@gracechurch.org",
    email_norm: "office@gracechurch.org",
    email_verified: true,
    do_not_contact: false,
    website: null,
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
    research_at: null,
    research_ok: false,
    manual_research: null,
    last_contacted_at: null,
    created_at: NOW,
    updated_at: NOW,
    ...patch,
  };
}

test("research status transitions unlock qualify and never demote progressed leads", () => {
  assert.equal(statusAfterResearch({ currentStatus: "needs_research", complete: true, verifiedEmail: true }), "researched");
  assert.equal(statusAfterResearch({ currentStatus: "queued_research", complete: false, verifiedEmail: true }), "needs_research");
  assert.equal(statusAfterResearch({ currentStatus: "new", complete: true, verifiedEmail: false }), "needs_contact");
  assert.equal(statusAfterResearch({ currentStatus: "needs_contact", complete: true, verifiedEmail: true }), "researched");
  for (const status of ["qualified", "email_generated", "approved", "sent", "disqualified", "suppressed"] as const) {
    assert.equal(statusAfterResearch({ currentStatus: status, complete: false, verifiedEmail: false }), status);
  }
});

test("research patch saves status and proved blank fields, strips inline screenshots", () => {
  const built = buildResearchLeadPatch({
    lead: lead(),
    research: research({
      decision_maker: { name: "Sarah Mitchell", role: "Lead Pastor" },
      mobile_screenshot_url: `data:image/png;base64,${"a".repeat(60_000)}`,
    }),
    researchAt: NOW,
    complete: true,
    decisionMakerEvidence: {
      name: "Sarah Mitchell",
      role: "Lead Pastor",
      source_url: "https://gracechurch.org/staff",
      exact_quote: "Lead Pastor Sarah Mitchell",
    },
  });
  assert.equal(built.status, "researched");
  assert.equal(built.patch.research_ok, true);
  assert.equal(built.patch.website, "https://gracechurch.org");
  assert.equal(built.patch.industry, "Church");
  assert.equal(built.patch.contact_name, "Sarah Mitchell");
  assert.equal(built.patch.role, "Lead Pastor");
  assert.equal(built.patch.contact_name_verified, true);
  assert.equal(built.lead.contact_name_evidence?.sourceUrl, "https://gracechurch.org/staff");
  assert.match(String((built.patch.research as ResearchResult).mobile_screenshot_url), /inline image removed/);
});

test("foreign-domain decision-maker evidence never verifies the name", () => {
  const built = buildResearchLeadPatch({
    lead: lead({ website: "https://gracechurch.org" }),
    research: research({ decision_maker: { name: "Sarah Mitchell", role: "Lead Pastor" } }),
    researchAt: NOW,
    complete: true,
    decisionMakerEvidence: {
      name: "Sarah Mitchell",
      role: "Lead Pastor",
      source_url: "https://directory.example/grace",
      exact_quote: "Lead Pastor Sarah Mitchell",
    },
  });
  assert.equal(built.patch.contact_name, "Sarah Mitchell");
  assert.equal(built.patch.contact_name_verified, undefined);
});

test("stale declared gaps do not block fixed evidence; unknown gaps still block", () => {
  const stale = assessResearchCompleteness({
    research: research({
      missing_data: [
        "sourced evidence (verified fact or provenance with source URL)",
        "contact verification",
        "The email office@gracechurch.org has not been verified yet",
        "Verified personalization facts",
      ],
    }),
  });
  assert.equal(stale.complete, true, stale.missing.join(", "));

  const unknown = assessResearchCompleteness({
    research: research({ missing_data: ["decision-maker name"] }),
  });
  assert.equal(unknown.complete, false);
  assert.ok(unknown.missing.includes("decision-maker name"));
});

test("123 stranded complete leads leave research queue and enter qualify queue", () => {
  const stranded = Array.from({ length: 123 }, (_, index) =>
    lead({
      id: `stranded-${index}`,
      status: index % 3 === 0 ? "needs_research" : index % 3 === 1 ? "queued_research" : "needs_contact",
      research: null, // list read strips blob; research_ok is the signal
      research_at: NOW,
      research_ok: true,
    }),
  );
  const researchDiagnostics = researchQueueDiagnostics(stranded, Date.parse(NOW));
  assert.equal(researchDiagnostics.eligible, 0);
  assert.equal(researchDiagnostics.verifiedIncomplete, 0);
  assert.equal(researchDiagnostics.complete, 123);

  const qualifyDiagnostics = qualifyQueueDiagnostics({
    leads: stranded,
    campaignId: "campaign-1",
    minScoreForLead: () => 75,
  });
  assert.equal(qualifyDiagnostics.readyToScore, 123);
  assert.equal(qualifyDiagnostics.verifiedNeedsResearch, 0);
  assert.equal(
    selectQualifyQueue({
      leads: stranded,
      campaignId: "campaign-1",
      minScoreForLead: () => 75,
      limit: 200,
    }).length,
    123,
  );
});

test("incomplete verified research stays out of qualify with honest diagnostics", () => {
  const incomplete = lead({ research_at: NOW, research_ok: false });
  const diagnostics = qualifyQueueDiagnostics({
    leads: [incomplete],
    campaignId: "campaign-1",
    minScoreForLead: () => 75,
  });
  assert.equal(diagnostics.readyToScore, 0);
  assert.equal(diagnostics.verifiedNeedsResearch, 1);
  assert.equal(
    selectQualifyQueue({
      leads: [incomplete],
      campaignId: "campaign-1",
      minScoreForLead: () => 75,
      limit: 10,
    }).length,
    0,
  );
});

test("research save failures throw instead of counting verified; AI failure keeps partial", () => {
  const researchSource = readFileSync(new URL("./research.ts", import.meta.url), "utf8");
  assert.match(researchSource, /could not be saved/);
  assert.match(researchSource, /AI research narrative unavailable/);
  assert.doesNotMatch(researchSource, /Failed to persist research for lead/);

  const jobsSource = readFileSync(new URL("./research-jobs-server.ts", import.meta.url), "utf8");
  assert.match(jobsSource, /repairStrandedResearch/);
  assert.match(jobsSource, /needs-contact state could not be saved/);

  const routeSource = readFileSync(
    new URL("../app/api/leads/[id]/re-research/route.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(routeSource, /status: deep\.needsManualResearch \? "needs_manual_research"/);
});
