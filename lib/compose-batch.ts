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

/** Safe bulk-write sizing: one click writes a real batch, not 2. */
export const COMPOSE_BATCH_DEFAULT = 25;
export const COMPOSE_BATCH_LARGE = 50;
export const COMPOSE_BATCH_MAX = 200;
export const COMPOSE_CONCURRENCY = 2;

export function normalizeComposeLimit(limit: unknown): number {
  const n = Math.floor(Number(limit));
  if (!Number.isFinite(n) || n <= 0) return COMPOSE_BATCH_DEFAULT;
  return Math.min(COMPOSE_BATCH_MAX, n);
}

export interface ComposeBatchProgress {
  /** Prospects attempted so far in this run. */
  done: number;
  /** Prospects this run will attempt (queue capped by the requested limit). */
  total: number;
  processed: number;
  errors: number;
  remaining: number;
  label?: string;
}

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
/**
 * Statuses that may (re)enter Write. `email_generated`/`approved` are
 * progressed claims, not proof a draft exists: held/failed drafts were
 * deleted in bulk while the lead kept "Email drafted", stranding 150
 * qualified prospects with no message and Write returning 0. Draft
 * existence (below, per-lead AND shared-inbox) is the source of truth —
 * a progressed lead with no live initial draft is missing its email and
 * must be regenerable; one with a live draft is still skipped.
 */
export const COMPOSE_ELIGIBLE_STATUSES = new Set(["qualified", "email_generated", "approved"]);

export function isComposeEligibleStatus(status: string | null | undefined): boolean {
  return COMPOSE_ELIGIBLE_STATUSES.has(String(status ?? ""));
}

export function selectComposeQueue(input: ComposeQueueInput): Lead[] {
  const existing = leadsWithInitialDraft(input.messages);
  const scoped = input.campaignId
    ? input.leads.filter((lead) => lead.campaign_id === input.campaignId)
    : input.leads;
  // Email gate: only verified addresses are drafted (2026-12-21).
  const eligible = scoped.filter(
    (lead) => isComposeEligibleStatus(lead.status) && hasVerifiedEmail(lead) && !existing.has(lead.id),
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

export interface ComposeQueueDiagnostics {
  qualifiedStatus: number;
  verifiedQualified: number;
  alreadyDraftedOrDuplicateInbox: number;
  /** Progressed ("Email drafted"/approved) leads with no live draft — regenerable. */
  missingDrafts: number;
  queue: number;
  summary: string;
}

/**
 * Why Write may legitimately produce 0 drafts despite a large "Qualified"
 * bucket: that bucket includes progressed leads (email_generated / sent /
 * scheduled) who already have emails, plus shared-inbox duplicates. The
 * batch must say so instead of toasting "Emails written".
 */
export function composeQueueDiagnostics(input: ComposeQueueInput): ComposeQueueDiagnostics {
  const scoped = input.campaignId
    ? input.leads.filter((lead) => lead.campaign_id === input.campaignId)
    : input.leads;
  const qualified = scoped.filter((lead) => isComposeEligibleStatus(lead.status));
  const verifiedQualified = qualified.filter((lead) => hasVerifiedEmail(lead));
  const queue = selectComposeQueue({ ...input, limit: Number.MAX_SAFE_INTEGER });
  const alreadyDraftedOrDuplicateInbox = Math.max(0, verifiedQualified.length - queue.length);
  const queueIds = new Set(queue.map((lead) => lead.id));
  const missingDrafts = scoped.filter(
    (lead) => lead.status !== "qualified" && queueIds.has(lead.id),
  ).length;
  const summary =
    queue.length > 0
      ? `${queue.length} qualified prospect${queue.length === 1 ? "" : "s"} still need${queue.length === 1 ? "s" : ""} a first email${missingDrafts ? ` (${missingDrafts} marked "Email drafted" but the draft is missing and will be regenerated)` : ""}.`
      : verifiedQualified.length === 0
        ? qualified.length === 0
          ? "No prospects are in Qualified status without an email yet — the Qualified count includes prospects who already progressed to drafting/sending."
          : `${qualified.length} qualified prospect${qualified.length === 1 ? "" : "s"} ha${qualified.length === 1 ? "s" : "ve"} no verified email, so none can be written to yet. Verify contacts first.`
        : `All ${verifiedQualified.length} verified qualified prospect${verifiedQualified.length === 1 ? "" : "s"} already ha${verifiedQualified.length === 1 ? "s" : "ve"} a live first email (or share an inbox with one), so there is nothing new to write.`;
  return {
    qualifiedStatus: qualified.length,
    verifiedQualified: verifiedQualified.length,
    alreadyDraftedOrDuplicateInbox,
    missingDrafts,
    queue: queue.length,
    summary,
  };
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
    (lead) => isComposeEligibleStatus(lead.status) && hasVerifiedEmail(lead) && !existing.has(lead.id),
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
