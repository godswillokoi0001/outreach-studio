/**
 * Pure batch-compose rules shared by the browser runner and tests.
 *
 * The list read for leads intentionally omits the heavy `research` payload.
 * A missing research field is therefore NOT a reason to skip a prospect: the
 * compose route loads the full lead row and runs micro-research when needed.
 */

import {
  collapseSharedInboxCandidates,
  duplicateDraftSkips,
  type DuplicateDraftSkip,
} from "./draft-dedupe";
import type { Lead, Message } from "./types";
import { hasVerifiedEmail } from "./email-gate";

export interface ComposeQueueInput {
  leads: Lead[];
  messages: (Pick<Message, "lead_id" | "kind" | "status"> &
    Partial<Pick<Message, "campaign_id" | "step" | "to_email">>)[];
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
  // Email gate: only verified addresses are drafted (2026-12-21).
  const eligible = scoped.filter(
    (lead) => lead.status === "qualified" && hasVerifiedEmail(lead) && !existing.has(lead.id),
  );
  // One inbox, one draft: sibling lead rows for the same email (one per
  // role) collapse to the best record, and any inbox that already has a
  // live initial draft on ANY row is skipped entirely.
  const collapsed = collapseSharedInboxCandidates(eligible);
  const skippedIds = new Set(
    duplicateDraftSkips({
      candidates: collapsed,
      leads: input.leads,
      messages: input.messages,
    }).map((skip) => skip.lead.id),
  );
  const queue = collapsed.filter((lead) => !skippedIds.has(lead.id));
  return queue.slice(0, Math.max(0, input.limit));
}

/** Human-readable duplicate-draft skips for the batch report. */
export function composeDuplicateSkips(input: {
  leads: Lead[];
  messages: ComposeQueueInput["messages"];
  campaignId?: string | null;
}): DuplicateDraftSkip[] {
  const existing = leadsWithInitialDraft(input.messages);
  const scoped = input.campaignId
    ? input.leads.filter((lead) => lead.campaign_id === input.campaignId)
    : input.leads;
  const eligible = scoped.filter(
    (lead) => lead.status === "qualified" && hasVerifiedEmail(lead) && !existing.has(lead.id),
  );
  const collapsedIds = new Set(collapseSharedInboxCandidates(eligible).map((lead) => lead.id));
  const collapsedOut = eligible
    .filter((lead) => !collapsedIds.has(lead.id))
    .map((lead) => ({
      lead,
      email: (lead.email_norm || lead.email || "").trim().toLowerCase(),
      reason: `Skipped duplicate draft: ${(lead.email_norm || lead.email || "").trim().toLowerCase()} already has a prospect record queued for drafting in this campaign.`,
    }));
  return [
    ...collapsedOut,
    ...duplicateDraftSkips({
      candidates: collapseSharedInboxCandidates(eligible),
      leads: input.leads,
      messages: input.messages,
    }),
  ];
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
