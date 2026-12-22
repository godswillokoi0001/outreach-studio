/**
 * Pure helpers for the Email Review screen. Keeping them here (instead of inside
 * the page component) means the queue rules are testable without a browser.
 */

const INVALID_DISPLAY_NAME_RE =
  /^(?:n\/?a|na|none|null|unknown|info(?:rmation)?|church office|(?:the )?office|pastor\s*\/?\s*church office|admin|support|sales|contact|team|verified google listing|google listing|unnamed prospect|no contact name|not provided|not verified|gmail|googlemail|yahoo|ymail|outlook|hotmail|icloud|aol|protonmail|proton|live|msn|email|and speak|in ways|click here|learn more|read more)$/i;

const FREE_WEBMAIL_HOSTS = new Set([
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

/** True only when the text is a real human/business name worth showing. */
export function isUsableDisplayName(raw?: string | null): boolean {
  const value = (raw ?? "").trim().replace(/[.,;:]+$/, "");
  // Label-prefixed values ("Verified Google listing — Grace Church",
  // "N/A · info@…") are source labels, never names, in any position.
  if (/verified google listing/i.test(value)) return false;
  if (/^n\/?a\b/i.test(value)) return false;
  if (/^(pastor|reverend|rev\.?|church office|the church)$/i.test(value)) return false;
  if (value.length < 2) return false;
  if (INVALID_DISPLAY_NAME_RE.test(value)) return false;
  if (/^[a-z0-9]{4,}$/i.test(value) && /\d/.test(value)) return false; // ids such as jbw2xmu5gvr
  if (!/\s/.test(value) && /^[A-Za-z0-9_-]{10,}$/.test(value) && /[a-z]/.test(value) && /[A-Z0-9]/.test(value)) {
    return false;
  }
  return /[a-z]/i.test(value);
}

function titleCaseLocalPart(local: string): string {
  return local
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * Never render raw `N/A`, `Verified Google listing`, or random ids as the
 * prospect's name. Fall back to the business name, then the email local part,
 * then the domain.
 */
export function prospectDisplayName(input: {
  business?: string | null;
  contactName?: string | null;
  email?: string | null;
  website?: string | null;
}): string {
  if (isUsableDisplayName(input.business)) return (input.business ?? "").trim();
  if (isUsableDisplayName(input.contactName)) return (input.contactName ?? "").trim();

  const email = (input.email ?? "").trim();
  const local = email.includes("@") ? email.split("@")[0] : "";
  const emailHost = email.includes("@") ? (email.split("@")[1] ?? "").toLowerCase() : "";

  const host = (input.website ?? "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .split("/")[0];
  if (host && !FREE_WEBMAIL_HOSTS.has(host.toLowerCase()) && isUsableDisplayName(host)) return host;

  if (local && isUsableDisplayName(local)) return titleCaseLocalPart(local);
  if (email && !FREE_WEBMAIL_HOSTS.has(emailHost)) return email;
  if (email) return email;

  return "Unnamed prospect";
}

/** An email can only be approved for sending when a real address exists. */
export function hasSendableEmail(email?: string | null): boolean {
  const value = (email ?? "").trim();
  return /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(value);
}

export const MAX_REWRITE_BATCH = 20;
export const QUICK_REWRITE_BATCH = 10;

/** Held means held-and-actionable: a sent/scheduled email is never "held". */
export function isHeldReviewRow(row: {
  status: string;
  gatekeeper_status?: string | null;
}): boolean {
  if (row.status === "sent" || row.status === "sending" || row.status === "scheduled") {
    return false;
  }
  return row.gatekeeper_status === "held" || row.gatekeeper_status === "blocked";
}

export interface DrawerActionGate {
  /** Copy cannot be edited: sent/sending/scheduled, or Gatekeeper-blocked. */
  readOnly: boolean;
  canEdit: boolean;
  canApprove: boolean;
  canSave: boolean;
  canRewrite: boolean;
  /** Send an approved (or recovered cancelled) email now. */
  canSend: boolean;
  /** Send a scheduled email now instead of at its window. */
  canSendScheduledNow: boolean;
  canSchedule: boolean;
  canCancelSchedule: boolean;
  canMoveBack: boolean;
  canRecover: boolean;
  canReject: boolean;
  canDelete: boolean;
}

/** Research-incomplete rows can never be sent/scheduled, same as approve. */
export function researchBlocksSend(row: {
  research_ok?: boolean | null;
  lead_status?: string | null;
}): boolean {
  if (row.research_ok === false) return true;
  return (
    row.lead_status === "needs_research" ||
    row.lead_status === "needs_contact" ||
    row.lead_status === "not_qualified" ||
    row.lead_status === "disqualified"
  );
}

export const RESEARCH_BLOCKS_SEND_REASON =
  "Research is incomplete or identity does not match — re-research in Leads first";

/**
 * Which drawer actions a status allows. This is the single gate the drawer
 * renders from, so a sent email can never show Approve/Send/Rewrite, a
 * scheduled email's copy is read-only (cancel/reschedule/send-now remain),
 * and a Gatekeeper-blocked or research-incomplete email can be inspected
 * but never edited into an approval or sent.
 */
export function drawerActionGate(row: {
  status: string;
  gatekeeper_status?: string | null;
  research_ok?: boolean | null;
  lead_status?: string | null;
}): DrawerActionGate {
  const blocked = row.gatekeeper_status === "blocked" || researchBlocksSend(row);
  const finalized = row.status === "sent" || row.status === "sending";
  const scheduled = row.status === "scheduled";
  const readOnly = finalized || scheduled || row.gatekeeper_status === "blocked";
  const canEdit = !readOnly;
  return {
    readOnly,
    canEdit,
    canApprove: row.status === "pending_approval" && !blocked,
    canSave: canEdit,
    canRewrite: canEdit,
    canSend: !blocked && (row.status === "approved" || row.status === "cancelled"),
    canSendScheduledNow: scheduled && !blocked,
    canSchedule:
      !blocked &&
      (row.status === "approved" || row.status === "scheduled" || row.status === "cancelled"),
    canCancelSchedule: scheduled,
    canMoveBack: row.status === "approved",
    canRecover: row.status === "cancelled",
    canReject: !finalized && !scheduled,
    canDelete: !finalized && !scheduled,
  };
}

/**
 * The delete confirmation copy. When the delete also removes an
 * uncontactable lead, that must be disclosed before confirming — the old
 * copy promised the prospect stays in Leads even when it did not.
 */
export function deleteConfirmationMessage(input: {
  count: number;
  deleteUncontactableLead?: boolean;
}): string {
  const base =
    "The email record is permanently removed from your account, queues, and tracking history so it never reappears. Nothing is sent. This cannot be undone.";
  if (!input.deleteUncontactableLead) {
    return `${base} The prospect stays in Leads.`;
  }
  return input.count === 1
    ? `${base} The prospect may also be deleted from Leads if it has no usable contact (no email, bounced, or opted out) and no other active email.`
    : `${base} Prospects with no usable contact (no email, bounced, or opted out) and no other active email may also be deleted from Leads.`;
}

/**
 * A zero count is never a success. Returns the toast tone for an action
 * that reports how many rows it actually changed.
 */
export function countToastTone(changed: number): "success" | "info" {
  return changed > 0 ? "success" : "info";
}


export type ReviewTabBucket =
  | "pending_approval"
  | "approved"
  | "held"
  | "scheduled"
  | "sent"
  | "cancelled,failed,bounced"
  | "missing_email";

/**
 * Every Email Review row belongs to exactly one tab. Previously draft,
 * sending, send_unknown, blocked_auth, bounced (count only), skipped and
 * unverified-sent rows fell between tabs, so tab counts summed to less
 * than All and those emails were hidden. Held wins over the raw status
 * (an approved-but-held email is not schedulable), missing-email wins over
 * the approval queue, and anything unrecognised lands in Failed where it
 * is visible and actionable instead of disappearing.
 */
export function reviewTabForRow(row: {
  status: string;
  gatekeeper_status?: string | null;
  lead_email?: string | null;
  gmail_id?: string | null;
  sent_at?: string | null;
}): ReviewTabBucket {
  const status = String(row.status ?? "").trim().toLowerCase();
  if (status === "sent" && String(row.gmail_id ?? "").trim() && row.sent_at) return "sent";
  if (isHeldReviewRow(row)) return "held";
  if (!hasSendableEmail(row.lead_email) && status !== "sent") return "missing_email";
  switch (status) {
    case "draft":
    case "pending_approval":
      return "pending_approval";
    case "approved":
      return "approved";
    case "scheduled":
    case "sending":
    case "blocked_auth":
      return "scheduled";
    default:
      // sent-without-Gmail-proof, failed, bounced, cancelled, skipped,
      // send_unknown and any unknown legacy status.
      return "cancelled,failed,bounced";
  }
}

export function reviewTabCounts<T extends Parameters<typeof reviewTabForRow>[0]>(rows: T[]) {
  const counts = {
    pending: 0,
    approved: 0,
    held: 0,
    scheduled: 0,
    sent: 0,
    rejected: 0,
    missingEmail: 0,
    all: rows.length,
  };
  for (const row of rows) {
    switch (reviewTabForRow(row)) {
      case "pending_approval": counts.pending += 1; break;
      case "approved": counts.approved += 1; break;
      case "held": counts.held += 1; break;
      case "scheduled": counts.scheduled += 1; break;
      case "sent": counts.sent += 1; break;
      case "missing_email": counts.missingEmail += 1; break;
      default: counts.rejected += 1; break;
    }
  }
  return counts;
}
