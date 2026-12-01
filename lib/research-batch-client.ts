import { authedPost, errorMessage } from "./client";
import { RESEARCH_BATCH_STAGGER_MS } from "./research-batch";
import { runWithAutoRetry } from "./resilience/client-runner";
import { MAX_PROCESS_ATTEMPTS, isRetryableProcessError } from "./resilience/policy";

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
 * Run every chunk sequentially, reporting progress after each response.
 * Pausing waits between chunks (never mid-request); stopping ends the run with
 * the work already saved. A failed chunk is reported and the next one runs.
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
    ((path: string, body: unknown) => authedPost<ResearchBatchStepResponse>(path, body));
  const wait = input.wait ?? sleep;
  const total = input.chunks.reduce((sum, chunk) => sum + chunk.length, 0);

  let done = 0;
  let verified = 0;
  let skipped = 0;
  let stopped = false;
  const processed: string[] = [];
  const failed: { id: string; error: string }[] = [];

  for (const chunk of input.chunks) {
    if (input.control.stopped) {
      stopped = true;
      break;
    }
    while (input.control.paused && !input.control.stopped) {
      await wait(250);
    }
    if (input.control.stopped) {
      stopped = true;
      break;
    }
    try {
      // A scrape/provider timeout retries automatically; the 8-attempt budget is
      // shared with every other workflow, and Stop ends it immediately.
      const result = await runWithAutoRetry({
        label: "Batch research",
        maxAttempts: MAX_PROCESS_ATTEMPTS,
        sleep: wait,
        isRetryable: (err) => !input.control.stopped && isRetryableProcessError(err),
        execute: () => post("/api/research/batch-step", { leadIds: chunk }),
      });
      processed.push(...(result.processed ?? []));
      failed.push(...(result.failed ?? []));
      verified += result.verified ?? 0;
      skipped += result.skipped ?? 0;
      done += chunk.length;
    } catch (err) {
      skipped += chunk.length;
      done += chunk.length;
      failed.push({ id: chunk.join(","), error: errorMessage(err) });
    }
    input.onProgress?.({ done, verified, skipped, total });
    await wait(RESEARCH_BATCH_STAGGER_MS);
  }

  return { verified, skipped, processed, failed, stopped };
}
