/**
 * Dashboard engagement math — one dataset, honest denominators.
 *
 * Open events can repeat per send and can reference messages that are no
 * longer counted as verified sends (deleted/test/legacy rows). Counting
 * raw unique message_ids over verified sends produced impossible rates
 * (116.7% — "14 of 12 sends opened"). Unique opens are therefore
 * intersected with verified-sent message ids and capped at the send
 * count; total opens (including repeats) are reported separately.
 */

export interface OpenEventLike {
  message_id: string;
  opened_at: string;
}

export interface OpenSummary<T extends OpenEventLike = OpenEventLike> {
  /** Distinct verified sends opened at least once; never exceeds sentCount. */
  uniqueOpened: number;
  /** All open events for verified sends, repeats included. */
  totalOpens: number;
  /** Earliest open per verified send, chronological — chart/best-time basis. */
  firstOpens: T[];
  /** uniqueOpened / sentCount as a percentage, capped at 100. */
  openRate: number;
}

export function cappedRate(numerator: number, denominator: number): number {
  if (!denominator || denominator <= 0 || numerator <= 0) return 0;
  return Math.min(100, (numerator / denominator) * 100);
}

export function summarizeOpens<T extends OpenEventLike>(
  sentMessageIds: Iterable<string>,
  sentCount: number,
  opens: T[],
): OpenSummary<T> {
  const sentIds = new Set(sentMessageIds);
  const relevant = opens.filter((event) => event.message_id && sentIds.has(event.message_id));
  const firstByMessage = new Map<string, T>();
  for (const event of relevant) {
    const existing = firstByMessage.get(event.message_id);
    if (!existing || event.opened_at < existing.opened_at) {
      firstByMessage.set(event.message_id, event);
    }
  }
  const firstOpens = Array.from(firstByMessage.values()).sort((a, b) =>
    a.opened_at.localeCompare(b.opened_at),
  );
  const uniqueOpened = Math.min(firstOpens.length, Math.max(0, sentCount));
  return {
    uniqueOpened,
    totalOpens: relevant.length,
    firstOpens,
    openRate: cappedRate(uniqueOpened, sentCount),
  };
}

/** Denominator-explicit labels under the Open rate / Reply rate figures. */
export function engagementLabels(input: {
  sent: number;
  uniqueOpened: number;
  totalOpens: number;
  repliesTotal: number;
  repliesPositive: number;
}): { openDetail: string; replyDetail: string } {
  if (input.sent <= 0) {
    return { openDetail: "No sends yet", replyDetail: "No sends yet" };
  }
  const openDetail =
    `${input.uniqueOpened} of ${input.sent} sends opened` +
    (input.totalOpens > input.uniqueOpened ? ` · ${input.totalOpens} total opens` : "");
  const replyDetail =
    `${input.repliesTotal} ${input.repliesTotal === 1 ? "reply" : "replies"} of ${input.sent} sends` +
    ` · ${input.repliesPositive} positive`;
  return { openDetail, replyDetail };
}
