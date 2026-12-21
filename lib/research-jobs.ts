/**
 * Durable bulk-research job contracts and pure state helpers.
 *
 * The database is the source of truth for progress; these functions only
 * classify failures, compute retry delays and derive a readable progress
 * snapshot from a persisted job row. Nothing here touches the network.
 */

import { classifyProcessFailure } from "./resilience/policy";

export const RESEARCH_JOB_MAX_ITEMS = 500;
export const RESEARCH_JOB_CHUNK_LIMIT = 3;
export const RESEARCH_JOB_MAX_ATTEMPTS = 5;
export const RESEARCH_JOB_LEASE_MS = 120_000;
/** Stop starting new leads inside one request after this many ms. */
export const RESEARCH_STEP_TIME_BUDGET_MS = 30_000;
/**
 * Hard ceiling for one step request. The serverless function is killed at 60s;
 * stop well before that so the lead is requeued and the response still returns.
 */
export const RESEARCH_STEP_HARD_DEADLINE_MS = 52_000;

export type ResearchJobStatus =
  | "queued"
  | "running"
  | "paused"
  | "completed"
  | "completed_with_errors"
  | "cancelled"
  | "failed";

export type ResearchJobItemStatus =
  | "queued"
  | "processing"
  | "completed"
  | "skipped"
  | "failed"
  | "cancelled";

export interface ResearchJobRecord {
  id: string;
  owner_id: string;
  campaign_id: string | null;
  status: ResearchJobStatus;
  total_items: number;
  completed_items: number;
  verified_items: number;
  skipped_items: number;
  failed_items: number;
  cancelled_items: number;
  last_error: string | null;
  heartbeat_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ResearchJobProgress {
  jobId: string;
  campaignId: string | null;
  status: ResearchJobStatus;
  total: number;
  done: number;
  verified: number;
  skipped: number;
  failed: number;
  cancelled: number;
  pending: number;
  percent: number;
  terminal: boolean;
  canResume: boolean;
  lastError: string | null;
  updatedAt: string;
}

export interface ResearchJobFailure {
  leadId: string;
  status: string;
  outcome: string | null;
  attempts: number;
  error: string | null;
  finishedAt: string | null;
}

export function isResearchJobTerminal(status: string): boolean {
  return (
    status === "completed" ||
    status === "completed_with_errors" ||
    status === "cancelled" ||
    status === "failed"
  );
}

export function computeResearchJobProgress(job: ResearchJobRecord): ResearchJobProgress {
  const total = Math.max(0, Number(job.total_items ?? 0));
  const verified = Math.max(0, Number(job.verified_items ?? 0));
  const skipped = Math.max(0, Number(job.skipped_items ?? 0));
  const failed = Math.max(0, Number(job.failed_items ?? 0));
  const cancelled = Math.max(0, Number(job.cancelled_items ?? 0));
  const completed = Math.max(0, Number(job.completed_items ?? 0));
  const done = Math.min(total, completed + skipped + failed + cancelled);
  const pending = Math.max(0, total - done);
  const terminal = isResearchJobTerminal(job.status);
  return {
    jobId: job.id,
    campaignId: job.campaign_id ?? null,
    status: job.status,
    total,
    done,
    verified,
    skipped: skipped + failed,
    failed,
    cancelled,
    pending,
    percent: total > 0 ? Math.min(100, Math.round((done / total) * 100)) : terminal ? 100 : 0,
    terminal,
    // A terminal job with failed/cancelled items can be resumed: those
    // items are requeued. A cleanly completed job has nothing to resume.
    canResume:
      job.status === "paused" ||
      (terminal && (pending > 0 || failed > 0 || cancelled > 0)),
    lastError: job.last_error ?? null,
    updatedAt: job.updated_at,
  };
}

/**
 * Exponential backoff with jitter for retryable lead failures:
 * 5s, 10s, 20s, 40s, 80s (capped at 5 minutes), plus 0-30% jitter.
 * A provider-supplied retry-after window is honoured inside 2s-5min.
 */
export function researchItemRetryDelayMs(
  attempt: number,
  retryAfterMs?: number | null,
  random: () => number = Math.random,
): number {
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(300_000, Math.max(2_000, Math.round(retryAfterMs)));
  }
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const base = Math.min(300_000, 5_000 * 2 ** (safeAttempt - 1));
  const jitter = Math.round(base * 0.3 * Math.min(1, Math.max(0, random())));
  return base + jitter;
}

export interface ResearchFailureClassification {
  kind: "retry" | "failed" | "skipped";
  reason: string;
  retryAfterMs: number | null;
}

/** Decide what one lead failure means so a permanent problem never loops. */
export function classifyResearchError(error: unknown): ResearchFailureClassification {
  const failure = classifyProcessFailure(error);
  const reason = failure.reason || "Research failed for this lead.";
  if (failure.kind === "human_blocker") {
    return { kind: "skipped", reason, retryAfterMs: null };
  }
  if (failure.retryable) {
    return { kind: "retry", reason, retryAfterMs: failure.retryAfterMs };
  }
  // A lead-specific fatal error (missing record, malformed lead) is reported
  // clearly instead of burning the retry budget.
  return { kind: "failed", reason, retryAfterMs: null };
}

/** De-duplicate, trim and bound a requested lead list. */
export function normalizeResearchLeadIds(ids: unknown, maxItems = RESEARCH_JOB_MAX_ITEMS): string[] {
  if (!Array.isArray(ids)) return [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const id = String(raw ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
    if (unique.length >= maxItems) break;
  }
  return unique;
}

/** A job can be resumed only when it still owns unfinished work. */
export function canClaimResearchJob(status: string): boolean {
  return status === "queued" || status === "running";
}

export type ResearchJobResumeAction =
  | "resume_paused"
  | "requeue_terminal"
  | "add_to_active"
  | "nothing_to_do";

/**
 * What resuming a job must do. Terminal jobs (completed, completed with
 * errors, failed, cancelled) requeue their failed/cancelled items plus any
 * explicitly requested leads — resuming them is never a silent no-op that
 * drops the requested leads.
 */
export function researchJobResumeAction(
  job: Pick<ResearchJobRecord, "status" | "failed_items" | "cancelled_items" | "total_items" | "completed_items" | "skipped_items">,
  requestedLeadIds: string[],
): ResearchJobResumeAction {
  if (job.status === "paused") return "resume_paused";
  if (job.status === "queued" || job.status === "running") return "add_to_active";
  if (isResearchJobTerminal(job.status)) {
    const retryable = Math.max(0, job.failed_items) + Math.max(0, job.cancelled_items);
    return retryable > 0 || requestedLeadIds.length > 0 ? "requeue_terminal" : "nothing_to_do";
  }
  return "add_to_active";
}

/**
 * Stop reasons that are not the lead's fault: pausing, cancelling, the
 * request aborting or the step deadline must not burn a retry attempt.
 */
export function isAttemptRefundReason(reason: string): boolean {
  return /paused|cancelled|request was cancelled|step time budget|step deadline|no longer exists/i.test(
    reason,
  );
}

/** One-line progress label used by the research page and status responses. */
export function researchJobProgressLabel(progress: ResearchJobProgress): string {
  if (progress.status === "paused") {
    return `Paused · ${progress.done} / ${progress.total} processed · ${progress.pending} waiting`;
  }
  if (progress.status === "cancelled") {
    return `Cancelled · ${progress.done} / ${progress.total} processed`;
  }
  if (progress.status === "completed_with_errors") {
    return `Finished with ${progress.failed} failed · ${progress.verified} verified`;
  }
  if (progress.status === "failed") {
    return `Failed · ${progress.failed} of ${progress.total} leads could not be processed`;
  }
  return `Researching batch: ${progress.verified} / ${progress.total} verified · ${progress.skipped} skipped`;
}
