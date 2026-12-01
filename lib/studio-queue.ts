/**
 * Sequential, re-render-proof runner for AI Rewrite Studio.
 *
 * The Studio used to hand a batch to one server-side loop. A single item's 429,
 * timeout or hiccup ended that loop and left every remaining item pending with
 * nobody driving it. This runner is deliberately framework-free: it owns its own
 * index, keeps running while React re-renders, and only ever stops when the
 * caller says so (Stop pressed, or the drawer unmounted).
 *
 * Every item is isolated: one failure is recorded against that item alone and
 * the queue immediately moves to the next one.
 */

import { MAX_PROCESS_ATTEMPTS, computeRetryDelayMs } from "./resilience/policy";

export const STUDIO_ITEM_TIMEOUT_MS = 45_000;
export const STUDIO_ITEM_STAGGER_MS = 400;
export const STUDIO_RETRY_DELAY_MS = 2_500;
/** Same single flat cap as every other non-sending workflow. */
export const STUDIO_MAX_ITEM_ATTEMPTS = MAX_PROCESS_ATTEMPTS;

export interface StudioQueueItem {
  messageId: string;
}

export interface StudioQueueProgress {
  total: number;
  /** 1-based index of the item that just finished. */
  index: number;
  done: number;
  failed: number;
  messageId: string;
}

export interface StudioQueueResult {
  total: number;
  done: number;
  failed: number;
  stopped: boolean;
}

export interface RunStudioQueueInput {
  items: StudioQueueItem[];
  /** Performs one item's rewrite. Must honour `signal` (it carries the timeout). */
  rewrite: (messageId: string, signal: AbortSignal) => Promise<void>;
  /** True only for an explicit Stop or an unmounted drawer. */
  shouldStop?: () => boolean;
  onItemStart?: (messageId: string, index: number, total: number) => void;
  onItemDone?: (messageId: string, index: number, total: number) => void;
  onItemFailed?: (messageId: string, reason: string, index: number, total: number) => void;
  /** Calm live retry status for the item in hand. */
  onRetry?: (event: { messageId: string; attempt: number; maxAttempts: number; delayMs: number; reason: string }) => void;
  onProgress?: (progress: StudioQueueProgress) => void;
  itemTimeoutMs?: number;
  staggerMs?: number;
  retryDelayMs?: number;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class StudioItemTimeoutError extends Error {
  timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Timed out after ${Math.round(timeoutMs / 1000)}s`);
    this.name = "StudioItemTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One attempt, bounded by its own deadline so a hung request cannot freeze the queue. */
async function attemptWithTimeout<T>(
  task: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await task(controller.signal);
  } catch (err) {
    if (timedOut) throw new StudioItemTimeoutError(timeoutMs);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A 429/502/503/timeout/network blip is worth exactly one automatic retry.
 * Anything else (missing lead, no copy, protocol refusal) is final immediately.
 */
export function isTransientStudioError(err: unknown): boolean {
  if (err instanceof StudioItemTimeoutError) return true;
  const status = Number((err as { status?: unknown } | null)?.status ?? 0);
  if ([408, 425, 429, 500, 502, 503, 504].includes(status)) return true;
  const message = err instanceof Error ? err.message : String(err ?? "");
  return /429|500|502|503|504|timed? ?out|timeout|network|fetch failed|aborted|rate limit|temporarily unavailable|overloaded|html page instead of json|incomplete response|empty response|gateway|unexpected token/i.test(
    message,
  );
}

/** A single clean line for the item badge — never a stack trace. */
export function studioFailureReason(err: unknown): string {
  const raw =
    err instanceof StudioItemTimeoutError
      ? `Timed out after ${Math.round(err.timeoutMs / 1000)}s`
      : err instanceof Error
        ? err.message
        : String(err ?? "");
  const firstLine = raw.replace(/\s+/g, " ").trim();
  if (!firstLine) return "Rewrite failed";
  return firstLine.length > 140 ? `${firstLine.slice(0, 137)}…` : firstLine;
}

/**
 * Labels that are not names. They leaked from scraped listings into the queue,
 * so they are rejected instead of being shown to the user as a company.
 */
const PLACEHOLDER_LABELS = new Set([
  "verified google listing",
  "verified google business listing",
  "google listing",
  "n a",
  "na",
  "n/a",
  "unnamed prospect",
  "find",
  "unknown",
  "none",
  "null",
  "undefined",
  "prospect",
  "no name",
]);

export function isPlaceholderProspectLabel(value: string | null | undefined): boolean {
  const normalized = (value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9/ ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return true;
  if (PLACEHOLDER_LABELS.has(normalized)) return true;
  return /^(?:verified )?google (?:business )?listing$/.test(normalized);
}

/** `standrews-church.org` -> `St Andrews Church` */
export function prospectDomainLabel(source: string | null | undefined): string {
  const raw = (source ?? "").trim();
  if (!raw) return "";
  let host = raw.replace(/^[a-z]+:\/\//i, "");
  if (host.includes("@")) host = host.split("@").pop() ?? "";
  host = host.split(/[/?#]/)[0] ?? "";
  host = host.replace(/^www\./i, "");
  if (!host || !host.includes(".")) return "";
  const first = host.split(".")[0] ?? "";
  const words = first
    .replace(/[-_+]+/g, " ")
    .replace(/[^a-zA-Z0-9 ]/g, " ")
    .trim();
  if (!words) return "";
  return words
    .split(/\s+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

/**
 * Real prospect name, in order: company -> contact -> domain of website/email.
 * Never returns "Verified Google listing" or "N/A".
 */
export function studioProspectLabel(input: {
  business?: string | null;
  companyName?: string | null;
  contactName?: string | null;
  website?: string | null;
  email?: string | null;
}): string {
  const candidates = [input.companyName, input.business, input.contactName];
  for (const candidate of candidates) {
    if (!isPlaceholderProspectLabel(candidate)) return String(candidate).trim();
  }
  for (const source of [input.website, input.email]) {
    const label = prospectDomainLabel(source);
    if (label && !isPlaceholderProspectLabel(label)) return label;
  }
  return "No name on record";
}

/**
 * Run every queued item, one at a time, until done or explicitly stopped.
 * Never throws: a failure is recorded and the queue continues.
 */
export async function runStudioQueue(input: RunStudioQueueInput): Promise<StudioQueueResult> {
  const items = input.items ?? [];
  const total = items.length;
  const sleep = input.sleep ?? defaultSleep;
  const timeoutMs = input.itemTimeoutMs ?? STUDIO_ITEM_TIMEOUT_MS;
  const staggerMs = input.staggerMs ?? STUDIO_ITEM_STAGGER_MS;
  const maxAttempts = Math.max(1, input.maxAttempts ?? STUDIO_MAX_ITEM_ATTEMPTS);

  let done = 0;
  let failed = 0;

  for (let position = 0; position < total; position += 1) {
    if (input.shouldStop?.()) return { total, done, failed, stopped: true };
    // Clean pause between items so a burst never trips the provider's limiter.
    if (position > 0 && staggerMs > 0) await sleep(staggerMs);
    if (input.shouldStop?.()) return { total, done, failed, stopped: true };

    const { messageId } = items[position];
    const index = position + 1;
    input.onItemStart?.(messageId, index, total);

    let lastError: unknown = null;
    let succeeded = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (input.shouldStop?.()) return { total, done, failed, stopped: true };
      try {
        await attemptWithTimeout((signal) => input.rewrite(messageId, signal), timeoutMs);
        succeeded = true;
        break;
      } catch (err) {
        lastError = err;
        const canRetry = attempt < maxAttempts && isTransientStudioError(err);
        if (!canRetry) break;
        const delayMs = computeRetryDelayMs(attempt);
        input.onRetry?.({
          messageId,
          attempt,
          maxAttempts,
          delayMs,
          reason: studioFailureReason(err),
        });
        await sleep(delayMs);
      }
    }

    if (succeeded) {
      done += 1;
      input.onItemDone?.(messageId, index, total);
    } else {
      failed += 1;
      input.onItemFailed?.(messageId, studioFailureReason(lastError), index, total);
    }
    input.onProgress?.({ total, index, done, failed, messageId });
  }

  return { total, done, failed, stopped: false };
}
