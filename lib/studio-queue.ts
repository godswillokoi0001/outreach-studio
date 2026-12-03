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
  paused: boolean;
  pauseReason?: string;
}

export interface StudioItemFailMeta {
  isSystemError: boolean;
}

export interface RunStudioQueueInput {
  items: StudioQueueItem[];
  /** Performs one item's rewrite. Must honour `signal` (it carries the timeout). */
  rewrite: (messageId: string, signal: AbortSignal) => Promise<void>;
  /** True only for an explicit Stop or an unmounted drawer. */
  shouldStop?: () => boolean;
  onItemStart?: (messageId: string, index: number, total: number) => void;
  onItemDone?: (messageId: string, index: number, total: number) => void;
  onItemFailed?: (
    messageId: string,
    reason: string,
    index: number,
    total: number,
    meta?: StudioItemFailMeta,
  ) => void;
  /** Opens the safety pause before a provider outage is mislabelled as bad email. */
  onCircuitOpen?: (event: { messageId: string; reason: string; consecutive: number }) => void;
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
 * A 429/502/503/timeout/network blip or gateway cooling-down error is worth
 * automatic retries. Three consecutive system/API/AI-provider errors (HTTP
 * 4xx/5xx, timeout, or cooling down) pause the queue immediately instead of
 * marching through 40 emails and marking them bad.
 */
export function isTransientStudioError(err: unknown): boolean {
  if (err instanceof StudioItemTimeoutError) return true;
  if (err && typeof err === "object" && (err as { retryable?: unknown }).retryable === true) {
    return true;
  }
  const status = Number((err as { status?: unknown } | null)?.status ?? 0);
  if ([408, 413, 425, 429, 500, 502, 503, 504].includes(status)) return true;
  const message = err instanceof Error ? err.message : String(err ?? "");
  return /429|500|502|503|504|413|timed? ?out|timeout|network|fetch failed|aborted|rate limit|cooling down|click retry|all enabled ai|no enabled ai|temporarily unavailable|overloaded|html page instead of json|incomplete response|empty response|empty json|empty subject|not valid json|gateway|unexpected token|ai service|ai provider/i.test(
    message,
  );
}

/**
 * Any HTTP 4xx/5xx API/system/AI-provider error counts toward the 3-strike
 * circuit breaker (except pure per-item record blockers).
 */
export function isSystemStudioError(err: unknown): boolean {
  if (isTransientStudioError(err)) return true;
  const status = Number((err as { status?: unknown } | null)?.status ?? 0);
  if (status >= 400) return true;
  const message = err instanceof Error ? err.message : String(err ?? "");
  return /byok|api key|provider|quota|cooling down|rate limit|timed? ?out|timeout|network|fetch failed|http\s*[45]\d\d/i.test(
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
  "gmail",
  "googlemail",
  "yahoo",
  "ymail",
  "outlook",
  "hotmail",
  "icloud",
  "aol",
  "protonmail",
  "proton",
  "live",
  "msn",
  "comcast",
  "verizon",
  "sbcglobal",
  "email",
  "and speak",
  "in ways",
  "click here",
  "learn more",
  "read more",
  "contact us",
  "home page",
  "homepage",
]);

export const FREE_WEBMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "ymail.com",
  "rocketmail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "comcast.net",
  "att.net",
  "sbcglobal.net",
  "verizon.net",
]);

function extractHost(source: string | null | undefined): string {
  const raw = (source ?? "").trim();
  if (!raw) return "";
  let host = raw.replace(/^[a-z]+:\/\//i, "");
  if (host.includes("@")) host = host.split("@").pop() ?? "";
  host = host.split(/[/?#]/)[0] ?? "";
  host = host.replace(/^www\./i, "").toLowerCase();
  return host;
}

export function isFreeWebmailDomain(source: string | null | undefined): boolean {
  const host = extractHost(source);
  if (!host) return false;
  return FREE_WEBMAIL_DOMAINS.has(host);
}

export function isPlaceholderProspectLabel(value: string | null | undefined): boolean {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return true;
  // Random alphanumeric tokens (e.g. jbw2xmu5gvr) are never display names.
  if (!/\s/.test(trimmed) && /^[a-z0-9]{4,}$/i.test(trimmed) && /\d/.test(trimmed)) return true;
  const normalized = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9/ ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return true;
  if (PLACEHOLDER_LABELS.has(normalized)) return true;
  return /^(?:verified )?google (?:business )?listing$/.test(normalized);
}

/** `standrews-church.org` -> `St Andrews Church` (never returns webmail brand names like "Gmail"). */
export function prospectDomainLabel(source: string | null | undefined): string {
  const host = extractHost(source);
  if (!host || !host.includes(".")) return "";
  if (FREE_WEBMAIL_DOMAINS.has(host)) return "";
  const first = host.split(".")[0] ?? "";
  const words = first
    .replace(/[-_+]+/g, " ")
    .replace(/[^a-zA-Z0-9 ]/g, " ")
    .trim();
  if (!words) return "";
  const formatted = words
    .split(/\s+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
  return isPlaceholderProspectLabel(formatted) ? "" : formatted;
}

function humanizeEmailPrefix(email: string | null | undefined): string {
  const clean = (email ?? "").trim();
  if (!clean.includes("@")) return "";
  const local = clean.split("@")[0] ?? "";
  const parts = local
    .split(/[._+-]+/)
    .map((p) => p.replace(/[^a-zA-Z0-9]/g, ""))
    .filter(Boolean);
  if (parts.length === 0) return clean;
  const candidate = parts
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
  if (isPlaceholderProspectLabel(candidate) || /^(?:info|office|contact|admin|support|sales|hello|team)$/i.test(candidate)) {
    return clean;
  }
  return candidate;
}

/**
 * Real prospect name, in order:
 * 1. Validated organization/church name
 * 2. Validated real human contact name
 * 3. Non-webmail domain of website/email
 * 4. Clean humanized email prefix (or full email) for free webmail — NEVER "Gmail".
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
  const emailLabel = humanizeEmailPrefix(input.email);
  if (emailLabel) return emailLabel;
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
  let consecutiveSystemErrors = 0;

  for (let position = 0; position < total; position += 1) {
    if (input.shouldStop?.()) return { total, done, failed, stopped: true, paused: false };
    // Clean pause between items so a burst never trips the provider's limiter.
    if (position > 0 && staggerMs > 0) await sleep(staggerMs);
    if (input.shouldStop?.()) return { total, done, failed, stopped: true, paused: false };

    const { messageId } = items[position];
    const index = position + 1;
    input.onItemStart?.(messageId, index, total);

    let lastError: unknown = null;
    let succeeded = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (input.shouldStop?.()) return { total, done, failed, stopped: true, paused: false };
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
      consecutiveSystemErrors = 0;
      done += 1;
      input.onItemDone?.(messageId, index, total);
    } else {
      const reason = studioFailureReason(lastError);
      const isSys = isSystemStudioError(lastError);
      failed += 1;
      input.onItemFailed?.(messageId, reason, index, total, { isSystemError: isSys });
      if (isSys) {
        consecutiveSystemErrors += 1;
        if (consecutiveSystemErrors >= 3) {
          input.onCircuitOpen?.({ messageId, reason, consecutive: consecutiveSystemErrors });
          return { total, done, failed, stopped: false, paused: true, pauseReason: reason };
        }
      } else {
        consecutiveSystemErrors = 0;
      }
    }
    input.onProgress?.({ total, index, done, failed, messageId });
  }

  return { total, done, failed, stopped: false, paused: false };
}
