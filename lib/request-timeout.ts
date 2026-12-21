/**
 * Default client request deadlines.
 *
 * Every authed request used to be able to hang forever: a dead socket left
 * spinners running with no error and no way out but a reload. Ordinary API
 * calls now get 20s; AI routes get 55s, inside their 60s maxDuration so the client
 * deadline fires before Vercel kills the function (a kill is a timeout
 * invocation that still bills full CPU).
 * A caller that owns a longer budget (Gatekeeper chunks, agent turns,
 * promotion attempts) passes an explicit `timeoutMs` and always wins.
 */

export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
export const AI_REQUEST_TIMEOUT_MS = 55_000;

/** Routes that run a model or a research crawl server-side. */
export function isAiRequestPath(path: string): boolean {
  return path.startsWith("/api/ai/");
}

/**
 * Resolve the deadline for one request. An explicit positive value wins;
 * `null` is the deliberate opt-out for a caller managing its own deadline
 * purely through an AbortSignal.
 */
export function resolveRequestTimeoutMs(
  path: string,
  explicit?: number | null,
): number | null {
  if (explicit === null) return null;
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
    return explicit;
  }
  return isAiRequestPath(path) ? AI_REQUEST_TIMEOUT_MS : DEFAULT_REQUEST_TIMEOUT_MS;
}

export interface RequestDeadline {
  signal: AbortSignal | undefined;
  /** The timeout signal alone, so a timeout abort can be told from a caller abort. */
  deadline: AbortSignal | undefined;
  timeoutMs: number | null;
}

/** Combine the default/explicit deadline with a caller-owned signal. */
export function requestDeadline(
  path: string,
  explicit?: number | null,
  callerSignal?: AbortSignal,
): RequestDeadline {
  const timeoutMs = resolveRequestTimeoutMs(path, explicit);
  const deadline = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
  const signal =
    deadline && callerSignal
      ? AbortSignal.any([deadline, callerSignal])
      : deadline ?? callerSignal;
  return { signal, deadline, timeoutMs };
}

/** True when this failure is our deadline firing, not the caller cancelling. */
export function isRequestTimeout(
  deadline: AbortSignal | undefined,
  callerSignal?: AbortSignal,
): boolean {
  return Boolean(deadline?.aborted && !callerSignal?.aborted);
}

export function requestTimeoutError(
  path: string,
  timeoutMs: number | null,
): Error & { status: number; retryable: boolean } {
  const seconds = Math.max(1, Math.round((timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS) / 1000));
  return Object.assign(
    new Error(`Request to ${path} timed out after ${seconds}s. Check your connection and try again.`),
    { status: 408, retryable: true },
  );
}
