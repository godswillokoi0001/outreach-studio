/**
 * Pure planning for batch prospect research.
 *
 * A campaign of 200 leads is never researched inside one request: the page
 * sends these small chunks to `POST /api/research/batch-step`, one request at
 * a time, so a slow site or a provider rate limit can never time out the run.
 *
 * Queue priority is business-critical, not merely stalest-first:
 * verified-but-incomplete prospects unlock Qualify/Write, so they always go
 * before unverified prospects and before stale-but-complete refreshes.
 * Fresh complete research and blocked/disqualified contacts are never
 * rescanned by a batch.
 */

import { hasVerifiedEmail } from "./email-gate";
import { assessResearchCompleteness } from "./research-completeness";
import type { Lead } from "./types";

/** Leads per serverless request. Kept at 2–3 so a single step finishes fast. */
export const RESEARCH_BATCH_CHUNK_SIZE = 3;
/** Gentle pause between leads inside one step (free AI rate limits). */
export const RESEARCH_BATCH_STAGGER_MS = 400;
/** Research older than this is treated as stale by the batch buttons. */
export const RESEARCH_BATCH_STALE_MS = 7 * 24 * 60 * 60_000;
/** Batch sizes offered by the Research split button. */
export const RESEARCH_BATCH_NEXT = 10;
export const RESEARCH_BATCH_NEXT_LARGE = 25;

export type ResearchBatchMode = "next" | "selected" | "campaign";

export type ResearchQueueCategory =
  | "verified_incomplete"
  | "unverified_incomplete"
  | "verified_stale_complete"
  | "unverified_stale_complete"
  | "complete"
  | "blocked_disqualified"
  | "blocked_contact"
  | "already_contacted"
  | "already_progressed";

export type ResearchQueueLead = Pick<
  Lead,
  | "id"
  | "business"
  | "status"
  | "research"
  | "research_at"
  | "research_ok"
  | "email"
  | "email_norm"
  | "email_verified"
  | "do_not_contact"
>;

export interface ResearchQueueEligibility {
  eligible: boolean;
  category: ResearchQueueCategory;
  /** Lower runs first. Ineligible categories use Infinity. */
  tier: number;
  verifiedEmail: boolean;
  complete: boolean;
  stale: boolean;
  reason: string;
}

export interface ResearchQueueDiagnostics {
  total: number;
  eligible: number;
  verifiedIncomplete: number;
  unverifiedIncomplete: number;
  staleComplete: number;
  complete: number;
  blockedDisqualified: number;
  blockedContact: number;
  alreadyContacted: number;
  alreadyProgressed: number;
  summary: string;
}

export interface ResearchBatchPlan {
  leadIds: string[];
  chunks: string[][];
  /** Leads deliberately left out, with a plain-English reason. */
  skipped: { leadId: string; business: string | null; reason: string }[];
  diagnostics: ResearchQueueDiagnostics;
}

const BLOCKED_CONTACT_STATUSES = new Set(["unsubscribed", "suppressed", "bounced"]);
const CONTACTED_STATUSES = new Set(["sent", "replied", "converted", "followup_pending"]);
const STALE_REFRESH_STATUSES = new Set([
  "new",
  "queued_research",
  "needs_research",
  "needs_contact",
  "researched",
  "qualified",
]);

/** Contacts we never spend research on: they cannot be emailed anyway. */
export function isBlockedResearchLead(
  lead: Pick<Lead, "status"> & { do_not_contact?: boolean | null },
): boolean {
  return (
    lead.status === "disqualified" ||
    BLOCKED_CONTACT_STATUSES.has(lead.status) ||
    lead.do_not_contact === true
  );
}

/** True when a research record carries at least one usable proof point or hook. */
export function hasVerifiedResearch(lead: Pick<Lead, "research">): boolean {
  const research = lead.research;
  if (!research) return false;
  const hooks = research.appreciation_hooks ?? [];
  const issues = research.verified_site_issues ?? [];
  const proofyIssues = issues.filter((issue) => String(issue.proof ?? "").trim().length > 0);
  return hooks.length > 0 || proofyIssues.length > 0;
}

/** Missing or older than seven days. */
export function researchIsStale(lead: Pick<Lead, "research" | "research_at">, now = Date.now()): boolean {
  const stamp = Date.parse(lead.research_at ?? lead.research?.checked_at ?? "");
  if (!Number.isFinite(stamp)) return true;
  return now - stamp > RESEARCH_BATCH_STALE_MS;
}

/**
 * Complete means sourced, sufficient research — not merely a timestamp.
 * List reads strip the research blob, so there `research_ok` (derived from
 * evidence server-side) is the completeness signal. When the blob is present
 * it is assessed directly and a stale stored claim cannot override it.
 * Status alone never overrides complete evidence: the durable research job
 * historically saved complete research without moving the lead out of
 * needs_research, and treating that status as truth made the queue count
 * 123 verified-incomplete forever and rescanned finished leads. Complete
 * evidence in an incomplete status is a stranded transition Qualify can
 * repair (it re-assesses the full blob before scoring), not new research.
 */
export function hasCompleteResearch(lead: ResearchQueueLead): boolean {
  if (lead.research) {
    return assessResearchCompleteness({
      research: lead.research,
      researchAt: lead.research_at,
      researchOk: lead.research_ok,
    }).complete;
  }
  return lead.research_ok === true && Boolean(lead.research_at);
}

export function researchQueueEligibility(
  lead: ResearchQueueLead,
  now = Date.now(),
): ResearchQueueEligibility {
  const verifiedEmail = hasVerifiedEmail(lead);
  const complete = hasCompleteResearch(lead);
  const stale = researchIsStale(lead, now);
  const base = { verifiedEmail, complete, stale };

  if (lead.status === "disqualified") {
    return {
      ...base,
      eligible: false,
      category: "blocked_disqualified",
      tier: Number.POSITIVE_INFINITY,
      reason: "Lead is disqualified; batch research never rescans disqualified leads.",
    };
  }
  if (BLOCKED_CONTACT_STATUSES.has(lead.status) || lead.do_not_contact === true) {
    return {
      ...base,
      eligible: false,
      category: "blocked_contact",
      tier: Number.POSITIVE_INFINITY,
      reason: "Contact is suppressed, bounced, unsubscribed or do-not-contact.",
    };
  }
  if (CONTACTED_STATUSES.has(lead.status)) {
    return {
      ...base,
      eligible: false,
      category: "already_contacted",
      tier: Number.POSITIVE_INFINITY,
      reason: "Lead has already been contacted; batch research does not rescan contacted leads.",
    };
  }

  if (!complete) {
    return verifiedEmail
      ? {
          ...base,
          eligible: true,
          category: "verified_incomplete",
          tier: 0,
          reason: "Verified email but research is incomplete or not run yet.",
        }
      : {
          ...base,
          eligible: true,
          category: "unverified_incomplete",
          tier: 1,
          reason: "Research is incomplete or not run yet; email is not verified yet.",
        };
  }

  if (!stale) {
    return {
      ...base,
      eligible: false,
      category: "complete",
      tier: Number.POSITIVE_INFINITY,
      reason: "Research is already complete and fresh; batch research does not rescan it.",
    };
  }

  if (!STALE_REFRESH_STATUSES.has(lead.status)) {
    return {
      ...base,
      eligible: false,
      category: "already_progressed",
      tier: Number.POSITIVE_INFINITY,
      reason: "Lead has already progressed past drafting with complete research; batch research does not rescan it.",
    };
  }

  return verifiedEmail
    ? {
        ...base,
        eligible: true,
        category: "verified_stale_complete",
        tier: 2,
        reason: "Research is complete but stale.",
      }
    : {
        ...base,
        eligible: true,
        category: "unverified_stale_complete",
        tier: 3,
        reason: "Research is complete but stale; email is not verified yet.",
      };
}

/** The eligibility filter behind every Research batch entry point. */
export function needsBatchResearch(lead: ResearchQueueLead, now = Date.now()): boolean {
  return researchQueueEligibility(lead, now).eligible;
}

export function researchQueueDiagnostics(
  leads: ResearchQueueLead[],
  now = Date.now(),
): ResearchQueueDiagnostics {
  const diagnostics: ResearchQueueDiagnostics = {
    total: leads.length,
    eligible: 0,
    verifiedIncomplete: 0,
    unverifiedIncomplete: 0,
    staleComplete: 0,
    complete: 0,
    blockedDisqualified: 0,
    blockedContact: 0,
    alreadyContacted: 0,
    alreadyProgressed: 0,
    summary: "",
  };

  for (const lead of leads) {
    const eligibility = researchQueueEligibility(lead, now);
    if (eligibility.eligible) diagnostics.eligible += 1;
    switch (eligibility.category) {
      case "verified_incomplete":
        diagnostics.verifiedIncomplete += 1;
        break;
      case "unverified_incomplete":
        diagnostics.unverifiedIncomplete += 1;
        break;
      case "verified_stale_complete":
      case "unverified_stale_complete":
        diagnostics.staleComplete += 1;
        break;
      case "complete":
        diagnostics.complete += 1;
        break;
      case "blocked_disqualified":
        diagnostics.blockedDisqualified += 1;
        break;
      case "blocked_contact":
        diagnostics.blockedContact += 1;
        break;
      case "already_contacted":
        diagnostics.alreadyContacted += 1;
        break;
      case "already_progressed":
        diagnostics.alreadyProgressed += 1;
        break;
    }
  }

  const parts: string[] = [];
  if (diagnostics.verifiedIncomplete) {
    parts.push(`${diagnostics.verifiedIncomplete} verified but research incomplete/not run`);
  }
  if (diagnostics.unverifiedIncomplete) {
    parts.push(`${diagnostics.unverifiedIncomplete} unverified and research incomplete/not run`);
  }
  if (diagnostics.staleComplete) parts.push(`${diagnostics.staleComplete} stale complete to refresh last`);
  if (diagnostics.complete) parts.push(`${diagnostics.complete} complete (not rescanned)`);
  const blocked = diagnostics.blockedDisqualified + diagnostics.blockedContact;
  if (blocked) parts.push(`${blocked} blocked/disqualified (not rescanned)`);
  const progressed = diagnostics.alreadyContacted + diagnostics.alreadyProgressed;
  if (progressed) parts.push(`${progressed} already contacted/progressed (not rescanned)`);

  diagnostics.summary = parts.length
    ? `Research queue: ${diagnostics.eligible} eligible · ${parts.join(" · ")}.`
    : "Research queue: no prospects are waiting for research.";
  return diagnostics;
}

function researchStamp(lead: ResearchQueueLead): number {
  const stamp = Date.parse(lead.research_at ?? lead.research?.checked_at ?? "");
  return Number.isFinite(stamp) ? stamp : 0;
}

/** Verified incomplete first; within a tier, stalest/never-researched first. */
export function sortResearchQueue<T extends ResearchQueueLead>(leads: T[], now = Date.now()): T[] {
  return leads
    .map((lead, index) => ({ lead, index, eligibility: researchQueueEligibility(lead, now) }))
    .filter(({ eligibility }) => eligibility.eligible)
    .sort((a, b) => {
      if (a.eligibility.tier !== b.eligibility.tier) return a.eligibility.tier - b.eligibility.tier;
      const stampDelta = researchStamp(a.lead) - researchStamp(b.lead);
      if (stampDelta !== 0) return stampDelta;
      const idDelta = a.lead.id.localeCompare(b.lead.id);
      return idDelta !== 0 ? idDelta : a.index - b.index;
    })
    .map(({ lead }) => lead);
}

export function chunkLeadIds(ids: string[], size = RESEARCH_BATCH_CHUNK_SIZE): string[][] {
  const safeSize = Math.max(1, Math.min(Math.round(size), RESEARCH_BATCH_CHUNK_SIZE));
  const chunks: string[][] = [];
  for (let index = 0; index < ids.length; index += safeSize) {
    chunks.push(ids.slice(index, index + safeSize));
  }
  return chunks;
}

/**
 * Pick exactly which leads a batch click covers.
 *
 * - next: eligible leads in the current tab/campaign, capped.
 * - selected: checked leads that are still eligible (complete, contacted and
 *   disqualified/blocked selections are skipped with a reason).
 * - campaign: every eligible lead in the campaign (the page still sends it
 *   in small chunks; this only decides the full list once).
 *
 * All modes use the same priority: verified incomplete, unverified
 * incomplete, then stale-complete refreshes.
 */
export function buildResearchBatchPlan(input: {
  leads: Lead[];
  mode: ResearchBatchMode;
  limit?: number;
  selectedIds?: string[];
  now?: number;
}): ResearchBatchPlan {
  const now = input.now ?? Date.now();
  const selected = new Set((input.selectedIds ?? []).filter(Boolean));
  const scoped =
    input.mode === "selected"
      ? input.leads.filter((lead) => selected.has(lead.id))
      : input.leads;
  const diagnostics = researchQueueDiagnostics(scoped, now);
  const skipped: ResearchBatchPlan["skipped"] = [];

  for (const lead of scoped) {
    const eligibility = researchQueueEligibility(lead, now);
    if (eligibility.eligible) continue;
    // Fresh-complete leads are the normal majority, not "skips" to report in
    // progress; diagnostics counts them. Explicit selections and blocked
    // contacts always get a named reason.
    if (
      input.mode === "selected" ||
      eligibility.category === "blocked_disqualified" ||
      eligibility.category === "blocked_contact"
    ) {
      skipped.push({ leadId: lead.id, business: lead.business, reason: eligibility.reason });
    }
  }

  const candidates = sortResearchQueue(scoped, now);
  const limit = Math.max(1, Math.round(input.limit ?? candidates.length));
  const chosen = candidates.slice(0, limit);
  const leadIds = chosen.map((lead) => lead.id);
  return { leadIds, chunks: chunkLeadIds(leadIds), skipped, diagnostics };
}

/** The slim banner line: "Researching batch: 12 / 40 verified · 0 skipped". */
export function researchProgressLabel(input: {
  verified: number;
  skipped: number;
  total: number;
}): string {
  return `Researching batch: ${input.verified} / ${input.total} verified · ${input.skipped} skipped`;
}
