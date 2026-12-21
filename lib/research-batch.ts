/**
 * Pure planning for batch prospect research.
 *
 * A campaign of 200 leads is never researched inside one request: the page
 * sends these small chunks to `POST /api/research/batch-step`, one request at
 * a time, so a slow site or a provider rate limit can never time out the run.
 */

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

export interface ResearchBatchPlan {
  leadIds: string[];
  chunks: string[][];
  /** Leads deliberately left out, with a plain-English reason. */
  skipped: { leadId: string; business: string | null; reason: string }[];
}

/** Contacts we never spend research on: they cannot be emailed anyway. */
export function isBlockedResearchLead(lead: Pick<Lead, "status">): boolean {
  return (
    lead.status === "disqualified" ||
    lead.status === "unsubscribed" ||
    lead.status === "suppressed" ||
    lead.status === "bounced"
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

/** The "unresearched or stale" filter behind Research Next N. */
export function needsBatchResearch(
  lead: Pick<Lead, "research" | "research_at" | "status"> & { research_ok?: boolean },
  now = Date.now(),
): boolean {
  if (isBlockedResearchLead(lead)) return false;
  if (researchIsStale(lead, now)) return true;
  if (hasVerifiedResearch(lead)) return false;
  // List reads strip the research blob, so a fresh verified pass shows up
  // only as research_ok + research_at. Without this every lead looks
  // unresearched and "next" batches re-research the whole campaign.
  if (!lead.research && lead.research_ok) return false;
  return true;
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
 * - next: unresearched or stale leads in the current tab/campaign, capped.
 * - selected: exactly the checked leads that can still be emailed.
 * - campaign: every emailable lead in the campaign (the page still sends it in
 *   small chunks; this only decides the full list once).
 */
export function buildResearchBatchPlan(input: {
  leads: Lead[];
  mode: ResearchBatchMode;
  limit?: number;
  selectedIds?: string[];
  now?: number;
}): ResearchBatchPlan {
  const now = input.now ?? Date.now();
  const skipped: ResearchBatchPlan["skipped"] = [];
  const selected = new Set((input.selectedIds ?? []).filter(Boolean));

  let candidates = input.leads.filter((lead) => {
    if (input.mode === "selected" && !selected.has(lead.id)) return false;
    if ((input.mode === "campaign" || input.mode === "next") && isBlockedResearchLead(lead)) {
      skipped.push({
        leadId: lead.id,
        business: lead.business,
        reason: "Contact is suppressed, bounced or unsubscribed.",
      });
      return false;
    }
    if (input.mode === "next" && !needsBatchResearch(lead, now)) return false;
    return true;
  });

  // Stable, human order: stalest first so a resumed batch keeps making progress.
  if (input.mode !== "selected") {
    candidates = [...candidates].sort((a, b) => {
      const aStamp = Date.parse(a.research_at ?? a.research?.checked_at ?? "") || 0;
      const bStamp = Date.parse(b.research_at ?? b.research?.checked_at ?? "") || 0;
      return aStamp - bStamp;
    });
  }

  const limit = Math.max(1, Math.round(input.limit ?? candidates.length));
  const chosen = candidates.slice(0, limit);
  const leadIds = chosen.map((lead) => lead.id);
  return { leadIds, chunks: chunkLeadIds(leadIds), skipped };
}

/** The slim banner line: "Researching batch: 12 / 40 verified · 0 skipped". */
export function researchProgressLabel(input: {
  verified: number;
  skipped: number;
  total: number;
}): string {
  return `Researching batch: ${input.verified} / ${input.total} verified · ${input.skipped} skipped`;
}
