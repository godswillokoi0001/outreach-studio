import { authedPost, errorMessage } from "./client";
import { RESEARCH_BATCH_STAGGER_MS } from "./research-batch";
import { runBatchUntilDone } from "./resilience/client-runner";
import { MAX_PROCESS_ATTEMPTS } from "./resilience/policy";

/**
 * Client side of batch research: sends the plan's chunks one request at a time
 * so nothing depends on one long serverless call.
 */

export interface ResearchBatchControl {
  paused?: boolean;
  stopped?: boolean;
}

export interface ResearchBatchProgress {
  /** Leads finished (verified or reported limited). */
  done: number;
  verified: number;
  skipped: number;
  total: number;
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
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run every lead 1-per-request through `runBatchUntilDone`, reporting progress
 * after each lead finishes. Pausing waits cleanly; stopping ends the run with
 * all saved work preserved. Transient errors rotate to the back (up to 8 attempts)
 * without aborting the remaining leads.
 */
export async function runResearchBatch(input: {
  chunks: string[][];
  control: ResearchBatchControl;
  onProgress?: (progress: ResearchBatchProgress) => void;
  /** Test injection. */
  post?: (path: string, body: unknown) => Promise<ResearchBatchStepResponse>;
  wait?: (ms: number) => Promise<void>;
}): Promise<ResearchBatchOutcome> {
  const post =
    input.post ??
    ((path: string, body: unknown) => authedPost<ResearchBatchStepResponse>(path, body, { retryTransient: false }));
  const wait = input.wait ?? sleep;
  const leadIds = input.chunks.flat().filter(Boolean);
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
          failed.push({ id: outcome.item, error: outcome.reason ?? errorMessage(outcome.reason) });
          input.onProgress?.({ done, verified, skipped, total });
        }
      }
    },
  });

  return { verified, skipped, processed, failed, stopped: batch.stopped || Boolean(input.control.stopped) };
}
