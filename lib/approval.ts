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
  campaign_id?: string | null;
  kind?: string | null;
  step?: number | null;
  status?: string | null;
  subject?: string | null;
  body?: string | null;
  gatekeeper_status?: string | null;
}

export interface ApprovalLeadContext {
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
  category: "held" | "blocked" | "unchecked" | "ineligible" | "already_approved" | "not_found" | "failed";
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
