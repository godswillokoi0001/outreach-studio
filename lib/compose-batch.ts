/**
 * Pure batch-compose rules shared by the browser runner and tests.
 *
 * The list read for leads intentionally omits the heavy `research` payload.
 * A missing research field is therefore NOT a reason to skip a prospect: the
 * compose route loads the full lead row and runs micro-research when needed.
 */

import type { Lead, Message } from "./types";

export interface ComposeQueueInput {
  leads: Lead[];
  messages: Pick<Message, "lead_id" | "kind" | "status">[];
  campaignId?: string | null;
  limit: number;
}

/** Ids of leads that already have a live (non-cancelled, non-failed) Touch 1 draft. */
export function leadsWithInitialDraft(
  messages: Pick<Message, "lead_id" | "kind" | "status">[],
): Set<string> {
  return new Set(
    messages
      .filter((m) => m.kind === "initial" && m.status !== "cancelled" && m.status !== "failed")
      .map((m) => m.lead_id),
  );
}

/**
 * The next Touch 1 drafts to write. One lead is never drafted twice while a
 * live draft exists, and retryable (failed/cancelled) or research-less leads
 * stay eligible so the run is resumable and repair-friendly.
 */
export function selectComposeQueue(input: ComposeQueueInput): Lead[] {
  const existing = leadsWithInitialDraft(input.messages);
  const scoped = input.campaignId
    ? input.leads.filter((lead) => lead.campaign_id === input.campaignId)
    : input.leads;
  const queue = scoped.filter(
    (lead) => lead.status === "qualified" && !existing.has(lead.id),
  );
  return queue.slice(0, Math.max(0, input.limit));
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Sender identity for outbound mail: the explicit Settings value wins, else
 * the connected Gmail account address. Drafting never needs either value.
 */
export function resolveSenderEmail(
  settingsSenderEmail?: string | null,
  connectedGmailEmail?: string | null,
): string {
  const configured = String(settingsSenderEmail ?? "").trim();
  if (configured) return configured;
  const connected = String(connectedGmailEmail ?? "").trim();
  if (connected && EMAIL_RE.test(connected)) return connected;
  return "";
}
