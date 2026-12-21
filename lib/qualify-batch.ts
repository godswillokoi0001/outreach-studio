import { hasVerifiedEmail } from "./email-gate";
import type { Lead } from "./types";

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
  return scoped
    .filter(
      (lead) =>
        lead.status === "researched" &&
        hasVerifiedEmail(lead) &&
        !hasStoredQualificationScore(lead),
    )
    .slice(0, Math.max(0, input.limit));
}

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

  for (const lead of scoped) {
    const verified = hasVerifiedEmail(lead);
    if (lead.status === "researched" && verified && !hasStoredQualificationScore(lead)) {
      readyToScore += 1;
    } else if (lead.status === "researched" && verified && hasStoredQualificationScore(lead)) {
      if ((lead.score ?? 0) >= input.minScoreForLead(lead)) alreadyScoredAtOrAboveMinimum += 1;
      else alreadyScoredBelowMinimum += 1;
    } else if (verified && lead.status === "needs_research") {
      verifiedNeedsResearch += 1;
    } else if (
      verified &&
      ["new", "queued_research", "needs_contact"].includes(lead.status)
    ) {
      verifiedNotResearched += 1;
    } else if (lead.status === "researched" && !verified) {
      unverifiedResearched += 1;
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

  return {
    readyToScore,
    alreadyScoredBelowMinimum,
    alreadyScoredAtOrAboveMinimum,
    verifiedNeedsResearch,
    verifiedNotResearched,
    unverifiedResearched,
    summary: parts.length
      ? `Qualify queue: ${parts.join(" · ")}.`
      : "Qualify queue: no verified researched prospects are waiting to be scored.",
  };
}
