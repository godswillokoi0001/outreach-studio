/**
 * Re-render-proof runners for every non-sending workflow.
 *
 * `runWithAutoRetry` wraps ONE async operation (a chat turn, a research lookup,
 * an Operator action, one rewrite, a scheduling DB write). `runBatchUntilDone`
 * drives a whole queue (10, 25, 50, 400+ items) until every item is terminal or
 * the caller's `stopRef` says stop.
 *
 * Both are framework-free: no React import, no `useEffect` cleanup, no state
 * ownership. A queue therefore keeps running while the page re-renders, changes
 * tab or receives fresh rows. Nothing here sends email, replies to a prospect
 * or schedules a follow-up.
 */

import {
  MAX_PROCESS_ATTEMPTS,
  PROCESS_ATTEMPT_TIMEOUT_MS,
  ProcessExhaustedError,
  ProcessStoppedError,
  ProcessTimeoutError,
  classifyProcessFailure,
  computeRetryDelayMs,
  describeProcessFailure,
  describeRetryStatus,
  isProcessStopped,
} from "./policy";

export interface StopRef {
  current: boolean;
}

export interface AutoRetryAttemptContext {
  /** 1-based. */
  attempt: number;
  maxAttempts: number;
  /** Providers that already failed this operation, so the next hop rotates. */
  avoidProviders: string[];
  /** Why the previous attempt failed, for an escalating prompt/fix. */
  previousReason: string | null;
  /** Aborted on Stop or when this attempt's own deadline passes. */
  signal: AbortSignal;
}

export interface AutoRetryEvent {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  reason: string;
  avoidProviders: string[];
  /** Calm one-liner the UI can render as-is. */
  status: string;
}

export interface RunWithAutoRetryInput<T> {
  label?: string;
  execute: (context: AutoRetryAttemptContext) => Promise<T>;
  /** Override the shared classifier for a feature-specific rule. */
  isRetryable?: (error: unknown) => boolean;
  onRetry?: (event: AutoRetryEvent) => void;
  /** User Stop. Honoured instantly, also during the wait between attempts. */
  signal?: AbortSignal;
  maxAttempts?: number;
  attemptTimeoutMs?: number;
  /** Test injection. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function abortReason(signal: AbortSignal): unknown {
  // A plain `controller.abort()` carries a DOMException named AbortError; a user
  // Stop must surface as our own stop type so nothing retries it.
  const reason = (signal as AbortSignal & { reason?: unknown }).reason;
  if (reason instanceof Error && reason.name !== "AbortError") return reason;
  return new ProcessStoppedError();
}

/** Wait, but wake up the moment Stop is pressed. */
async function interruptibleSleep(
  ms: number,
  signal: AbortSignal | undefined,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (!signal) {
    if (ms > 0) await sleep(ms);
    return;
  }
  if (signal.aborted) throw abortReason(signal);
  if (ms <= 0) return;
  const step = 100;
  let remaining = ms;
  while (remaining > 0) {
    if (signal.aborted) throw abortReason(signal);
    const slice = Math.min(step, remaining);
    await sleep(slice);
    remaining -= slice;
  }
  if (signal.aborted) throw abortReason(signal);
}

function providerOf(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const value = (error as { provider?: unknown }).provider;
  return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : null;
}

/**
 * Run one operation until it succeeds or the 8-attempt budget is spent.
 *
 * Every attempt has its own 30s deadline, so a dead socket can never leave the
 * UI spinning. Stop aborts mid-flight and mid-wait. The attempt's AbortSignal
 * is forwarded to the caller, so the real network request is cancelled, and the
 * deadline also rejects on its own for work that ignores the signal. A human
 * blocker, 401/403 or an explicit Stop is never retried.
 */
export async function runWithAutoRetry<T>(input: RunWithAutoRetryInput<T>): Promise<T> {
  const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? MAX_PROCESS_ATTEMPTS));
  const attemptTimeoutMs = Math.max(1_000, input.attemptTimeoutMs ?? PROCESS_ATTEMPT_TIMEOUT_MS);
  const sleep = input.sleep ?? defaultSleep;
  const avoidProviders: string[] = [];
  let previousReason: string | null = null;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (input.signal?.aborted) throw abortReason(input.signal);

    const controller = new AbortController();
    let timedOut = false;
    const onStop = () => controller.abort(new ProcessStoppedError());
    input.signal?.addEventListener("abort", onStop, { once: true });
    // The deadline does not trust the operation to honour the signal. It owns a
    // rejection of its own, so this attempt ends on time even if a third-party
    // fetch keeps running. Anything the operation returns later is discarded.
    let rejectDeadline: ((error: unknown) => void) | null = null;
    const deadline = new Promise<never>((_, reject) => {
      rejectDeadline = reject;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      const timeout = new ProcessTimeoutError(attemptTimeoutMs);
      controller.abort(timeout);
      rejectDeadline?.(timeout);
    }, attemptTimeoutMs);

    try {
      const result = await Promise.race([
        input.execute({
          attempt,
          maxAttempts,
          avoidProviders: [...avoidProviders],
          previousReason,
          signal: controller.signal,
        }),
        deadline,
      ]);
      // A result stamped after the deadline must never be treated as success.
      if (timedOut) throw new ProcessTimeoutError(attemptTimeoutMs);
      return result;
    } catch (rawError) {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onStop);

      if (input.signal?.aborted) throw abortReason(input.signal);
      const error = timedOut ? new ProcessTimeoutError(attemptTimeoutMs) : rawError;
      lastError = error;

      const failure = classifyProcessFailure(error);
      const retryable = input.isRetryable ? input.isRetryable(error) : failure.retryable;
      // Stop, a human blocker, an auth failure, or the final attempt: leave now.
      if (!retryable || attempt >= maxAttempts) {
        // A timeout keeps its own type: callers must be able to tell a deadline
        // apart from an exhausted retry budget.
        if (failure.kind === "retryable" && attempt >= maxAttempts && !(error instanceof ProcessTimeoutError)) {
          throw new ProcessExhaustedError(failure.reason, {
            status: failure.status,
            attempts: attempt,
            maxAttempts,
            retryAfterMs: failure.retryAfterMs,
          });
        }
        throw error;
      }

      const provider = providerOf(error);
      if (provider && !avoidProviders.includes(provider)) avoidProviders.push(provider);
      previousReason = failure.reason;

      const delayMs = computeRetryDelayMs(attempt, failure.retryAfterMs, input.random);
      input.onRetry?.({
        attempt,
        maxAttempts,
        delayMs,
        reason: failure.reason,
        avoidProviders: [...avoidProviders],
        status: describeRetryStatus({
          attempt: attempt + 1,
          maxAttempts,
          delayMs,
          reason: failure.reason,
          switchingProvider: Boolean(provider) || avoidProviders.length > 0,
        }),
      });
      await interruptibleSleep(delayMs, input.signal, sleep);
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onStop);
    }
  }

  const reason = describeProcessFailure(lastError);
  throw lastError instanceof ProcessExhaustedError
    ? lastError
    : new ProcessExhaustedError(reason, { attempts: maxAttempts, maxAttempts });
}

export type BatchItemTerminalState =
  | "completed"
  | "already_finalized"
  | "held_human_blocker"
  | "failed_after_8_attempts";

export interface BatchItemAck {
  /** The item was already in a final state before any attempt. */
  state?: "completed" | "already_finalized" | "held_human_blocker";
  /** True when the server handled the request cleanly yet the item needs another automatic pass. */
  retry?: boolean;
  reason?: string;
  retryAfterMs?: number | null;
}

export interface BatchItemContext<TItem> extends AutoRetryAttemptContext {
  item: TItem;
}

export interface BatchItemOutcome<TItem> {
  item: TItem;
  state: BatchItemTerminalState;
  attempts: number;
  reason?: string;
}

export interface BatchProgress {
  total: number;
  done: number;
  failed: number;
  held: number;
  /** Items still waiting for a retry. */
  retrying: number;
}

export interface BatchRunResult<TItem> {
  total: number;
  done: number;
  failed: number;
  held: number;
  stopped: boolean;
  outcomes: BatchItemOutcome<TItem>[];
}

export interface RunBatchUntilDoneInput<TItem> {
  items: TItem[];
  processItem: (context: BatchItemContext<TItem>) => Promise<void | BatchItemAck>;
  onItemDone?: (outcome: BatchItemOutcome<TItem>, index: number) => void;
  onProgress?: (progress: BatchProgress) => void;
  /** Stop button. A plain `{ current: boolean }`, so re-renders cannot cancel. */
  stopRef?: StopRef;
  maxAttemptsPerItem?: number;
  staggerMs?: number;
  attemptTimeoutMs?: number;
  /** Injected only for tests. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Injectable clock, for deterministic retry windows in tests. */
  now?: () => number;
}

interface PendingEntry<TItem> {
  item: TItem;
  index: number;
  attempts: number;
  nextAt: number;
  previousReason: string | null;
  avoidProviders: string[];
}

/**
 * Drive a queue to 100% terminal states.
 *
 * Queue-rotation resilience: a transient failure increments that item's own
 * attempt counter and parks it with a `nextAt`, while the ready siblings keep
 * progressing. The run ends only when every item is `completed`,
 * `already_finalized`, `held_human_blocker`, or `failed_after_8_attempts`, or
 * when `stopRef.current` becomes true.
 */
export async function runBatchUntilDone<TItem>(
  input: RunBatchUntilDoneInput<TItem>,
): Promise<BatchRunResult<TItem>> {
  const items = input.items ?? [];
  const total = items.length;
  const maxAttempts = Math.max(1, Math.floor(input.maxAttemptsPerItem ?? MAX_PROCESS_ATTEMPTS));
  const attemptTimeoutMs = Math.max(1_000, input.attemptTimeoutMs ?? PROCESS_ATTEMPT_TIMEOUT_MS);
  const staggerMs = Math.max(0, input.staggerMs ?? 400);
  const sleep = input.sleep ?? defaultSleep;
  const now = input.now ?? (() => Date.now());

  const outcomes: BatchItemOutcome<TItem>[] = [];
  let done = 0;
  let failed = 0;
  let held = 0;
  let stopped = false;

  const queue: PendingEntry<TItem>[] = items.map((item, index) => ({
    item,
    index,
    attempts: 0,
    nextAt: 0,
    previousReason: null,
    avoidProviders: [],
  }));

  const report = () => {
    input.onProgress?.({
      total,
      done,
      failed,
      held,
      retrying: queue.filter((entry) => entry.attempts > 0).length,
    });
  };

  const finish = (entry: PendingEntry<TItem>, state: BatchItemTerminalState, reason?: string) => {
    const outcome: BatchItemOutcome<TItem> = {
      item: entry.item,
      state,
      attempts: entry.attempts,
      reason,
    };
    outcomes.push(outcome);
    if (state === "completed" || state === "already_finalized") done += 1;
    else if (state === "held_human_blocker") held += 1;
    else failed += 1;
    input.onItemDone?.(outcome, entry.index);
  };

  let firstItem = true;
  while (queue.length > 0) {
    if (input.stopRef?.current) {
      stopped = true;
      break;
    }

    const time = now();
    const dueIndex = queue.findIndex((entry) => entry.nextAt <= time);
    if (dueIndex === -1) {
      // Nothing is ready yet: wait until the soonest retry, but stay stoppable.
      const soonest = queue.reduce((min, entry) => Math.min(min, entry.nextAt), Number.POSITIVE_INFINITY);
      const waitMs = Math.max(50, Math.min(soonest - time, 2_000));
      await sleep(waitMs);
      continue;
    }

    if (!firstItem && staggerMs > 0) await sleep(staggerMs);
    firstItem = false;
    if (input.stopRef?.current) {
      stopped = true;
      break;
    }

    const entry = queue.splice(dueIndex, 1)[0];
    const attempt = entry.attempts + 1;

    const controller = new AbortController();
    let timedOut = false;
    let rejectDeadline: ((error: unknown) => void) | null = null;
    const deadline = new Promise<never>((_, reject) => {
      rejectDeadline = reject;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      const timeout = new ProcessTimeoutError(attemptTimeoutMs);
      controller.abort(timeout);
      rejectDeadline?.(timeout);
    }, attemptTimeoutMs);

    try {
      const ack = await Promise.race([
        input.processItem({
          item: entry.item,
          attempt,
          maxAttempts,
          avoidProviders: [...entry.avoidProviders],
          previousReason: entry.previousReason,
          signal: controller.signal,
        }),
        deadline,
      ]);
      // A lead that answers after its deadline is a timeout, not a completion:
      // its work must be retried rather than counted as done.
      if (timedOut) throw new ProcessTimeoutError(attemptTimeoutMs);
      if (ack?.retry) {
        const reason = ack.reason || "Needs another automatic pass.";
        entry.previousReason = reason;
        if (attempt < maxAttempts) {
          entry.attempts = attempt;
          entry.nextAt = now() + computeRetryDelayMs(attempt, ack.retryAfterMs ?? null, input.random);
          queue.push(entry);
          report();
          continue;
        }
        entry.attempts = attempt;
        finish(entry, "failed_after_8_attempts", reason);
        report();
        continue;
      }
      finish(entry, ack?.state ?? "completed");
      report();
    } catch (rawError) {
      const error = timedOut ? new ProcessTimeoutError(attemptTimeoutMs) : rawError;
      const failure = classifyProcessFailure(error);
      const provider = providerOf(error);
      if (provider && !entry.avoidProviders.includes(provider)) entry.avoidProviders.push(provider);
      entry.previousReason = failure.reason;

      if (failure.kind === "stopped" || isProcessStopped(error)) {
        stopped = true;
        finish(entry, "failed_after_8_attempts", "Stopped.");
        queue.length = 0;
        break;
      }

      if (failure.kind === "human_blocker") {
        finish(entry, "held_human_blocker", failure.reason);
        report();
        continue;
      }

      if (failure.retryable && attempt < maxAttempts) {
        entry.attempts = attempt;
        entry.nextAt = now() + computeRetryDelayMs(attempt, failure.retryAfterMs, input.random);
        // Back of the queue: ready siblings keep moving.
        queue.push(entry);
        report();
        continue;
      }

      finish(entry, "failed_after_8_attempts", failure.reason);
      report();
    } finally {
      clearTimeout(timer);
    }
  }

  if (stopped) {
    for (const entry of queue) {
      finish(entry, "failed_after_8_attempts", "Stopped.");
    }
    queue.length = 0;
    report();
  }

  return { total, done, failed, held, stopped, outcomes };
}
