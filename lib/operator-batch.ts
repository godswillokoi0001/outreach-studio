/**
 * Operator bulk-job planner and chunk runner.
 *
 * A 50-email research/rewrite used to run inside one serverless request and
 * hit the execution timeout half way through. A bulk tool now only resolves the
 * exact item ids and returns this plan; the Operator UI drives it three items
 * per `/api/operator/batch-step` request. This module is pure (no store, no
 * React) so the client, the API route and the unit tests validate a plan the
 * same way.
 */

import { runWithAutoRetry } from "./resilience/client-runner";
import { MAX_PROCESS_ATTEMPTS } from "./resilience/policy";

export const OPERATOR_BATCH_CHUNK_SIZE = 3;
export const OPERATOR_BATCH_MAX_ITEMS = 50;
/** Breath between items inside one chunk, so free-tier RPM limits survive. */
export const OPERATOR_BATCH_STAGGER_MS = 400;

export type OperatorBatchJobType = "research_and_rewrite" | "update_status" | "add_leads_to_campaign";
export type OperatorKeepStatus = "awaiting_approval" | "approved";

export interface OperatorBatchPlan {
  jobType: OperatorBatchJobType;
  itemIds: string[];
  /** Strictly honoured: never approve or move a row the user did not command. */
  keepInStatus: OperatorKeepStatus;
  campaignId: string | null;
  instruction: string;
  chunkSize: number;
}

export interface OperatorBatchStepOutcome {
  processed: string[];
  failed: { id: string; error: string }[];
}

export interface OperatorBatchProgress {
  done: number;
  failed: number;
  total: number;
  chunksDone: number;
  chunksTotal: number;
  state: "working" | "paused" | "stopped" | "complete";
}

export interface OperatorBatchRunResult {
  processed: string[];
  failed: { id: string; error: string }[];
  stopped: boolean;
  chunksDone: number;
  progress: OperatorBatchProgress;
}

const JOB_TYPES: OperatorBatchJobType[] = [
  "research_and_rewrite",
  "update_status",
  "add_leads_to_campaign",
];

/** Normalize the many ways a user words "keep them where they are". */
export function normalizeOperatorKeepStatus(raw: unknown): OperatorKeepStatus | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!value) return null;
  // Any phrasing of "keep" / "awaiting" / "pending" must win over the word
  // "approved" inside "keep in Awaiting Approval".
  if (/awaiting|pending|keep|leave|stay/.test(value)) return "awaiting_approval";
  if (value === "approved" || value === "approve" || /(^|_)approved$/.test(value)) return "approved";
  return null;
}

/** Tool-facing status -> the message status stored in the database. */
export function operatorMessageStatus(status: "awaiting_approval" | "approved"): "pending_approval" | "approved" {
  return status === "approved" ? "approved" : "pending_approval";
}

/** Map a stored message status back to the operator's vocabulary. */
export function operatorEmailStatus(status: string): "awaiting_approval" | "approved" | "scheduled" | "sent" | "other" {
  const clean = (status ?? "").toLowerCase();
  if (clean === "pending_approval" || clean === "draft") return "awaiting_approval";
  if (clean === "approved") return "approved";
  if (clean === "scheduled") return "scheduled";
  if (clean === "sent") return "sent";
  return "other";
}

function uniqueIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of raw) {
    const id = String(entry ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * Build the one plan both the tool and the route trust. Throws a readable
 * error instead of silently guessing a target status or campaign.
 */
export function buildOperatorBatchPlan(input: {
  jobType: unknown;
  itemIds: unknown;
  keepInStatus?: unknown;
  campaignId?: unknown;
  instruction?: unknown;
  chunkSize?: unknown;
}): OperatorBatchPlan {
  const jobType = JOB_TYPES.find((type) => type === input.jobType);
  if (!jobType) {
    throw new Error("Unknown batch job type. Use research_and_rewrite, update_status or add_leads_to_campaign.");
  }

  const ids = uniqueIds(input.itemIds).slice(0, OPERATOR_BATCH_MAX_ITEMS);
  if (ids.length === 0) {
    throw new Error("Select at least one item for this batch.");
  }

  const requestedKeep = normalizeOperatorKeepStatus(input.keepInStatus);
  // A status change is the whole point of `update_status`: never default it to
  // "keep", which would report a no-op as a finished job.
  if (jobType === "update_status" && !requestedKeep) {
    throw new Error("Choose the explicit target status: approved or awaiting_approval.");
  }
  const keepInStatus: OperatorKeepStatus =
    requestedKeep ?? (jobType === "research_and_rewrite" ? "awaiting_approval" : "awaiting_approval");

  const campaignId = typeof input.campaignId === "string" ? input.campaignId.trim() : "";
  if (jobType === "add_leads_to_campaign" && !campaignId) {
    throw new Error("campaign_id is required to add leads to a campaign.");
  }

  const requestedChunk = Math.round(Number(input.chunkSize ?? OPERATOR_BATCH_CHUNK_SIZE));
  const chunkSize = Number.isFinite(requestedChunk)
    ? Math.max(1, Math.min(10, requestedChunk))
    : OPERATOR_BATCH_CHUNK_SIZE;

  return {
    jobType,
    itemIds: ids,
    keepInStatus,
    campaignId: campaignId || null,
    instruction: typeof input.instruction === "string" ? input.instruction.trim().slice(0, 400) : "",
    chunkSize,
  };
}

/** Sequential 3-item chunks; the last chunk is whatever is left. */
export function chunkOperatorBatch(ids: string[], chunkSize = OPERATOR_BATCH_CHUNK_SIZE): string[][] {
  const size = Math.max(1, Math.round(chunkSize) || OPERATOR_BATCH_CHUNK_SIZE);
  const chunks: string[][] = [];
  for (let index = 0; index < ids.length; index += size) {
    chunks.push(ids.slice(index, index + size));
  }
  return chunks;
}

export function operatorBatchVerb(plan: Pick<OperatorBatchPlan, "jobType">): string {
  if (plan.jobType === "research_and_rewrite") return "researched & rewritten";
  if (plan.jobType === "add_leads_to_campaign") return "added to campaign";
  return "updated";
}

export function operatorBatchKeepLabel(plan: Pick<OperatorBatchPlan, "jobType" | "keepInStatus">): string {
  if (plan.jobType === "add_leads_to_campaign") return "Added to campaign";
  return plan.keepInStatus === "approved" ? "Moving to Approved" : "Keeping in Awaiting Approval";
}

/** `Working: 14 / 50 researched & rewritten · 0 failed · Keeping in Awaiting Approval` */
export function operatorBatchProgressLine(
  plan: Pick<OperatorBatchPlan, "jobType" | "keepInStatus" | "itemIds">,
  progress: Pick<OperatorBatchProgress, "done" | "failed" | "total" | "state">,
): string {
  const prefix =
    progress.state === "paused"
      ? "Paused:"
      : progress.state === "stopped"
        ? "Stopped:"
        : progress.state === "complete"
          ? "Done:"
          : "Working:";
  const total = progress.total || plan.itemIds.length;
  return `${prefix} ${progress.done} / ${total} ${operatorBatchVerb(plan)} · ${progress.failed} failed · ${operatorBatchKeepLabel(plan)}`;
}

export function operatorBatchCompletionSummary(
  plan: Pick<OperatorBatchPlan, "jobType" | "keepInStatus" | "itemIds">,
  result: Pick<OperatorBatchRunResult, "processed" | "failed" | "stopped">,
): string {
  const total = plan.itemIds.length;
  const done = result.processed.length;
  const failed = result.failed.length;
  const skipped = failed > 0 ? ` ${failed} skipped.` : "";
  if (result.stopped) {
    return `Stopped after ${done} of ${total}. Everything finished so far is saved — say "continue" and I will pick up the rest.${skipped}`;
  }
  if (plan.jobType === "research_and_rewrite") {
    if (plan.keepInStatus === "approved") {
      return `Done! ${done} of ${total} emails researched, rewritten and moved to Approved.${skipped}`;
    }
    return `Done! ${done} of ${total} emails researched & rewritten and kept in Awaiting Approval.${skipped} Want me to move them to Approved?`;
  }
  if (plan.jobType === "add_leads_to_campaign") {
    return `Done! ${done} of ${total} leads added to the campaign.${skipped}`;
  }
  const label = plan.keepInStatus === "approved" ? "Approved" : "Awaiting Approval";
  return `Done! ${done} of ${total} emails moved to ${label}.${skipped}`;
}

/**
 * Drive one plan to completion, three items per transport call. A chunk that
 * throws is retried once; a chunk that still fails is recorded and the loop
 * keeps going, so one bad website or provider blip never kills all 50.
 */
export async function runOperatorBatchChunks(input: {
  plan: OperatorBatchPlan;
  transport: (
    chunk: string[],
    context: { index: number; totalChunks: number },
  ) => Promise<OperatorBatchStepOutcome>;
  onProgress?: (progress: OperatorBatchProgress) => void;
  shouldStop?: () => boolean;
  shouldPause?: () => boolean;
  wait?: (ms: number) => Promise<void>;
  /** Stop signal, so an in-flight retry wakes up the moment the user stops. */
  signal?: AbortSignal;
}): Promise<OperatorBatchRunResult> {
  const { plan } = input;
  const wait = input.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const chunks = chunkOperatorBatch(plan.itemIds, plan.chunkSize);
  const processed: string[] = [];
  const failed: { id: string; error: string }[] = [];
  const failedIds = new Set<string>();
  let stopped = false;
  let state: OperatorBatchProgress["state"] = "working";
  let chunksDone = 0;

  const snapshot = (): OperatorBatchProgress => ({
    done: processed.length,
    failed: failed.length,
    total: plan.itemIds.length,
    chunksDone,
    chunksTotal: chunks.length,
    state,
  });

  input.onProgress?.(snapshot());

  for (let index = 0; index < chunks.length; index++) {
    if (input.shouldStop?.()) {
      stopped = true;
      break;
    }

    if (input.shouldPause?.()) {
      state = "paused";
      input.onProgress?.(snapshot());
      while (input.shouldPause?.()) {
        if (input.shouldStop?.()) {
          stopped = true;
          break;
        }
        await wait(250);
      }
      if (stopped) break;
      state = "working";
      input.onProgress?.(snapshot());
    }

    const chunk = chunks[index];
    let outcome: OperatorBatchStepOutcome | null = null;
    let lastError = "";
    try {
      // One flat 8-attempt budget for the whole chunk: a provider blip retries
      // automatically and rotates, and only a real blocker stops this chunk.
      outcome = await runWithAutoRetry({
        label: "Operator batch",
        maxAttempts: MAX_PROCESS_ATTEMPTS,
        sleep: wait,
        signal: input.signal,
        execute: () => input.transport(chunk, { index, totalChunks: chunks.length }),
      });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    if (!outcome) {
      for (const id of chunk) {
        if (!failedIds.has(id)) {
          failed.push({ id, error: lastError || "Batch step failed." });
          failedIds.add(id);
        }
      }
    } else {
      const chunkSet = new Set(chunk);
      for (const id of outcome.processed) {
        if (chunkSet.has(id) && !processed.includes(id) && !failedIds.has(id)) processed.push(id);
      }
      for (const item of outcome.failed) {
        if (!chunkSet.has(item.id) || processed.includes(item.id) || failedIds.has(item.id)) continue;
        failed.push({ id: item.id, error: item.error || "Item failed." });
        failedIds.add(item.id);
      }
      // Silence is not success: every id must come back accounted for.
      for (const id of chunk) {
        if (processed.includes(id) || failedIds.has(id)) continue;
        failed.push({ id, error: "No result returned for this item." });
        failedIds.add(id);
      }
    }

    chunksDone += 1;
    input.onProgress?.(snapshot());
  }

  state = stopped ? "stopped" : "complete";
  const progress = snapshot();
  input.onProgress?.(progress);
  return { processed, failed, stopped, chunksDone, progress };
}

/** Read the plan a bulk tool attached to its result, rejecting malformed data. */
export function readOperatorBatchPlan(data: unknown): OperatorBatchPlan | null {
  if (!data || typeof data !== "object") return null;
  const candidate = (data as { operatorBatch?: unknown }).operatorBatch;
  if (!candidate || typeof candidate !== "object") return null;
  const raw = candidate as Record<string, unknown>;
  const jobType = JOB_TYPES.find((type) => type === raw.jobType);
  if (!jobType) return null;
  const itemIds = uniqueIds(raw.itemIds);
  if (itemIds.length === 0) return null;
  const keepInStatus = normalizeOperatorKeepStatus(raw.keepInStatus);
  if (!keepInStatus) return null;
  return {
    jobType,
    itemIds: itemIds.slice(0, OPERATOR_BATCH_MAX_ITEMS),
    keepInStatus,
    campaignId: typeof raw.campaignId === "string" && raw.campaignId.trim() ? raw.campaignId.trim() : null,
    instruction: typeof raw.instruction === "string" ? raw.instruction.slice(0, 400) : "",
    chunkSize: Math.max(1, Math.min(10, Math.round(Number(raw.chunkSize) || OPERATOR_BATCH_CHUNK_SIZE))),
  };
}
