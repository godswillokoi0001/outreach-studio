/**
 * Shared, presentation-only types for the Email Review workspace. Keeping them
 * here means the queue, the detail panel and the page agree on one shape, and
 * no business logic leaks into the components.
 */

export type ReviewTone = "ok" | "warn" | "bad" | "info" | "gold" | "muted";

export interface ReviewQueueItem {
  id: string;
  /** Business or contact name — never a placeholder id. */
  title: string;
  email: string | null;
  subject: string;
  campaign: string | null;
  statusLabel: string;
  statusTone: ReviewTone;
  timeLabel: string;
  /** One line a reviewer must see before opening the email. */
  warning?: string | null;
  score?: number | null;
  /** Pending drafts read as unread in the queue. */
  unread?: boolean;
  /** Failed and unfixable rows cannot be repaired in place. */
  blocking?: boolean;
}

export interface ReviewEvidence {
  status: "verified" | "limited_public_info" | null;
  checkedAt: string | null;
  hooks: string[];
  issues: { category?: string | null; issue: string; proof?: string | null }[];
  needsManualResearch?: boolean;
  manualReason?: string | null;
}

export interface ReviewFailure {
  reason: string;
  action: string;
  unfixable: boolean;
  category?: string | null;
}

export interface ReviewEmailDetail {
  id: string;
  title: string;
  email: string | null;
  contactName: string | null;
  business: string | null;
  campaign: string | null;
  kindLabel: string;
  status: string;
  statusLabel: string;
  statusTone: ReviewTone;
  score: number | null;
  angle: string | null;
  service: string | null;
  rationale: string | null;
  originalSubject: string;
  originalBody: string;
  timeLabel: string;
  scheduledLabel: string | null;
  held: boolean;
  gatekeeperReasons: string[];
  failure: ReviewFailure | null;
  evidence: ReviewEvidence | null;
}
