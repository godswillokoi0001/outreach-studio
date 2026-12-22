import assert from "node:assert/strict";
import test from "node:test";
import {
  assessEntityMatch,
  inferLeadWebsite,
  isFreemailDomain,
  isRealSourceUrl,
  isVerifiedEvidence,
  partitionIssuesByVerification,
} from "./research-evidence";
import { assessResearchCompleteness } from "./research-completeness";
import {
  buildVerifiedIssuesPromptBlock,
  extractDecisionMakerWithEvidence,
  filterGroundedSiteIssues,
  inspectNavigationStructure,
  runIndependentProspectResearch,
  strongestVerifiedIssue,
} from "./research";
import { mergeMicroResearch, microResearchSite, resolveLeadWebsite } from "./micro-research";
import type { Lead, ResearchResult, VerifiedSiteIssue } from "./types";

const CHECKED = "2026-12-21T08:00:00.000Z";

function issue(patch: Partial<VerifiedSiteIssue> = {}): VerifiedSiteIssue {
  return {
    category: "navigation",
    issue: "Navbar has only one link",
    fix: "Add About, Services and Contact links",
    evidence_type: "dom_verified",
    proof: 'Only one nav link found: "Home"',
    source_url: "https://gracepresbyterian.org/",
    checked_at: CHECKED,
    ...patch,
  };
}

test("freemail domains are never inferred as a prospect website", () => {
  for (const email of [
    "office@gmail.com",
    "pastor@yahoo.co.uk",
    "info@outlook.com",
    "team@hotmail.co.uk",
    "hello@icloud.com",
    "admin@aol.com",
    "office@proton.me",
    "office@protonmail.com",
    "office@gmx.com",
    "office@mail.com",
  ]) {
    assert.equal(isFreemailDomain(email), true, email);
    assert.equal(inferLeadWebsite({ website: null, email }), null, email);
    assert.equal(resolveLeadWebsite({ website: null, email }), null, email);
  }
  assert.equal(inferLeadWebsite({ website: null, email: "office@gracepresbyterian.org" }), "https://gracepresbyterian.org");
  // A stored "website" that is really a freemail host is rejected, not audited.
  assert.equal(inferLeadWebsite({ website: "gmail.com", email: "office@gmail.com" }), null);
  assert.equal(inferLeadWebsite({ website: "https://gracepresbyterian.org", email: "office@gmail.com" }), "https://gracepresbyterian.org/");
});

test("an issue is verified only with a real source URL and checked-at timestamp", () => {
  assert.equal(isVerifiedEvidence(issue()), true);
  assert.equal(isVerifiedEvidence(issue({ source_url: undefined })), false);
  assert.equal(isVerifiedEvidence(issue({ source_url: "" })), false);
  assert.equal(isVerifiedEvidence(issue({ checked_at: undefined })), false);
  assert.equal(isVerifiedEvidence(issue({ checked_at: "not a date" })), false);
  assert.equal(isVerifiedEvidence(issue({ source_url: "https://gmail.com/" })), false);
  assert.equal(isVerifiedEvidence(issue({ source_url: "https://example.com/" })), false);
  // Model/vision observations stay unverified even with a real page URL.
  assert.equal(isVerifiedEvidence(issue({ verification: "unverified" })), false);
  assert.equal(isRealSourceUrl("https://gracepresbyterian.org/about"), true);
  assert.equal(isRealSourceUrl(""), false);
  assert.equal(isRealSourceUrl("proof text, not a url"), false);
});

test("unverified issues stay visible but are never prompted or picked as strongest", () => {
  const verified = issue();
  const legacy = issue({ issue: "Legacy finding", source_url: undefined, checked_at: undefined });
  const vision = issue({
    issue: "Vision model says the hero looks cluttered",
    evidence_type: "vision_screenshot",
    proof: "The screenshot looks busy",
    verification: "unverified",
  });
  const grounded = filterGroundedSiteIssues([verified, legacy, vision]);
  assert.equal(grounded.length, 3, "needs-check findings remain visible");
  assert.deepEqual(
    grounded.map((i) => i.verification).sort(),
    ["unverified", "unverified", "verified"],
  );
  const block = buildVerifiedIssuesPromptBlock([verified, legacy, vision]);
  assert.match(block, /Navbar has only one link/);
  assert.match(block, /Source: https:\/\/gracepresbyterian\.org\//);
  assert.doesNotMatch(block, /Legacy finding|Vision model/);
  assert.equal(strongestVerifiedIssue([legacy, vision]), null);
  const partitioned = partitionIssuesByVerification([verified, legacy]);
  assert.equal(partitioned.verified.length, 1);
  assert.equal(partitioned.unverified.length, 1);
});

test("deterministic audits stamp the page they actually checked", () => {
  const { navIssues } = inspectNavigationStructure(
    `<header><nav><a href="/">Home</a></nav></header>`,
    "https://gracepresbyterian.org/",
    CHECKED,
  );
  assert.equal(navIssues.length, 1);
  assert.equal(navIssues[0].source_url, "https://gracepresbyterian.org/");
  assert.equal(navIssues[0].checked_at, CHECKED);
  assert.equal(navIssues[0].exact_quote, "Home");
  assert.equal(navIssues[0].verification, "verified");
});

test("entity match: wrong site is a mismatch, own domain and named copy match", () => {
  const mismatch = assessEntityMatch({
    business: "Grace Presbyterian Church",
    email: "office@gmail.com",
    siteUrl: "https://riverside-dental.com/",
    siteTitle: "Riverside Dental Studio",
    siteHeading: "Gentle dentistry for the whole family",
    siteText:
      "Riverside Dental Studio offers implants, whitening and family dentistry appointments in the city centre every weekday.",
  });
  assert.equal(mismatch.status, "mismatch");

  const byEmailDomain = assessEntityMatch({
    business: "Grace Presbyterian Church",
    email: "office@gracepres.org",
    siteUrl: "https://gracepres.org/",
    siteTitle: "Welcome",
    siteText: "Welcome home.",
  });
  assert.equal(byEmailDomain.status, "matched");

  const byCopy = assessEntityMatch({
    business: "Areumdown Presbyterian Church",
    email: "office@gmail.com",
    siteUrl: "https://areumdownchurch.org/",
    siteTitle: "Areumdown Presbyterian Church",
    siteText: "Areumdown Presbyterian Church serves West Houston families through a food pantry and Sunday worship for all ages.",
  });
  assert.equal(byCopy.status, "matched");

  const thin = assessEntityMatch({
    business: "Grace Presbyterian Church",
    email: "office@gmail.com",
    siteUrl: "https://some-site.org/",
    siteTitle: "Home",
    siteText: "Loading…",
  });
  assert.equal(thin.status, "unknown", "a script-only shell is not proof of a mismatch");
});

test("decision-maker provenance points at the page and exact words found", () => {
  const found = extractDecisionMakerWithEvidence(
    [
      { url: "https://gracepresbyterian.org/", html: "<p>Welcome to our church family.</p>" },
      {
        url: "https://gracepresbyterian.org/staff",
        html: "<p>Lead Pastor Sarah Mitchell leads our congregation.</p>",
      },
    ],
    "Grace Presbyterian Church",
  );
  assert.equal(found?.name, "Sarah Mitchell");
  assert.equal(found?.source_url, "https://gracepresbyterian.org/staff");
  assert.match(found?.exact_quote ?? "", /Lead Pastor Sarah Mitchell/);
});

test("completeness rejects prose sources, uncertain provenance and entity mismatch", () => {
  const base = {
    summary: "Grace Presbyterian serves families.",
    website_status: "reachable",
    insufficient_data: false,
    checked_at: CHECKED,
  };
  const proseSource = assessResearchCompleteness({
    research: { ...base, verified_facts: [{ fact: "Food pantry", source: "their website" }] },
  });
  assert.equal(proseSource.complete, false);

  const uncertain = assessResearchCompleteness({
    research: {
      ...base,
      provenance: [
        { source_url: "https://gracepresbyterian.org/", exact_quote: "food pantry", confidence: "uncertain" },
      ],
    },
  });
  assert.equal(uncertain.complete, false);

  const mismatched = assessResearchCompleteness({
    research: {
      ...base,
      entity_mismatch: true,
      entity_mismatch_reason: "Site belongs to a dental studio.",
      verified_facts: [{ fact: "Food pantry", source: "https://gracepresbyterian.org/about" }],
    },
  });
  assert.equal(mismatched.complete, false);
  assert.ok(mismatched.missing.some((m) => /dental/.test(m)));

  const sourced = assessResearchCompleteness({
    research: {
      ...base,
      verified_site_issues: [issue()],
    },
  });
  assert.equal(sourced.complete, true);
});

function lead(patch: Partial<Lead> = {}): Lead {
  return {
    id: "lead_grace",
    ownerId: "owner_1",
    campaign_id: null,
    business: "Grace Presbyterian Church",
    contact_name: null,
    role: null,
    email: "office@gracepresbyterian.org",
    email_norm: "office@gracepresbyterian.org",
    email_verified: true,
    website: "https://gracepresbyterian.org",
    phone: null,
    location: "Houston, TX",
    industry: "Church",
    notes: null,
    extra: null,
    source: null,
    source_ref: null,
    sheet_row: null,
    status: "researched",
    score: null,
    priority: null,
    score_reason: null,
    research: null,
    research_at: null,
    research_ok: false,
    manual_research: null,
    last_contacted_at: null,
    created_at: CHECKED,
    updated_at: CHECKED,
    ...patch,
  } as Lead;
}

function deepResearch(patch: Partial<ResearchResult> = {}): ResearchResult {
  return {
    business_name_confirmed: true,
    industry: "Church",
    summary: "Grace Presbyterian serves families.",
    website_status: "reachable",
    website_facts: [],
    verified_facts: [],
    findings: [],
    inferences: [],
    opportunities: [],
    recommended_angle: "",
    confidence: 70,
    insufficient_data: false,
    notes: "",
    checked_at: CHECKED,
    research_status: "limited_public_info",
    verified_site_issues: [issue()],
    ...patch,
  };
}

test("independent research provenance uses real pages and exact quotes", async () => {
  const outcome = await runIndependentProspectResearch(lead(), {
    ownerId: "owner_1",
    persist: false,
    now: Date.parse(CHECKED),
    deep: async () => ({ research: deepResearch(), issues: [issue()] }),
    pages: [
      {
        url: "https://gracepresbyterian.org/staff",
        html: `<html><head><meta name="description" content="A church serving families in East Houston since 1998."></head>
          <body><h2>Our food pantry ministry</h2>
          <p>Our mission is to serve families across East Houston with dignity.</p>
          <p>Lead Pastor Sarah Mitchell leads our congregation.</p></body></html>`,
      },
    ],
    search: async () => ({ results: [] }),
  });
  const dm = outcome.research.provenance?.find((p) => p.field === "decision_maker");
  assert.equal(dm?.source_url, "https://gracepresbyterian.org/staff");
  assert.match(dm?.exact_quote ?? "", /Lead Pastor Sarah Mitchell/);
  assert.equal(dm?.checked_at, CHECKED);
  const issueProv = outcome.research.provenance?.find((p) => p.field === "verified_issue");
  assert.equal(issueProv?.source_url, "https://gracepresbyterian.org/");
  assert.equal(issueProv?.confidence, "verified");
  const hookProv = outcome.research.provenance?.find(
    (p) => p.field === "appreciation_hook" && p.confidence === "verified",
  );
  assert.ok(hookProv, "page hooks carry verified provenance");
  assert.ok((hookProv?.exact_quote ?? "").length > 0);
  assert.equal(outcome.research.research_status, "verified");
});

test("entity mismatch blocks verified research and downgrades issues", async () => {
  const mismatched = deepResearch({
    entity_mismatch: true,
    entity_mismatch_reason: "Researched site does not mention Grace Presbyterian Church.",
    verified_site_issues: [],
    unverified_site_issues: [{ ...issue(), verification: "unverified" }],
  });
  const outcome = await runIndependentProspectResearch(lead(), {
    ownerId: "owner_1",
    persist: false,
    now: Date.parse(CHECKED),
    deep: async () => ({ research: mismatched, issues: [] }),
    pages: [
      {
        url: "https://gracepresbyterian.org/staff",
        html: "<p>Lead Pastor Sarah Mitchell leads our congregation and our mission is to serve families.</p>",
      },
    ],
    search: async () => ({ results: [] }),
  });
  assert.equal(outcome.research.research_status, "limited_public_info");
  assert.equal(outcome.decisionMaker, null, "a name from the wrong site is never used");
  assert.equal(outcome.research.verified_site_issues?.length, 0);
  assert.equal(outcome.research.unverified_site_issues?.length, 1);
  assert.ok(outcome.research.missing_data?.some((m) => /does not mention/.test(m)));
});

test("micro-research stamps evidence and flags a mismatched site", async () => {
  const dental = `<html><head><title>Riverside Dental Studio</title>
    <meta name="description" content="Family dentistry and implants in the city centre."></head>
    <body><h1>Gentle dentistry for the whole family</h1>
    <p>Riverside Dental Studio offers implants, whitening and family dentistry appointments every weekday.</p>
    </body></html>`;
  const outcome = await microResearchSite({
    business: "Grace Presbyterian Church",
    website: "https://riverside-dental.com",
    email: "office@gmail.com",
    fetchImpl: (async () =>
      new Response(dental, { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch,
  });
  assert.equal(outcome.entityMismatch, true);
  assert.equal(outcome.status, "limited_public_info");
  for (const item of outcome.auditEvidence) {
    assert.ok(item.source_url, "every evidence item carries its source page");
    assert.ok(item.checked_at);
  }
  const merged = mergeMicroResearch(null, outcome, {
    business: "Grace Presbyterian Church",
    industry: "Church",
    location: "Houston",
  });
  assert.equal(merged.research_status, "limited_public_info");
  assert.equal(merged.entity_mismatch, true);
  assert.equal(merged.verified_site_issues?.length, 0);
});
