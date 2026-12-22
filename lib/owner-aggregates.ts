/**
 * Server-side owner aggregates: one count vocabulary for Dashboard, Leads,
 * Research, Review and Analytics.
 *
 * Those screens used to count whatever rows happened to be in the browser
 * (list reads are page-capped), while sidebar badges asked Postgres for an
 * exact HEAD count — so past ~500–1,000 rows the screens disagreed with each
 * other and with the badges. `/api/data?aggregates=1` answers every headline
 * number from exact HEAD counts (no rows cross the wire), and the status
 * lists below are the single definition of what gets counted.
 */

export const LEAD_STATUSES = [
  "new",
  "queued_research",
  "researched",
  "qualified",
  "disqualified",
  "needs_research",
  "needs_contact",
  "email_generated",
  "approved",
  "sent",
  "replied",
  "bounced",
  "followup_pending",
  "converted",
  "unsubscribed",
  "suppressed",
] as const;

export const MESSAGE_STATUSES = [
  "draft",
  "pending_approval",
  "approved",
  "scheduled",
  "sending",
  "sent",
  "send_unknown",
  "blocked_auth",
  "held",
  "failed",
  "bounced",
  "skipped",
  "cancelled",
] as const;

export const GATEKEEPER_STATUSES = ["passed", "held", "blocked", "pending", "not_checked"] as const;

export interface OwnerAggregates {
  leads: { total: number; byStatus: Record<string, number>; researched: number };
  messages: {
    total: number;
    byStatus: Record<string, number>;
    byKind: Record<string, number>;
    gatekeeper: Record<string, number>;
    /** status=sent with a Gmail id and sent_at — the one "sent" definition. */
    verifiedSent: number;
    verifiedSentToday: number;
    awaitingReview: number;
    scheduled: number;
  };
  campaigns: { total: number };
  replies: { total: number; unhandled: number };
  emailOpens: { total: number };
  suppressions: { total: number };
  scheduledFollowups: { total: number; scheduled: number; sent: number };
}

/** Flat count keys the route resolves, e.g. `leads.status.new`. */
export function aggregateCountKeys(): string[] {
  const keys = [
    "leads.total",
    "leads.researched",
    "messages.total",
    "messages.verifiedSent",
    "messages.verifiedSentToday",
    "campaigns.total",
    "replies.total",
    "replies.unhandled",
    "emailOpens.total",
    "suppressions.total",
    "scheduledFollowups.total",
    "scheduledFollowups.scheduled",
    "scheduledFollowups.sent",
  ];
  for (const status of LEAD_STATUSES) keys.push(`leads.status.${status}`);
  for (const status of MESSAGE_STATUSES) keys.push(`messages.status.${status}`);
  for (const kind of ["initial", "followup", "reply"]) keys.push(`messages.kind.${kind}`);
  for (const status of GATEKEEPER_STATUSES) keys.push(`messages.gatekeeper.${status}`);
  return keys;
}

export function buildOwnerAggregates(counts: Record<string, number>): OwnerAggregates {
  const get = (key: string) => Math.max(0, Math.floor(counts[key] ?? 0));
  const byStatus = (prefix: string, statuses: readonly string[]) =>
    Object.fromEntries(statuses.map((status) => [status, get(`${prefix}.${status}`)]));
  const messageByStatus = byStatus("messages.status", MESSAGE_STATUSES);
  return {
    leads: {
      total: get("leads.total"),
      byStatus: byStatus("leads.status", LEAD_STATUSES),
      researched: get("leads.researched"),
    },
    messages: {
      total: get("messages.total"),
      byStatus: messageByStatus,
      byKind: byStatus("messages.kind", ["initial", "followup", "reply"]),
      gatekeeper: byStatus("messages.gatekeeper", GATEKEEPER_STATUSES),
      verifiedSent: get("messages.verifiedSent"),
      verifiedSentToday: get("messages.verifiedSentToday"),
      // Review badge basis: pending_approval, exactly what the sidebar counts.
      awaitingReview: messageByStatus.pending_approval ?? 0,
      scheduled: messageByStatus.scheduled ?? 0,
    },
    campaigns: { total: get("campaigns.total") },
    replies: { total: get("replies.total"), unhandled: get("replies.unhandled") },
    emailOpens: { total: get("emailOpens.total") },
    suppressions: { total: get("suppressions.total") },
    scheduledFollowups: {
      total: get("scheduledFollowups.total"),
      scheduled: get("scheduledFollowups.scheduled"),
      sent: get("scheduledFollowups.sent"),
    },
  };
}
