/**
 * Shared send-safety classification for the scheduler lanes and the manual
 * Gmail route.
 *
 * The distinction that matters most: an *ambiguous* failure (timeout, dropped
 * connection, no message id in a 2xx body) may mean Gmail accepted the email
 * and only the response was lost. Blindly retrying those duplicates sends, so
 * they park as `send_unknown` for reconciliation instead. A definite HTTP
 * error response from Gmail means nothing was accepted and is safe to retry
 * (429/5xx) or park for reconnect (401/403 auth/scope).
 */

export type GmailFailureKind =
  | "auth" // 401/403 credentials or scope: park for reconnect, never fail rows
  | "retryable" // definite rejection that may succeed later (429, 5xx)
  | "ambiguous" // outcome unknown: Gmail may have accepted it
  | "permanent"; // definite rejection that retrying will not fix

export interface GmailFailureClassification {
  kind: GmailFailureKind;
  retryable: boolean;
  /** True when the row must not be retried automatically (duplicate risk). */
  needsReconciliation: boolean;
  /** True when the row should park until the user reconnects Gmail. */
  parkForReconnect: boolean;
}

const AUTH_DETAIL =
  /invalid_grant|invalid credentials|unauthenticated|insufficient authentication scopes|insufficient permission|access token.*(expired|revoked|invalid)|token has been expired or revoked/i;

export function classifyGmailHttpFailure(
  status: number,
  detail = "",
): GmailFailureClassification {
  if (status === 401 || (status === 403 && AUTH_DETAIL.test(detail))) {
    return { kind: "auth", retryable: false, needsReconciliation: false, parkForReconnect: true };
  }
  if (status === 403) {
    // A bare 403 from Gmail send is almost always scope/permission in this
    // app; parking for reconnect is safer than permanently failing rows.
    return { kind: "auth", retryable: false, needsReconciliation: false, parkForReconnect: true };
  }
  if (status === 429 || status >= 500) {
    return { kind: "retryable", retryable: true, needsReconciliation: false, parkForReconnect: false };
  }
  return { kind: "permanent", retryable: false, needsReconciliation: false, parkForReconnect: false };
}

/**
 * Classify a thrown fetch error. Any throw around the send call itself is
 * ambiguous: the request may have reached Gmail. Auth-looking messages that
 * our own code produced before dispatch (reconnect prompts) are auth.
 */
export function classifyGmailThrownError(error: unknown): GmailFailureClassification {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const name = error instanceof Error ? error.name : "";
  if (AUTH_DETAIL.test(message) || /reconnect gmail/i.test(message)) {
    return { kind: "auth", retryable: false, needsReconciliation: false, parkForReconnect: true };
  }
  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    /timed?\s*out|timeout|aborted|fetch failed|network|econnreset|econnrefused|socket|dns|getaddrinfo/i.test(
      message,
    )
  ) {
    return { kind: "ambiguous", retryable: false, needsReconciliation: true, parkForReconnect: false };
  }
  // Unknown throw during dispatch: treat as ambiguous rather than risk a
  // duplicate by retrying something Gmail may already have accepted.
  return { kind: "ambiguous", retryable: false, needsReconciliation: true, parkForReconnect: false };
}

export const SEND_UNKNOWN_REASON =
  "Send outcome unknown: Gmail did not confirm whether this email was accepted, so it was parked instead of retried to avoid a duplicate. Reconcile it against Gmail (search by its Message-ID) before resending.";

export const BLOCKED_AUTH_REASON =
  "Gmail connection needs reconnecting (expired, revoked, or missing send permission). This email is parked — not failed — and will send after Gmail is reconnected in Settings → Integrations.";

export interface WorkerSummaryLike {
  sent?: number;
  failed?: number;
  errors?: string[];
  blockedReason?: string | null;
}

/**
 * Honest cron health: `ok` only when nothing failed, errored, or is blocked.
 * `partial` when some work succeeded alongside failures.
 */
export function workerSummaryHealth(summary: WorkerSummaryLike): {
  ok: boolean;
  partial: boolean;
} {
  const failed = summary.failed ?? 0;
  const errors = summary.errors?.length ?? 0;
  const blocked = Boolean(summary.blockedReason);
  const ok = failed === 0 && errors === 0 && !blocked;
  const partial = !ok && (summary.sent ?? 0) > 0;
  return { ok, partial };
}

/**
 * Page through a Supabase-style query until a short page arrives. Throws if
 * the safety ceiling is hit: callers that make stop/duplicate/cap decisions
 * must refuse a silently truncated context rather than send on a subset.
 */
export async function fetchAllPages<T>(
  fetchPage: (from: number, to: number) => Promise<{ data: T[] | null; error: { message: string } | null }>,
  options: { pageSize?: number; maxRows?: number; label?: string } = {},
): Promise<T[]> {
  const pageSize = Math.max(1, options.pageSize ?? 1000);
  const maxRows = Math.max(pageSize, options.maxRows ?? 50_000);
  const rows: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await fetchPage(from, from + pageSize - 1);
    if (error) {
      throw new Error(`Failed to load ${options.label ?? "rows"}: ${error.message}`);
    }
    const page = data ?? [];
    rows.push(...page);
    if (page.length < pageSize) return rows;
    if (rows.length >= maxRows) {
      throw new Error(
        `Refusing to run on a truncated ${options.label ?? "row"} set: more than ${maxRows} rows. ` +
          "Sending decisions (suppression, replies, duplicates, daily cap) need the full set.",
      );
    }
  }
}
