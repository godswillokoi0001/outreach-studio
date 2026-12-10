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
  /** Leads the server ran out of time for; the client sends them again. */
  deferred?: string[];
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
 *
 * The attempt's AbortSignal is passed to `authedPost`, so Stop and an attempt
 * deadline cancel the real HTTP request instead of leaving it running.
 */
export async function runResearchBatch(input: {
  chunks: string[][];
  control: ResearchBatchControl;
  /** Leads already persisted before this run; never researched twice. */
  resumeDoneIds?: string[];
  onProgress?: (progress: ResearchBatchProgress) => void;
  /** Called after each lead's result is persisted server-side. */
  onLeadSaved?: (leadId: string, status: string) => void;
  /** Test injection. */
  post?: (
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ) => Promise<ResearchBatchStepResponse>;
  wait?: (ms: number) => Promise<void>;
}): Promise<ResearchBatchOutcome> {
  const post =
    input.post ??
    ((path: string, body: unknown, signal?: AbortSignal) =>
      authedPost<ResearchBatchStepResponse>(path, body, {
        retryTransient: false,
        signal,
      }));
  const wait = input.wait ?? sleep;
  const alreadyDone = new Set((input.resumeDoneIds ?? []).filter(Boolean));
  const leadIds = input.chunks
    .flat()
    .filter(Boolean)
    .filter((id) => !alreadyDone.has(id));
  const total = leadIds.length;

  let done = 0;
  let verified = 0;
  let skipped = 0;
  const processed: string[] = [];
  const failed: { id: string; error: string }[] = [];
  /** Leads already saved by this run, so a retry never repeats the work. */
  const saved = new Set<string>();

  if (input.control.stopped || total === 0) {
    return { verified: 0, skipped: 0, processed: [], failed: [], stopped: Boolean(input.control.stopped) };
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
    processItem: async ({ item: leadId, signal }) => {
      while (input.control.paused && !input.control.stopped) {
        await wait(250);
      }
      if (input.control.stopped) return { state: "already_finalized" };
      // Never spend a second request on a lead this run already saved.
      if (saved.has(leadId)) return { state: "already_finalized" };

      const result = await post("/api/research/batch-step", { leadIds: [leadId] }, signal);
      processed.push(...(result.processed ?? []));
      failed.push(...(result.failed ?? []));
      verified += result.verified ?? 0;
      skipped += result.skipped ?? 0;
      for (const savedResult of result.results ?? []) {
        saved.add(savedResult.leadId);
        input.onLeadSaved?.(savedResult.leadId, savedResult.researchStatus);
      }
      for (const id of result.processed ?? []) saved.add(id);

      // The server ran out of time for this lead: keep it in the retry queue
      // instead of counting it as researched.
      if ((result.deferred ?? []).includes(leadId)) {
        return { retry: true, reason: "The server ran out of time for this lead." };
      }
      if ((result.failed ?? []).some((entry) => entry.id === leadId)) {
        return { retry: true, reason: (result.failed ?? []).find((entry) => entry.id === leadId)?.error };
      }
      // `processed` is only written when the research pipeline completed.
      if (!saved.has(leadId)) {
        return { retry: true, reason: "Research did not finish for this lead." };
      }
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
