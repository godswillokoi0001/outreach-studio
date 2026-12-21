import type { Lead } from "./types";

/**
 * Single source of truth for lead counts shown across Dashboard, Leads,
 * Campaigns and Analytics.
 *
 * Live defect (2026-12-21): the Leads "Qualified" filter counted 98
 * (status-progressed OR score category high/medium, so disqualified leads
 * with a stale high category were included), Dashboard/Campaigns/Analytics
 * said 93, and Qualified + Not qualified + Needs review summed to 262 of
 * 255 leads. Every screen must use these helpers so the buckets partition
 * the lead list exactly: qualified + notQualified + needsReview = total.
 */

const QUALIFIED_STATUSES = new Set([
  "qualified",
  "email_generated",
  "approved",
  "sent",
  "replied",
  "converted",
  "followup_pending",
]);

const STOPPED_STATUSES = new Set([
  "disqualified",
  "do_not_contact",
  "opted_out",
  "unsubscribed",
  "bounced",
  "suppressed",
  "stopped",
]);

export type LeadQualificationBucket = "qualified" | "not_qualified" | "needs_review";

/**
 * Exactly one bucket per lead. Current status wins over any stale stored
 * score category: a disqualified lead is never "qualified" because an old
 * score_reason said high, and a lead that progressed to drafting/sending
 * stays qualified even if an old category said not_qualified.
 */
export function leadQualificationBucket(
  lead: Pick<Lead, "status" | "score_reason">,
): LeadQualificationBucket {
  const status = String(lead.status ?? "").toLowerCase();
  if (STOPPED_STATUSES.has(status)) return "not_qualified";
  if (QUALIFIED_STATUSES.has(status)) return "qualified";
  const category = String(lead.score_reason?.category ?? "").toLowerCase();
  if (category === "not_qualified") return "not_qualified";
  return "needs_review";
}

export function isQualifiedLead(lead: Pick<Lead, "status" | "score_reason">): boolean {
  return leadQualificationBucket(lead) === "qualified";
}

export function isNotQualifiedLead(lead: Pick<Lead, "status" | "score_reason">): boolean {
  return leadQualificationBucket(lead) === "not_qualified";
}

export function isNeedsReviewLead(lead: Pick<Lead, "status" | "score_reason">): boolean {
  return leadQualificationBucket(lead) === "needs_review";
}

/**
 * Researched means a research pass actually completed and was stored
 * (research_at timestamp). "Unprocessed" elsewhere means not yet through
 * the pipeline (new/queued) — a lead can be researched and later re-queued,
 * so researched + unprocessed is NOT expected to equal total; screens must
 * not present them as complements.
 */
export function isResearchedLead(lead: Pick<Lead, "research_at">): boolean {
  return Boolean(lead.research_at);
}

export function countLeadBuckets(leads: Array<Pick<Lead, "status" | "score_reason" | "research_at">>) {
  let qualified = 0;
  let notQualified = 0;
  let needsReview = 0;
  let researched = 0;
  for (const lead of leads) {
    const bucket = leadQualificationBucket(lead);
    if (bucket === "qualified") qualified += 1;
    else if (bucket === "not_qualified") notQualified += 1;
    else needsReview += 1;
    if (isResearchedLead(lead)) researched += 1;
  }
  return { total: leads.length, qualified, notQualified, needsReview, researched };
}
