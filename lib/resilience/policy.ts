/**
 * One shared retry policy for every NON-SENDING workflow.
 *
 * Research, rewriting, the Gatekeeper, scheduling, the Operator, Chat, the
 * Growth Advisor and Autopilot all classify their failures here, so a provider
 * blip is retried the same way everywhere and a genuine human blocker stops at
 * once. The cap is shallow on purpose: one flat 8-attempt budget, never nested
 * retry loops multiplying each other.
 *
 * Nothing in this module sends email, replies to a prospect or schedules a
 * follow-up — it is pure policy.
 */

import { isNonRetryableAiErrorClass } from "../llm/error-class";

export const MAX_PROCESS_ATTEMPTS = 8;

/** A dead socket must never leave a spinner running forever. */
export const PROCESS_ATTEMPT_TIMEOUT_MS = 30_000;

/** Escalating, jittered backoff for attempts 1..8. */
export const RETRY_DELAY_STEPS_MS = [1_500, 3_000, 5_000, 8_000, 12_000, 16_000, 20_000, 25_000] as const;

/** A provider-supplied `retryAfterMs` is honoured inside this window. */
export const RETRY_AFTER_MIN_MS = 2_000;
export const RETRY_AFTER_MAX_MS = 45_000;

export type ProcessFailureKind = "retryable" | "human_blocker" | "stopped" | "fatal";

export interface ProcessFailure {
  kind: ProcessFailureKind;
  retryable: boolean;
  status: number;
  reason: string;
  retryAfterMs: number | null;
}

/** The user pressed Stop (or the run was superseded by a newer one). */
export class ProcessStoppedError extends Error {
  status = 499;

  constructor(message = "Stopped.") {
    super(message);
    this.name = "ProcessStoppedError";
  }
}

/** One attempt exceeded its own deadline; the next attempt may still succeed. */
export class ProcessTimeoutError extends Error {
  status = 504;
  timeoutMs: number;

  constructor(timeoutMs: number = PROCESS_ATTEMPT_TIMEOUT_MS) {
    super(`Timed out after ${Math.round(timeoutMs / 1_000)}s`);
    this.name = "ProcessTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/** Every automatic attempt failed. The UI may now offer a manual Retry. */
export class ProcessExhaustedError extends Error {
  status: number;
  attempts: number;
  maxAttempts: number;
  retryAfterMs: number | null;

  constructor(
    reason: string,
    opts: { status?: number; attempts?: number; maxAttempts?: number; retryAfterMs?: number | null } = {},
  ) {
    super(reason);
    this.name = "ProcessExhaustedError";
    this.status = opts.status ?? 502;
    this.attempts = opts.attempts ?? MAX_PROCESS_ATTEMPTS;
    this.maxAttempts = opts.maxAttempts ?? MAX_PROCESS_ATTEMPTS;
    this.retryAfterMs = opts.retryAfterMs ?? null;
  }
}

export function isProcessStopped(error: unknown): boolean {
  if (error instanceof ProcessStoppedError) return true;
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; status?: unknown; stopped?: unknown };
  if (candidate.status === 499) return true;
  if (candidate.stopped === true) return true;
  return candidate.name === "AbortError" && (candidate as { cause?: unknown }).cause === "stop";
}

const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

/** Wording that means "a human has to fix this item", never a retry budget. */
const HUMAN_BLOCKER_PATTERNS = [
  /human_only_blocker/i,
  /human only/i,
  /missing (?:a )?(?:valid |usable )?(?:recipient|email|contact)(?: address)?/i,
  /no (?:valid |usable )?(?:recipient|email)(?: address)? (?:on|for) (?:this|the) (?:contact|lead)/i,
  /opted?[ -]?out/i,
  /unsubscribed/i,
  /bounced/i,
  /suppressed/i,
  /do not contact/i,
  /already (?:been )?(?:sent|scheduled|approved|finali[sz]ed)/i,
  /contact (?:is|has been) stopped/i,
];

/** Wording that means "this is a temporary capacity/shape problem". */
const RETRYABLE_PATTERNS = [
  /failed to fetch/i,
  /network ?error/i,
  /fetch failed/i,
  /econnreset/i,
  /etimedout/i,
  /socket hang up/i,
  /timed? ?out/i,
  /timeout/i,
  /rate.?limit/i,
  /too many requests/i,
  /quota/i,
  /temporarily (?:busy|unavailable)/i,
  /service unavailable/i,
  /overloaded/i,
  /cooling down/i,
  /all providers/i,
  /needs ?another ?pass/i,
  /needs? another pass/i,
  /auto[_-]?fixable/i,
  /greeting/i,
  /proof/i,
  /sign[ -]?off/i,
  /structured json/i,
  /malformed json/i,
  /invalid json/i,
  /empty (?:completion|response|rewrite|subject|body)/i,
  /schema/i,
  /failover/i,
  /aborted/i,
  /scrape/i,
  /search (?:timed out|failed)/i,
  /html page instead of json/i,
  /incomplete response/i,
  /empty response/i,
  /http\s*(?:408|425|429|500|502|503|504)/i,
  /gateway time-?out|bad gateway|function_invocation_timeout|deployment_not_found/i,
  /unexpected token\s*</i,
];

const FATAL_STATUSES = new Set([400, 401, 403, 404, 405, 422]);

function statusFrom(error: unknown): number {
  if (!error || typeof error !== "object") return 0;
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number" && Number.isFinite(status)) return status;
  const code = (error as { statusCode?: unknown }).statusCode;
  if (typeof code === "number" && Number.isFinite(code)) return code;
  return 0;
}

function retryAfterFrom(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const value = (error as { retryAfterMs?: unknown }).retryAfterMs;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  return null;
}

export function describeProcessFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const firstLine = message.replace(/\s+/g, " ").trim();
  if (firstLine) return firstLine.length > 200 ? `${firstLine.slice(0, 197)}…` : firstLine;
  return "The process could not finish this step.";
}

/** Wording that means "a human must fix billing or credentials first". */
const BILLING_AUTH_PATTERNS = [
  /billing[ -]?(?:restricted|required|error|issue)/i,
  /payment required/i,
  /insufficient (?:credit|credits|balance|funds)/i,
  /no resource package|resource package (?:exhausted|expired)|top[ -]?up/i,
  /invalid (?:api )?key|invalid credentials|incorrect api key/i,
  /api key (?:is )?(?:invalid|expired|revoked|rejected)/i,
  /unauthorized|authentication (?:failed|error)/i,
];

/**
 * True when an AI failure is a billing/auth wall: retrying the identical
 * request (per item, per attempt, per bulk job) can never succeed until a
 * human tops up billing or replaces the key. Structured signals from the
 * gateway (`errorClass`, `code`, provider flags, HTTP 402) win over any
 * `retryable: true` an outer layer attached; clear billing/auth wording is
 * honoured next. A mixed provider-state summary ("Google: auth \u00b7 Groq:
 * 429") deliberately does not match — that pool may recover on its own.
 */
export function isAiBillingOrAuthFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return typeof error === "string" && BILLING_AUTH_PATTERNS.some((pattern) => pattern.test(error));
  }
  const candidate = error as {
    errorClass?: unknown;
    code?: unknown;
    status?: unknown;
    authFailed?: unknown;
    creditsExhausted?: unknown;
    billingExhausted?: unknown;
  };
  if (typeof candidate.errorClass === "string" && isNonRetryableAiErrorClass(candidate.errorClass)) {
    return true;
  }
  if (
    typeof candidate.code === "string" &&
    /billing|invalid_credentials|auth_blocked|no_platform_keys|byok_key_missing/i.test(candidate.code)
  ) {
    return true;
  }
  if (candidate.authFailed === true || candidate.creditsExhausted === true || candidate.billingExhausted === true) {
    return true;
  }
  if (candidate.status === 402) return true;
  const reason = describeProcessFailure(error);
  return BILLING_AUTH_PATTERNS.some((pattern) => pattern.test(reason));
}

/**
 * Bulk circuit breaker: once one item hits a billing/auth wall, every later
 * item would hit the same wall. Trip once, stop spending attempts, and let
 * the job report the un-attempted remainder honestly instead of failing
 * each item individually against a dead provider account.
 */
export interface AiCircuitBreaker {
  readonly tripped: boolean;
  readonly reason: string | null;
  /** Record an item failure; returns true when the breaker is (now) open. */
  recordFailure(error: unknown): boolean;
}

export function createAiCircuitBreaker(): AiCircuitBreaker {
  let reason: string | null = null;
  return {
    get tripped() {
      return reason !== null;
    },
    get reason() {
      return reason;
    },
    recordFailure(error: unknown): boolean {
      if (reason !== null) return true;
      if (!isAiBillingOrAuthFailure(error)) return false;
      reason = describeProcessFailure(error);
      return true;
    },
  };
}

/**
 * Decide once what a failure means. Retryable failures get the remaining
 * budget; a human blocker parks ONLY its own item; Stop and 401/403 end at once.
 */
export function classifyProcessFailure(error: unknown): ProcessFailure {
  const reason = describeProcessFailure(error);
  const status = statusFrom(error);
  const retryAfterMs = retryAfterFrom(error);

  if (isProcessStopped(error)) {
    return { kind: "stopped", retryable: false, status: 499, reason: reason || "Stopped.", retryAfterMs: null };
  }

  if (HUMAN_BLOCKER_PATTERNS.some((pattern) => pattern.test(reason))) {
    return { kind: "human_blocker", retryable: false, status, reason, retryAfterMs: null };
  }

  // Billing/auth is checked BEFORE any retryable flag or status: the gateway
  // pool used to mark every exhausted-pool error retryable, so outer layers
  // retried a billing wall eight times per item.
  if (isAiBillingOrAuthFailure(error)) {
    return { kind: "fatal", retryable: false, status: status || 402, reason, retryAfterMs: null };
  }

  if (status === 401 || status === 403) {
    return { kind: "fatal", retryable: false, status, reason, retryAfterMs: null };
  }

  // An explicit non-retryable verdict from the layer that saw the failure is
  // final; pattern-matching the message must not resurrect it.
  if (
    error &&
    typeof error === "object" &&
    (error as { retryable?: unknown }).retryable === false
  ) {
    return { kind: "fatal", retryable: false, status, reason, retryAfterMs: null };
  }

  if (RETRYABLE_STATUSES.has(status)) {
    return { kind: "retryable", retryable: true, status, reason, retryAfterMs };
  }

  if (
    error &&
    typeof error === "object" &&
    (error as { retryable?: unknown }).retryable === true
  ) {
    return { kind: "retryable", retryable: true, status: status || 503, reason, retryAfterMs };
  }

  // A provider 400 is model/request-shape specific far more often than it is a
  // real defect: it is worth another attempt on a different provider.
  if (status === 400 && /json|schema|failover|argument|provider|model|empty|structured/i.test(reason)) {
    return { kind: "retryable", retryable: true, status, reason, retryAfterMs };
  }

  if (error instanceof ProcessTimeoutError || error instanceof TypeError) {
    return { kind: "retryable", retryable: true, status: status || 504, reason, retryAfterMs };
  }

  if (RETRYABLE_PATTERNS.some((pattern) => pattern.test(reason))) {
    return { kind: "retryable", retryable: true, status, reason, retryAfterMs };
  }

  if (FATAL_STATUSES.has(status)) {
    return { kind: "fatal", retryable: false, status, reason, retryAfterMs: null };
  }

  return { kind: "fatal", retryable: false, status, reason, retryAfterMs: null };
}

export function isRetryableProcessError(error: unknown): boolean {
  return classifyProcessFailure(error).retryable;
}

/**
 * Wait before the next attempt. A provider-requested cooldown is honoured
 * inside 2s–45s; otherwise the ladder climbs 1.5s → 25s with ±15% jitter so
 * parallel queues never retry in lockstep.
 */
export function computeRetryDelayMs(
  attempt: number,
  retryAfterMs?: number | null,
  random: () => number = Math.random,
): number {
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, Math.round(retryAfterMs)));
  }
  const index = Math.min(
    RETRY_DELAY_STEPS_MS.length - 1,
    Math.max(0, Math.floor(attempt) - 1),
  );
  const base = RETRY_DELAY_STEPS_MS[index];
  const jitter = (random() * 2 - 1) * 0.15 * base;
  return Math.max(500, Math.round(base + jitter));
}

/** `Attempt 3 of 8 · Switching AI provider in 5s…` — calm, never a wall of logs. */
export function describeRetryStatus(input: {
  attempt: number;
  maxAttempts?: number;
  delayMs?: number;
  reason?: string;
  switchingProvider?: boolean;
}): string {
  const maxAttempts = Math.max(1, input.maxAttempts ?? MAX_PROCESS_ATTEMPTS);
  const seconds = Math.max(1, Math.round((input.delayMs ?? 0) / 1_000));
  const action = input.switchingProvider === false ? "Trying again" : "Switching AI provider";
  if (input.reason && /timed? ?out/i.test(input.reason)) {
    return `Attempt ${input.attempt} of ${maxAttempts} · Retrying in ${seconds}s…`;
  }
  return `Attempt ${input.attempt} of ${maxAttempts} · ${action} in ${seconds}s…`;
}
