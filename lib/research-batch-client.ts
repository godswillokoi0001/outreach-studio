import { authedPost } from "./client";
import { RESEARCH_BATCH_STAGGER_MS } from "./research-batch";
import { runBatchUntilDone } from "./resilience/client-runner";
import { computeRetryDelayMs, MAX_PROCESS_ATTEMPTS } from "./resilience/policy";
import {
  isResearchJobTerminal,
  type ResearchJobProgress,
} from "./research-jobs";

/**
 * Client side of batch research.
 *
 * The client drives a durable server job: start/resume once, then claim small
 * steps until the job reaches a terminal state. Progress is read from the
 * persisted job, so refreshing the page or losing the request never loses work
 * — the stored job id can simply be resumed.
 */

export interface ResearchBatchControl {
  paused?: boolean;
  stopped?: boolean;
}

export interface ResearchBatchProgress {
  /** Leads finished (verified, skipped or failed). */
  done: number;
  verified: number;
  skipped: number;
  total: number;
  jobId?: string;
  status?: string;
  pending?: number;
  percent?: number;
}

export interface ResearchBatchStepResponse {
  processed: string[];
  failed: { id: string; error: string }[];
  verified: number;
  skipped: number;
  results: { leadId: string; business: string | null; researchStatus: string }[];
}

export interface ResearchBatchOutcome {
  verified: number;
  skipped: number;
  processed: string[];
  failed: { id: string; error: string }[];
  stopped: boolean;
  jobId?: string | null;
  job?: ResearchJobProgress | null;
}

export interface RunResearchBatchInput {
  chunks: string[][];
  control: ResearchBatchControl;
  onProgress?: (progress: ResearchBatchProgress) => void;
  /** Campaign used to persist/find the active job. */
  campaignId?: string | null;
  /** Resume this exact job (from storage or a previous run). */
  jobId?: string | null;
  /** Pause/stop state change notification. */
  onJob?: (job: ResearchJobProgress) => void;
  /** Test injection. When provided, the legacy chunk loop is used. */
  post?: (path: string, body: unknown) => Promise<ResearchBatchStepResponse>;
  /** Test injection for the durable job endpoints. */
  jobPost?: (body: Record<string, unknown>) => Promise<unknown>;
  wait?: (ms: number) => Promise<void>;
}

interface ResearchJobStepResponse {
  processed: string[];
  failed: { id: string; error: string }[];
  retrying: { id: string; error: string; retryAfterMs: number | null }[];
  verified: number;
  skipped: number;
  results: { leadId: string; business: string | null; researchStatus: string }[];
  job: ResearchJobProgress | null;
  claimed: number;
  nextAttemptAt: string | null;
}

interface ResearchJobStartResponse {
  job: ResearchJobProgress;
  created: boolean;
}

export const RESEARCH_JOB_STORAGE_PREFIX = "knowrevo:research-job:";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function researchJobStorageKey(campaignId?: string | null): string {
  const id = String(campaignId ?? "").trim();
  return id ? `${RESEARCH_JOB_STORAGE_PREFIX}${id}` : "";
}

export function readStoredResearchJobId(campaignId?: string | null): string {
  if (typeof window === "undefined") return "";
  const key = researchJobStorageKey(campaignId);
  if (!key) return "";
  try {
    return window.localStorage.getItem(key)?.trim() || "";
  } catch {
    return "";
  }
}

export function storeResearchJobId(campaignId: string | null | undefined, jobId: string): void {
  if (typeof window === "undefined") return;
  const key = researchJobStorageKey(campaignId);
  if (!key || !jobId) return;
  try {
    window.localStorage.setItem(key, jobId);
  } catch {
    /* storage unavailable: the job still exists on the server */
  }
}

export function clearStoredResearchJobId(campaignId?: string | null): void {
  if (typeof window === "undefined") return;
  const key = researchJobStorageKey(campaignId);
  if (!key) return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

function progressFromJob(job: ResearchJobProgress): ResearchBatchProgress {
  return {
    done: job.done,
    verified: job.verified,
    skipped: job.skipped,
    total: job.total,
    jobId: job.jobId,
    status: job.status,
    pending: job.pending,
    percent: job.percent,
  };
}

/**
 * Run every lead through the durable server job. Pausing persists a paused job
 * on the server; stopping pauses it so every saved result is kept for resume.
 * Transient HTTP failures retry with bounded backoff and never lose the job.
 */
export async function runResearchBatch(input: RunResearchBatchInput): Promise<ResearchBatchOutcome> {
  const leadIds = input.chunks.flat().filter(Boolean);

  // Test injection keeps the original single-request chunk runner.
  if (input.post) {
    return runResearchBatchChunks({ ...input, leadIds });
  }

  const post = async <T,>(body: Record<string, unknown>): Promise<T> =>
    input.jobPost
      ? ((await input.jobPost(body)) as T)
      : authedPost<T>("/api/research/batch-step", body, { retryTransient: false, timeoutMs: 60_000 });
  const wait = input.wait ?? sleep;
  const control = input.control;
  const processed: string[] = [];
  const failedById = new Map<string, string>();
  let finalJob: ResearchJobProgress | null = null;

  if (control.stopped) {
    return { verified: 0, skipped: 0, processed: [], failed: [], stopped: true, jobId: input.jobId ?? null, job: null };
  }

  let jobId = String(input.jobId ?? "").trim() || readStoredResearchJobId(input.campaignId);
  let start: ResearchJobStartResponse;
  try {
    start = await post<ResearchJobStartResponse>({
      action: jobId ? "resume" : "start",
      ...(jobId ? { jobId } : {}),
      campaignId: input.campaignId ?? undefined,
      leadIds,
    });
  } catch (err) {
    // A stale stored job id must not block starting fresh work.
    if (jobId && /not found in this workspace/i.test(err instanceof Error ? err.message : String(err))) {
      clearStoredResearchJobId(input.campaignId);
      jobId = "";
      start = await post<ResearchJobStartResponse>({
        action: "start",
        campaignId: input.campaignId ?? undefined,
        leadIds,
      });
    } else if (/Durable research jobs need database migration|migration 20270201000000/i.test(err instanceof Error ? err.message : String(err))) {
      // Older database without the research-jobs migration: keep research
      // working through the legacy inline chunk path until the migration is applied.
      clearStoredResearchJobId(input.campaignId);
      return runResearchBatchChunks({ ...input, leadIds, post: undefined });
    } else {
      throw err;
    }
  }

  jobId = start.job.jobId;
  finalJob = start.job;
  storeResearchJobId(input.campaignId, jobId);
  input.onJob?.(start.job);
  input.onProgress?.(progressFromJob(start.job));

  let serverPaused = false;
  let consecutiveErrors = 0;
  let emptyPolls = 0;

  const interruptibleWait = async (ms: number): Promise<void> => {
    let remaining = Math.max(0, ms);
    while (remaining > 0) {
      if (control.stopped) return;
      const slice = Math.min(200, remaining);
      await wait(slice);
      remaining -= slice;
    }
  };

  while (true) {
    if (control.stopped) {
      if (!isResearchJobTerminal(finalJob?.status ?? "queued")) {
        await post({ action: "pause", jobId }).catch(() => undefined);
      }
      break;
    }

    if (control.paused) {
      if (!serverPaused) {
        const paused = await post<{ job: ResearchJobProgress }>({ action: "pause", jobId }).catch(() => null);
        if (paused?.job) {
          finalJob = paused.job;
          input.onJob?.(paused.job);
          input.onProgress?.(progressFromJob(paused.job));
        }
        serverPaused = true;
      }
      await wait(250);
      continue;
    }

    if (serverPaused) {
      const resumed = await post<ResearchJobStartResponse>({ action: "resume", jobId }).catch(() => null);
      if (resumed?.job) {
        finalJob = resumed.job;
        input.onJob?.(resumed.job);
        input.onProgress?.(progressFromJob(resumed.job));
      }
      serverPaused = false;
    }

    let step: ResearchJobStepResponse;
    try {
      step = await post<ResearchJobStepResponse>({
        action: "step",
        jobId,
        limit: 3,
      });
      consecutiveErrors = 0;
    } catch (err) {
      consecutiveErrors += 1;
      if (consecutiveErrors >= MAX_PROCESS_ATTEMPTS) throw err;
      const delay = Math.min(15_000, computeRetryDelayMs(consecutiveErrors, null));
      await interruptibleWait(delay);
      continue;
    }

    for (const id of step.processed ?? []) processed.push(id);
    for (const item of step.failed ?? []) failedById.set(item.id, item.error);

    if (step.job) {
      finalJob = step.job;
      input.onJob?.(step.job);
      input.onProgress?.(progressFromJob(step.job));
    }

    if (!step.job) break;
    if (isResearchJobTerminal(step.job.status)) {
      clearStoredResearchJobId(input.campaignId);
      break;
    }

    if (step.claimed === 0) {
      emptyPolls += 1;
      if (emptyPolls > 120) {
        // Do not loop forever on a stuck server: leave the job resumable.
        await post({ action: "pause", jobId }).catch(() => undefined);
        break;
      }
      if (step.job.pending <= 0) {
        await interruptibleWait(250);
        continue;
      }
      const nextMs = step.nextAttemptAt ? Date.parse(step.nextAttemptAt) : NaN;
      const delay = Number.isFinite(nextMs)
        ? Math.min(15_000, Math.max(600, nextMs - Date.now()))
        : 2_000;
      await interruptibleWait(delay);
      continue;
    }
    emptyPolls = 0;
    await interruptibleWait(150);
  }

  if (finalJob && isResearchJobTerminal(finalJob.status)) {
    clearStoredResearchJobId(input.campaignId);
  }
  const failed = Array.from(failedById.entries()).map(([id, error]) => ({ id, error }));
  return {
    verified: finalJob?.verified ?? 0,
    skipped: finalJob?.skipped ?? failed.length,
    processed,
    failed,
    stopped: Boolean(control.stopped) || (finalJob?.status === "paused" && !isResearchJobTerminal(finalJob.status)),
    jobId,
    job: finalJob,
  };
}

async function runResearchBatchChunks(input: RunResearchBatchInput & { leadIds: string[] }): Promise<ResearchBatchOutcome> {
  const post =
    input.post ??
    ((path: string, body: unknown) => authedPost<ResearchBatchStepResponse>(path, body, { retryTransient: false, timeoutMs: 60_000 }));
  const wait = input.wait ?? sleep;
  const leadIds = input.leadIds;
  const total = leadIds.length;

  let done = 0;
  let verified = 0;
  let skipped = 0;
  const processed: string[] = [];
  const failed: { id: string; error: string }[] = [];

  if (input.control.stopped) {
    return { verified: 0, skipped: 0, processed: [], failed: [], stopped: true };
  }

  const stopRef = {
    get current() {
      return Boolean(input.control.stopped);
    },
    set current(value: boolean) {
      input.control.stopped = value;
    },
  };

  const batch = await runBatchUntilDone({
    items: leadIds,
    stopRef,
    maxAttemptsPerItem: MAX_PROCESS_ATTEMPTS,
    attemptTimeoutMs: 55_000,
    staggerMs: RESEARCH_BATCH_STAGGER_MS,
    sleep: wait,
    processItem: async ({ item: leadId }) => {
      while (input.control.paused && !input.control.stopped) {
        await wait(250);
      }
      if (input.control.stopped) return { state: "already_finalized" };

      const result = await post("/api/research/batch-step", { leadIds: [leadId] });
      processed.push(...(result.processed ?? []));
      failed.push(...(result.failed ?? []));
      verified += result.verified ?? 0;
      skipped += result.skipped ?? 0;
      done += 1;
      input.onProgress?.({ done, verified, skipped, total });
      return { state: "completed" };
    },
    onItemDone: (outcome) => {
      if (
        outcome.state === "failed_after_8_attempts" ||
        outcome.state === "held_human_blocker"
      ) {
        if (!input.control.stopped) {
          skipped += 1;
          done += 1;
          failed.push({ id: outcome.item, error: outcome.reason ?? "Research failed for this lead." });
          input.onProgress?.({ done, verified, skipped, total });
        }
      }
    },
  });

  return { verified, skipped, processed, failed, stopped: batch.stopped || Boolean(input.control.stopped) };
}
