/**
 * What counts as "sent".
 *
 * The app said 8 sent while Gmail held 2. The difference was rows that had been
 * moved to `sent` for a failed or bounced attempt, and rows whose Gmail call
 * never returned a message id. Only a row that Gmail accepted — a real,
 * non-empty `gmail_message_id` and a `sent_at` — is a send, and only those rows
 * consume the daily cap or appear on the Sent tab.
 *
 * Bounced rows are explicitly not sends: they are a delivery failure, and
 * counting them both inflates the Sent number and stops healthy emails by
 * eating the daily budget.
 */

export interface SendCountLike {
  status?: string | null;
  gmail_id?: string | null;
  sent_at?: string | null;
}

/** The single definition used by the scheduler cap and the Sent list. */
export function isVerifiedSent(message: SendCountLike | null | undefined): boolean {
  if (!message) return false;
  if (String(message.status ?? "") !== "sent") return false;
  if (!String(message.gmail_id ?? "").trim()) return false;
  return Boolean(message.sent_at);
}

/** How many verified sends happened at or after `startMs`. */
export function countVerifiedSentSince(
  messages: SendCountLike[],
  startMs: number,
): number {
  let total = 0;
  for (const message of messages) {
    if (!isVerifiedSent(message)) continue;
    const at = Date.parse(String(message.sent_at ?? ""));
    if (!Number.isFinite(at) || at < startMs) continue;
    total += 1;
  }
  return total;
}

export function hasVerifiedSend(message: SendCountLike | null | undefined): boolean {
  return isVerifiedSent(message);
}
