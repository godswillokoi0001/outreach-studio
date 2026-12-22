/**
 * The one approval-eligibility rule set, shared by Email Review, Rewrite
 * Studio, the operator/chat tools and the server approval endpoint.
 *
 * Only a Gatekeeper-`passed`, fully-researched, still-awaiting-approval
 * initial email may be approved. Everything else is skipped with a reason —
 * never silently dropped and never counted as approved.
 */
import { approvalGateRefusal } from "./gatekeeper/approval-gate";
import { assessResearchCompleteness, type ResearchLike } from "./research-completeness";

export type BulkApproveScope = "selected" | "view" | "campaign";

export interface ApprovalCandidate {
  id: string;
  lead_id?: string | null;
  /** Prospect identity for held/skip dialogs: real name + email, never a label. */
  prospectName?: string | null;
  prospectEmail?: string | null;
  campaign_id?: string | null;
  kind?: string | null;
  step?: number | null;
  status?: string | null;
  subject?: string | null;
  body?: string | null;
  gatekeeper_status?: string | null;
}

export interface ApprovalLeadContext {
  prospectName?: string | null;
  prospectEmail?: string | null;
  research?: ResearchLike | null;
  research_at?: string | null;
  research_ok?: boolean | null;
  /** Guardrail refusal (suppression, score, placeholder email…), if any. */
  guardrailReason?: string | null;
  /** Protocol refusal, if the caller ran the outreach protocol. */
  protocolReason?: string | null;
}

export interface ApprovalSkip {
  id: string;
  reason: string;
  /** What the user should do next — a refusal is never a dead end. */
  nextAction?: string;
  category: "held" | "blocked" | "unchecked" | "ineligible" | "already_approved" | "not_found" | "failed";
  /** Who this item is, so held dialogs never show only a generic label. */
  prospectName?: string | null;
  prospectEmail?: string | null;
}

/** Collapse a reason that repeats itself ("X. X.") into one statement. */
export function dedupeReasonText(reason: string): string {
  const parts = String(reason ?? "")
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const part of parts) {
    const key = part.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    kept.push(part);
  }
  return kept.join(" ") || String(reason ?? "").trim();
}

function withIdentity(
  skip: ApprovalSkip,
  row: ApprovalCandidate,
  lead?: ApprovalLeadContext | null,
): ApprovalSkip {
  return {
    ...skip,
    reason: dedupeReasonText(skip.reason),
    nextAction: skip.nextAction ?? approvalSkipNextAction(skip),
    prospectName: row.prospectName ?? lead?.prospectName ?? null,
    prospectEmail: row.prospectEmail ?? lead?.prospectEmail ?? null,
  };
}

export interface BulkApprovalResult {
  scope: BulkApproveScope;
  requested: number;
  eligible: number;
  approvedIds: string[];
  skipped: ApprovalSkip[];
  counts: {
    requested: number;
    eligible: number;
    approved: number;
    held: number;
    blocked: number;
    unchecked: number;
    failed: number;
    skipped: number;
  };
}

/** De-duplicate while preserving order; blank ids never reach the database. */
export function dedupeIds(ids: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = String(raw ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function gateCategory(status: string | null | undefined): ApprovalSkip["category"] {
  if (status === "held") return "held";
  if (status === "blocked") return "blocked";
  return "unchecked";
}

/**
 * Returns a skip (with reason) when this email may not be approved, or null
 * when it is eligible. `campaignId`, when given, scopes eligibility to that
 * campaign; omit it to approve across campaigns (selected/view scopes).
 */
export function approvalSkipFor(
  row: ApprovalCandidate,
  lead: ApprovalLeadContext | null | undefined,
  options: { campaignId?: string | null } = {},
): ApprovalSkip | null {
  const skip = approvalSkipReason(row, lead, options);
  return skip ? withIdentity(skip, row, lead) : null;
}

function approvalSkipReason(
  row: ApprovalCandidate,
  lead: ApprovalLeadContext | null | undefined,
  options: { campaignId?: string | null } = {},
): ApprovalSkip | null {
  const id = row.id;
  if (row.kind === "followup" || row.kind === "reply") {
    return { id, category: "ineligible", reason: "Follow-ups and replies are approved in their own queues, not Email Review." };
  }
  if (row.step !== undefined && row.step !== null && Number(row.step) > 1) {
    return { id, category: "ineligible", reason: "Only the initial email can be approved here." };
  }
  if (options.campaignId && row.campaign_id !== options.campaignId) {
    return { id, category: "ineligible", reason: "This email belongs to a different campaign." };
  }
  if (row.status === "approved" || row.status === "scheduled") {
    return { id, category: "already_approved", reason: "Already approved — nothing to do." };
  }
  if (row.status !== "pending_approval") {
    return {
      id,
      category: "ineligible",
      reason: `This email is ${String(row.status ?? "in an unknown state").replace(/_/g, " ")}, so it cannot be approved.`,
    };
  }
  const gate = approvalGateRefusal({
    gatekeeperStatus: row.gatekeeper_status ?? null,
    subject: row.subject,
    body: row.body,
    recipientEmail: (row as { to_email?: string | null }).to_email ?? lead?.prospectEmail ?? null,
  });
  if (gate) return { id, category: gateCategory(row.gatekeeper_status), reason: gate };
  if (!lead) {
    return { id, category: "ineligible", reason: "The prospect record for this email is missing, so research cannot be verified." };
  }
  const research = assessResearchCompleteness({
    research: lead.research,
    researchAt: lead.research_at,
    researchOk: lead.research_ok,
  });
  if (!research.complete) {
    return {
      id,
      category: "ineligible",
      reason: `Research is incomplete (missing: ${research.missing.join(", ")}), so this email cannot be approved yet.`,
    };
  }
  if (lead.guardrailReason) return { id, category: "ineligible", reason: lead.guardrailReason };
  if (lead.protocolReason) return { id, category: "ineligible", reason: lead.protocolReason };
  return null;
}


/** Plain next step for every approval refusal, shown with the reason. */
export function approvalSkipNextAction(skip: Pick<ApprovalSkip, "category" | "reason">): string {
  const reason = skip.reason.toLowerCase();
  if (/research is incomplete|identity|entity|different organisation|different organization|insufficient public/.test(reason)) {
    return "Next: re-research this prospect in Leads (fix the identity/website if it matched the wrong organisation), then check and approve again.";
  }
  if (skip.category === "held") return "Next: use Fix held, or edit the email and approve again — only a Gatekeeper pass goes through.";
  if (skip.category === "blocked") return "Next: fix the contact in Leads; blocked emails cannot be approved.";
  if (skip.category === "unchecked") return "Next: run Check & approve so Gatekeeper checks it first.";
  if (/protocol normalisation|normalization/.test(reason)) return "Next: open the email, apply the fix so the copy is normalised, then approve.";
  if (/changed while approval/.test(reason)) return "Next: refresh the list and approve again.";
  if (skip.category === "already_approved") return "Next: schedule it from the Approved tab.";
  return "Next: open the email to see the detail, fix the issue, then approve again.";
}

/**
 * Feedback for a single-email approve attempt. Always non-empty: a skip is
 * reported with its reason and next action, never silently swallowed.
 */
export function singleApproveFeedback(result: BulkApprovalResult): { ok: boolean; title: string; body: string } {
  if (result.counts.approved > 0) {
    return { ok: true, title: "Approved", body: "It passed Gatekeeper and is ready to schedule. Nothing was sent." };
  }
  const skip = result.skipped[0];
  const reason = skip?.reason ?? "This email could not be approved.";
  const next = skip?.nextAction ?? approvalSkipNextAction(skip ?? { category: "ineligible", reason });
  return { ok: false, title: "Not approved", body: `${reason} ${next}` };
}

/**
 * Client preview of "ready to approve": Gatekeeper pass alone is not enough —
 * research must also be complete (research_ok is derived from evidence
 * server-side), otherwise the row must not claim ready.
 */
export function isReadyToApprovePreview(input: {
  status?: string | null;
  gatekeeper_status?: string | null;
  research_ok?: boolean | null;
  lead_status?: string | null;
}): boolean {
  if (input.status !== "pending_approval" || input.gatekeeper_status !== "passed") return false;
  if (input.research_ok !== true) return false;
  if (input.lead_status === "needs_research" || input.lead_status === "needs_contact" || input.lead_status === "not_qualified" || input.lead_status === "disqualified") return false;
  return true;
}

/** Partition candidates into eligible ids and explained skips. */
export function partitionApprovalCandidates(
  rows: ApprovalCandidate[],
  leadFor: (row: ApprovalCandidate) => ApprovalLeadContext | null | undefined,
  options: { campaignId?: string | null } = {},
): { eligibleIds: string[]; skipped: ApprovalSkip[] } {
  const eligibleIds: string[] = [];
  const skipped: ApprovalSkip[] = [];
  for (const row of rows) {
    const skip = approvalSkipFor(row, leadFor(row), options);
    if (skip) skipped.push(skip);
    else eligibleIds.push(row.id);
  }
  return { eligibleIds, skipped };
}

export function summarizeBulkApproval(input: {
  scope: BulkApproveScope;
  requestedIds: string[];
  eligibleIds: string[];
  approvedIds: string[];
  skipped: ApprovalSkip[];
}): BulkApprovalResult {
  const approved = dedupeIds(input.approvedIds);
  const skipped = [...input.skipped];
  const count = (cat: ApprovalSkip["category"]) => skipped.filter((s) => s.category === cat).length;
  return {
    scope: input.scope,
    requested: input.requestedIds.length,
    eligible: input.eligibleIds.length,
    approvedIds: approved,
    skipped,
    counts: {
      requested: input.requestedIds.length,
      eligible: input.eligibleIds.length,
      approved: approved.length,
      held: count("held"),
      blocked: count("blocked"),
      unchecked: count("unchecked"),
      failed: count("failed") + count("not_found"),
      skipped: skipped.length,
    },
  };
}

/** Plain-English one-liner the UI can show verbatim (never overclaims). */
export function bulkApprovalSummaryText(result: BulkApprovalResult): string {
  const { counts } = result;
  const parts = [`${counts.approved} of ${counts.requested} approved`];
  if (counts.held) parts.push(`${counts.held} held by the Gatekeeper`);
  if (counts.blocked) parts.push(`${counts.blocked} blocked`);
  if (counts.unchecked) parts.push(`${counts.unchecked} not Gatekeeper-checked yet`);
  const other = counts.skipped - counts.held - counts.blocked - counts.unchecked;
  if (other > 0) parts.push(`${other} skipped for other reasons (see details)`);
  return `${parts.join("; ")}. Nothing was sent.`;
}

/**
 * Gatekeeper states that still need a check before approval is even
 * possible. `held`/`blocked` already have a verdict (fix them, don't just
 * re-check in bulk); `passed` needs no check. NULL/unknown/missing is
 * unchecked — never treated as passed.
 */
export function isGatekeeperUnchecked(status: string | null | undefined): boolean {
  return status !== "passed" && status !== "held" && status !== "blocked";
}

export interface CheckAndApproveCandidate extends ApprovalCandidate {
  /** False when the recipient address is missing/invalid. Defaults to true. */
  sendable?: boolean;
  /** Stored Gatekeeper reasons, so greeting-only held rows can be rechecked. */
  gatekeeper_reasons?: string[] | null;
}

export interface CheckAndApprovePartition {
  /** Awaiting-approval, sendable, not yet Gatekeeper-checked: check these. */
  checkIds: string[];
  /** Already Gatekeeper-passed: approve without re-checking. */
  passedIds: string[];
  /** Everything else, explained — never checked into approval, never approved. */
  skipped: ApprovalSkip[];
}

/**
 * Partition a bulk scope for the "Check & approve" flow. Only
 * awaiting-approval initial emails enter the flow; held rows whose stored
 * reasons are greeting-only are rechecked (the server repairs the greeting
 * deterministically, no AI, and only a pass is approved), while other
 * held/blocked rows keep their verdict and are skipped with a reason.
 */
export function partitionCheckAndApprove(
  rows: CheckAndApproveCandidate[],
): CheckAndApprovePartition {
  const checkIds: string[] = [];
  const passedIds: string[] = [];
  const skipped: ApprovalSkip[] = [];
  for (const row of rows) {
    const id = row.id;
    const skip = (category: ApprovalSkip["category"], reason: string) =>
      skipped.push(withIdentity({ id, category, reason }, row));
    if (row.kind === "followup" || row.kind === "reply" || (row.step != null && Number(row.step) > 1)) {
      skip("ineligible", "Follow-ups and replies are approved in their own queues, not Email Review.");
      continue;
    }
    if (row.status === "approved" || row.status === "scheduled") {
      skip("already_approved", "Already approved — nothing to do.");
      continue;
    }
    if (row.status !== "pending_approval") {
      skip(
        "ineligible",
        `This email is ${String(row.status ?? "in an unknown state").replace(/_/g, " ")}, so it cannot be checked or approved here.`,
      );
      continue;
    }
    if (row.sendable === false) {
      skip("ineligible", "No usable recipient email address, so this email cannot be approved.");
      continue;
    }
    if (row.gatekeeper_status === "passed") passedIds.push(id);
    else if (
      row.gatekeeper_status === "held" &&
      (row.gatekeeper_reasons ?? []).length > 0 &&
      (row.gatekeeper_reasons ?? []).every((reason) => /greeting/i.test(reason))
    ) {
      // Greeting-only held: deterministic repair + recheck, no AI. If any
      // other blocker surfaces the server holds it again with that reason.
      checkIds.push(id);
    } else if (row.gatekeeper_status === "held") {
      skip("held", "Held by the Gatekeeper — fix it in the Held tab, then approve.");
    } else if (row.gatekeeper_status === "blocked") {
      skip("blocked", "Blocked by the Gatekeeper — it cannot be approved.");
    } else if (isGatekeeperUnchecked(row.gatekeeper_status)) {
      checkIds.push(id);
    }
  }
  return { checkIds: dedupeIds(checkIds), passedIds: dedupeIds(passedIds), skipped };
}

export interface CheckAndApproveCounts {
  checked: number;
  approved: number;
  held: number;
  blocked: number;
  skipped: number;
}

/** Honest final counts for a check-then-approve run; never overclaims. */
export function checkAndApproveSummaryText(counts: CheckAndApproveCounts): string {
  const parts = [
    `${counts.checked} checked`,
    `${counts.approved} passed and approved`,
  ];
  if (counts.held) parts.push(`${counts.held} held by the Gatekeeper`);
  if (counts.blocked) parts.push(`${counts.blocked} blocked`);
  if (counts.skipped) parts.push(`${counts.skipped} skipped with a reason`);
  return `${parts.join("; ")}. Nothing was sent.`;
}
