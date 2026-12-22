import { hasVerifiedEmail } from "./email-gate";
import { hasCompleteResearch } from "./research-batch";
import type { Lead, LeadStatus } from "./types";

/**
 * Pre-qualification statuses. Complete research stranded in one of these
 * (the durable research job saved research without transitioning status)
 * is ready to score: qualification re-assesses the full research blob
 * server-side, so this never qualifies on a stale claim alone.
 */
export const QUALIFY_READY_STATUSES = new Set<LeadStatus>([
  "new",
  "queued_research",
  "needs_research",
  "needs_contact",
  "researched",
]);

export function isReadyToQualify(lead: Lead): boolean {
  return (
    QUALIFY_READY_STATUSES.has(lead.status) &&
    hasVerifiedEmail(lead) &&
    hasCompleteResearch(lead) &&
    !hasStoredQualificationScore(lead)
  );
}

/**
 * Qualify queue rules.
 *
 * Live defect: below-threshold leads return to `researched`, and the old
 * queue was simply researched+verified. Qualify therefore rescanned the
 * same first leads forever, starving newly verified prospects. A stored
 * numeric score is a completed scoring decision for the current threshold:
 * at/above it can be promoted without another model call, below it is
 * honestly parked until research/threshold changes.
 */
export function hasStoredQualificationScore(lead: Pick<Lead, "score" | "score_reason">): boolean {
  const category = String(lead.score_reason?.category ?? "");
  return (
    typeof lead.score === "number" &&
    Number.isFinite(lead.score) &&
    ["high", "medium", "low", "not_qualified"].includes(category)
  );
}

export interface QualifyQueueDiagnostics {
  readyToScore: number;
  alreadyScoredBelowMinimum: number;
  alreadyScoredAtOrAboveMinimum: number;
  verifiedNeedsResearch: number;
  verifiedNotResearched: number;
  unverifiedResearched: number;
  /** Unverified AND research incomplete — its own partition, never double-counted. */
  unverifiedNeedsResearch: number;
  summary: string;
}

export function selectQualifyQueue(input: {
  leads: Lead[];
  campaignId?: string | null;
  minScoreForLead: (lead: Lead) => number;
  limit: number;
}): Lead[] {
  const scoped = input.campaignId
    ? input.leads.filter((lead) => lead.campaign_id === input.campaignId)
    : input.leads;
  return scoped.filter(isReadyToQualify).slice(0, Math.max(0, input.limit));
}

/**
 * Blocker diagnostics are a partition: every pre-qualification lead lands
 * in exactly one category (else-if chain), so the counts sum to the
 * pre-qualification total and never overlap each other. Progressed leads
 * (qualified/email_generated/sent/…) are excluded entirely.
 */
export function qualifyQueueDiagnostics(input: {
  leads: Lead[];
  campaignId?: string | null;
  minScoreForLead: (lead: Lead) => number;
}): QualifyQueueDiagnostics {
  const scoped = input.campaignId
    ? input.leads.filter((lead) => lead.campaign_id === input.campaignId)
    : input.leads;
  let readyToScore = 0;
  let alreadyScoredBelowMinimum = 0;
  let alreadyScoredAtOrAboveMinimum = 0;
  let verifiedNeedsResearch = 0;
  let verifiedNotResearched = 0;
  let unverifiedResearched = 0;
  let unverifiedNeedsResearch = 0;

  for (const lead of scoped) {
    const verified = hasVerifiedEmail(lead);
    const complete = hasCompleteResearch(lead);
    const preQualification = QUALIFY_READY_STATUSES.has(lead.status);
    if (isReadyToQualify(lead)) {
      readyToScore += 1;
    } else if (preQualification && verified && complete && hasStoredQualificationScore(lead)) {
      if ((lead.score ?? 0) >= input.minScoreForLead(lead)) alreadyScoredAtOrAboveMinimum += 1;
      else alreadyScoredBelowMinimum += 1;
    } else if (verified && preQualification && lead.research_at && !complete) {
      verifiedNeedsResearch += 1;
    } else if (verified && preQualification && !complete) {
      verifiedNotResearched += 1;
    } else if (complete && !verified && preQualification) {
      unverifiedResearched += 1;
    } else if (!complete && !verified && preQualification) {
      unverifiedNeedsResearch += 1;
    }
  }

  const parts: string[] = [];
  if (readyToScore) parts.push(`${readyToScore} ready to score`);
  if (alreadyScoredBelowMinimum)
    parts.push(`${alreadyScoredBelowMinimum} already scored below the minimum`);
  if (alreadyScoredAtOrAboveMinimum)
    parts.push(`${alreadyScoredAtOrAboveMinimum} scored at/above the minimum and awaiting promotion`);
  if (verifiedNeedsResearch)
    parts.push(`${verifiedNeedsResearch} verified but research is incomplete`);
  if (verifiedNotResearched)
    parts.push(`${verifiedNotResearched} verified but not researched yet`);
  if (unverifiedResearched)
    parts.push(`${unverifiedResearched} researched but email is not verified`);
  if (unverifiedNeedsResearch)
    parts.push(`${unverifiedNeedsResearch} email not verified and research incomplete`);

  return {
    readyToScore,
    alreadyScoredBelowMinimum,
    alreadyScoredAtOrAboveMinimum,
    verifiedNeedsResearch,
    verifiedNotResearched,
    unverifiedResearched,
    unverifiedNeedsResearch,
    summary: parts.length
      ? `Qualify queue: ${parts.join(" · ")}.`
      : "Qualify queue: no verified researched prospects are waiting to be scored.",
  };
}
