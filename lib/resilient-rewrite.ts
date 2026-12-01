/**
 * Client-side self-healing for Rewrite and AI Rewrite Studio.
 *
 * A transient provider hiccup (429, 502, 503, timeout, or a server answer with
 * `retryable: true`) must not stop the user's rewrite: the same request is
 * retried twice with jittered backoff while the editor keeps the visible draft.
 * Only after every server hop AND every client retry fail does the UI show an
 * error with the per-provider reason.
 */

import { MAX_PROCESS_ATTEMPTS, computeRetryDelayMs } from "./resilience/policy";

/** One flat 8-attempt budget, shared with every other non-sending workflow. */
export const AUTO_HEALING_MAX_ATTEMPTS = MAX_PROCESS_ATTEMPTS;
/** Jittered escalating backoff between attempts (1.5s → 25s). */
export const AUTO_HEALING_DELAYS_MS = [1_500, 3_000, 5_000, 8_000, 12_000, 16_000, 20_000, 25_000] as const;
export const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export interface AutoHealingStatus {
  attempt: number;
  maxAttempts: number;
  message: string;
}

export class AutoHealingError extends Error {
  status: number;
  attempts: number;
  providerSummary?: string;

  constructor(message: string, opts: { status: number; attempts: number; providerSummary?: string }) {
    super(message);
    this.name = "AutoHealingError";
    this.status = opts.status;
    this.attempts = opts.attempts;
    this.providerSummary = opts.providerSummary;
  }
}

/** True when the failure is worth an automatic retry. */
export function isTransientFailure(status: number, payload?: unknown): boolean {
  if (TRANSIENT_STATUSES.has(status)) return true;
  if (payload && typeof payload === "object") {
    const record = payload as { retryable?: unknown };
    if (record.retryable === true) return true;
  }
  return false;
}

function payloadMessage(payload: unknown): string {
  if (payload && typeof payload === "object") {
    const record = payload as { error?: unknown; message?: unknown };
    if (typeof record.error === "string" && record.error.trim()) return record.error.trim();
    if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
  }
  return "The AI service could not finish this rewrite.";
}

function payloadProviderSummary(payload: unknown): string | undefined {
  if (payload && typeof payload === "object") {
    const record = payload as { providerSummary?: unknown };
    if (typeof record.providerSummary === "string" && record.providerSummary.trim()) {
      return record.providerSummary.trim();
    }
  }
  return undefined;
}

function errorStatus(err: unknown): number {
  if (err instanceof AutoHealingError) return err.status;
  if (err && typeof err === "object") {
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number") return status;
  }
  return 0;
}

function errorProviderSummary(err: unknown): string | undefined {
  if (err instanceof AutoHealingError) return err.providerSummary;
  if (err && typeof err === "object") {
    const summary = (err as { providerSummary?: unknown }).providerSummary;
    if (typeof summary === "string" && summary.trim()) return summary.trim();
  }
  return undefined;
}

function expectsRetry(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { retryable?: unknown }).retryable === true);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run one rewrite request with automatic transient recovery.
 *
 * `request` performs the HTTP call and must throw an `AutoHealingError` (or any
 * error carrying `status`) for a failed attempt; transient ones are retried.
 */
export async function runAutoHealingRewrite<T>(input: {
  request: (attempt: number) => Promise<T>;
  onStatus?: (status: AutoHealingStatus) => void;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
}): Promise<T> {
  const maxAttempts = Math.max(1, input.maxAttempts ?? AUTO_HEALING_MAX_ATTEMPTS);
  const sleep = input.sleep ?? delay;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (input.signal?.aborted) throw new AutoHealingError("Rewrite cancelled.", { status: 499, attempts: attempt });
    if (attempt > 1) {
      input.onStatus?.({
        attempt,
        maxAttempts,
        message: `Switching AI engine & refreshing automatically (attempt ${attempt}/${maxAttempts})…`,
      });
    }
    try {
      return await input.request(attempt);
    } catch (err) {
      lastError = err;
      const status = errorStatus(err);
      const transient =
        expectsRetry(err) ||
        isTransientFailure(status) ||
        err instanceof TypeError ||
        (err instanceof Error && /timed out|timeout|network|fetch failed|aborted/i.test(err.message));
      if (!transient || attempt === maxAttempts) {
        if (err instanceof AutoHealingError) throw err;
        throw new AutoHealingError(
          err instanceof Error && err.message.trim() ? err.message.trim() : "The AI service could not finish this rewrite.",
          { status, attempts: attempt, providerSummary: errorProviderSummary(err) },
        );
      }
      // Jitter keeps many tabs from retrying in lockstep.
      await sleep(computeRetryDelayMs(attempt));
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new AutoHealingError("The AI service could not finish this rewrite.", { status: 0, attempts: maxAttempts });
}

/**
 * Fetch + JSON + transient classification, so a route can be wrapped in one
 * line: `healingPost(url, body, onStatus)`.
 */
export async function healingFetch<T>(input: {
  url: string;
  body: unknown;
  headers?: Record<string, string>;
  onStatus?: (status: AutoHealingStatus) => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  parse?: (payload: unknown) => T;
}): Promise<T> {
  const fetchImpl = input.fetchImpl ?? fetch;
  return runAutoHealingRewrite<T>({
    signal: input.signal,
    sleep: input.sleep,
    onStatus: input.onStatus,
    request: async () => {
      const response = await fetchImpl(input.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(input.headers ?? {}) },
        body: JSON.stringify(input.body ?? {}),
        signal: input.signal,
        cache: "no-store",
      });
      const raw = await response.text();
      let payload: unknown = {};
      let parseFailed = false;
      if (raw.trim().length > 0) {
        try {
          payload = JSON.parse(raw) as unknown;
        } catch {
          payload = {};
          parseFailed = true;
        }
      }
      if (!response.ok) {
        throw new AutoHealingError(
          parseFailed ? `Request failed (HTTP ${response.status}).` : payloadMessage(payload),
          {
            status: response.status,
            attempts: 1,
            providerSummary: payloadProviderSummary(payload),
          },
        );
      }
      if (parseFailed) {
        throw new AutoHealingError("The server returned an HTML or incomplete response.", {
          status: 502,
          attempts: 1,
        });
      }
      return input.parse ? input.parse(payload) : (payload as T);
    },
  });
}
