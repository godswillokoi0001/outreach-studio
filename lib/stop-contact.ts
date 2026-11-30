/**
 * Stop Contact is a destructive promise: "this prospect will never be emailed
 * again". It must be resolved from real rows and verified, never assumed from a
 * successful UI click. These helpers are pure so the resolution rules (lead id,
 * conversation/thread id, case-insensitive email, sibling leads on the same
 * address) and the "did anything actually change" guard can be unit tested.
 */

export interface StopContactLead {
  id: string;
  email?: string | null;
  email_norm?: string | null;
  status?: string | null;
}

export interface StopContactMessage {
  id: string;
  lead_id?: string | null;
  status: string;
}

export interface StopContactReply {
  id: string;
  lead_id?: string | null;
  thread_id?: string | null;
  from_email?: string | null;
}

/**
 * Unsent work that may still leave the building. `sending` and `sent` are
 * deliberately absent: the first is already in flight and the second is done.
 */
export const STOP_CONTACT_CANCELLABLE_STATUSES = [
  "draft",
  "pending_approval",
  "approved",
  "scheduled",
] as const;

export function normalizeStopContactEmail(value?: string | null): string {
  const normalized = (value ?? "").trim().toLowerCase();
  if (normalized.length < 3 || !normalized.includes("@")) return "";
  return normalized;
}

/**
 * Resolve every row that belongs to the prospect being stopped. A reply only
 * carries `from_email`, so the matching lead(s) are found by address; a lead id
 * found directly or through a reply also pulls in sibling leads that share the
 * same address, which is the case that used to keep sending.
 */
export function resolveStopContactTargets(input: {
  leadId?: string | null;
  threadId?: string | null;
  email?: string | null;
  leads: StopContactLead[];
  replies?: StopContactReply[];
}): { leadIds: string[]; emails: string[] } {
  const leadIds = new Set<string>();
  const emails = new Set<string>();

  const addEmail = (value?: string | null) => {
    const normalized = normalizeStopContactEmail(value);
    if (normalized) emails.add(normalized);
  };
  const addLeadId = (value?: string | null) => {
    const trimmed = (value ?? "").trim();
    if (trimmed) leadIds.add(trimmed);
  };

  addLeadId(input.leadId);
  addEmail(input.email);
  for (const reply of input.replies ?? []) {
    // A thread id scopes the reply rows to the conversation being stopped.
    if (input.threadId && reply.thread_id && reply.thread_id !== input.threadId) continue;
    addLeadId(reply.lead_id);
    addEmail(reply.from_email);
  }

  // Case-insensitive email matching, plus every sibling lead on that address.
  for (const lead of input.leads) {
    const leadEmail = normalizeStopContactEmail(lead.email_norm || lead.email);
    if (leadIds.has(lead.id) || (leadEmail && emails.has(leadEmail))) {
      addLeadId(lead.id);
      if (leadEmail) emails.add(leadEmail);
    }
  }

  return { leadIds: Array.from(leadIds), emails: Array.from(emails) };
}

/** Every unsent message for the stopped leads, in any pre-send status. */
export function findStopContactCancellations(
  messages: StopContactMessage[],
  leadIds: string[],
): string[] {
  const targets = new Set(leadIds);
  const cancellable = new Set<string>(STOP_CONTACT_CANCELLABLE_STATUSES);
  return messages
    .filter((message) => Boolean(message.lead_id) && targets.has(String(message.lead_id)))
    .filter((message) => cancellable.has(message.status))
    .map((message) => message.id);
}

export class StopContactError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 404, code = "STOP_CONTACT_NOT_APPLIED") {
    super(message);
    this.name = "StopContactError";
    this.status = status;
    this.code = code;
  }
}

export interface StopContactReceipt {
  leads: number;
  cancelled: number;
  suppressions: number;
}

/**
 * A 200 with an unchanged workspace is the bug this replaces. If no lead row,
 * no suppression and no message actually changed, the endpoint must fail loudly.
 */
export function assertStopContactApplied(receipt: StopContactReceipt): void {
  if (receipt.leads > 0 || receipt.cancelled > 0 || receipt.suppressions > 0) return;
  throw new StopContactError(
    "Nothing was stopped: no matching prospect record, suppression, or unsent email was updated.",
    404,
  );
}

export function summarizeStopContactResult(receipt: StopContactReceipt): string {
  const parts: string[] = [];
  if (receipt.leads > 0) {
    parts.push(`${receipt.leads} lead record${receipt.leads === 1 ? "" : "s"} marked stopped`);
  }
  if (receipt.cancelled > 0) {
    parts.push(
      `${receipt.cancelled} unsent email${receipt.cancelled === 1 ? "" : "s"} cancelled`,
    );
  }
  if (receipt.suppressions > 0) {
    parts.push(
      `${receipt.suppressions} address${receipt.suppressions === 1 ? "" : "es"} suppressed`,
    );
  }
  return parts.length > 0 ? `${parts.join(" · ")}. No further email will be sent.` : "";
}
