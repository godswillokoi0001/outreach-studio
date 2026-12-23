/**
 * Server-side approval service — the single path that moves an email to
 * `approved`. Email Review (selected / filtered view / campaign), Rewrite
 * Studio and operator tools all end up here or in the same eligibility rules
 * (`lib/approval.ts`), so Gatekeeper verdicts are respected everywhere.
 *
 * Race safety: each approval is a conditional update
 * (status still pending_approval AND gatekeeper_status still passed AND
 * subject/body unchanged). If another action changed the row in between,
 * the update matches zero rows and the email is reported as skipped with a
 * reason instead of being silently overwritten. Re-approving an already
 * approved email is a no-op skip, so retries never duplicate approvals.
 */
import { supabaseServer } from "./supabase-server";
import { prospectDisplayName } from "./review-queue";
import { getSupabaseSettingsServer } from "./supabase-server";
import { evaluateLeadSendEligibility } from "./guardrails";
import { runProtocol, receiptReasons, type ProtocolLead } from "./protocol/pipeline";
import { repairGreetingBlockersBeforeApproval } from "./gatekeeper/server";
import {
  dedupeIds,
  partitionApprovalCandidates,
  summarizeBulkApproval,
  type ApprovalCandidate,
  type ApprovalSkip,
  type BulkApprovalResult,
  type BulkApproveScope,
} from "./approval";

export class ApprovalError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const MESSAGE_COLUMNS =
  "id, lead_id, campaign_id, step, kind, subject, body, status, gatekeeper_status";
const LEAD_COLUMNS =
  "id, business, email, email_norm, status, score, score_reason, research, research_at, research_ok, contact_name, contact_name_verified, contact_name_evidence, role, website, email_verified, email_source, email_evidence_url, email_verified_at, do_not_contact";
const PAGE = 1000;
const MAX_IDS = 2000;

type Row = Record<string, unknown>;

async function loadMessages(ownerId: string, scope: BulkApproveScope, ids: string[], campaignId: string | null): Promise<Row[]> {
  if (!supabaseServer) throw new ApprovalError("The workspace database is not configured.", 503);
  if (scope === "campaign") {
    if (!campaignId) throw new ApprovalError("Choose a campaign to approve its eligible emails.", 400);
    const rows: Row[] = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabaseServer
        .from("messages")
        .select(MESSAGE_COLUMNS)
        .eq("owner_id", ownerId)
        .eq("campaign_id", campaignId)
        .eq("status", "pending_approval")
        .range(from, from + PAGE - 1);
      if (error) throw new ApprovalError(`Could not read campaign emails: ${error.message}`, 500);
      rows.push(...((data ?? []) as Row[]));
      if (!data || data.length < PAGE) break;
    }
    return rows;
  }
  const rows: Row[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const { data, error } = await supabaseServer
      .from("messages")
      .select(MESSAGE_COLUMNS)
      .eq("owner_id", ownerId)
      .in("id", chunk);
    if (error) throw new ApprovalError(`Could not read the selected emails: ${error.message}`, 500);
    rows.push(...((data ?? []) as Row[]));
  }
  return rows;
}

export async function approveMessagesServer(
  ownerId: string,
  input: { scope: BulkApproveScope; ids?: string[]; campaignId?: string | null },
): Promise<BulkApprovalResult> {
  if (!supabaseServer) throw new ApprovalError("The workspace database is not configured.", 503);
  const scope = input.scope;
  const campaignId = input.campaignId?.trim() ? input.campaignId.trim() : null;
  const requestedIds = scope === "campaign" ? [] : dedupeIds(input.ids ?? []);
  if (scope !== "campaign" && requestedIds.length === 0) {
    throw new ApprovalError(
      scope === "selected"
        ? "Select at least one email to approve."
        : "There are no emails in the current view to approve.",
      400,
    );
  }
  if (requestedIds.length > MAX_IDS) {
    throw new ApprovalError(`Approve at most ${MAX_IDS} emails at a time.`, 400);
  }

  let messageRows = await loadMessages(ownerId, scope, requestedIds, campaignId);

  // Deterministic greeting repair BEFORE eligibility: a greeting-only held /
  // unchecked email is repaired to "Hello team,", Gatekeeper-rechecked and
  // hash-pinned with no research/rewrite AI, then approved below like any
  // other pass. Emails with any other blocker are untouched and skipped
  // with their reason — approval still requires a recorded Gatekeeper pass.
  const greetingRepairIds = messageRows
    .filter(
      (r) =>
        r.status === "pending_approval" &&
        r.gatekeeper_status !== "passed" &&
        r.kind !== "followup" &&
        r.kind !== "reply",
    )
    .map((r) => String(r.id));
  if (greetingRepairIds.length > 0) {
    try {
      const repaired = await repairGreetingBlockersBeforeApproval({
        ownerId,
        messageIds: greetingRepairIds,
      });
      if (repaired.repaired.length > 0) {
        const fresh = await loadMessages(ownerId, "selected", repaired.repaired, null);
        const freshById = new Map(fresh.map((r) => [String(r.id), r] as const));
        messageRows = messageRows.map((r) => freshById.get(String(r.id)) ?? r);
      }
    } catch {
      // Repair is best-effort here: already-passed emails still approve, and
      // greeting-blocked ones are skipped below with their recorded reason
      // instead of failing the whole bulk approval.
    }
  }
  const foundIds = new Set(messageRows.map((r) => String(r.id)));
  const skipped: ApprovalSkip[] = requestedIds
    .filter((id) => !foundIds.has(id))
    .map((id) => ({ id, category: "not_found" as const, reason: "This email no longer exists (or belongs to another account)." }));

  const leadIds = dedupeIds(messageRows.map((r) => String(r.lead_id ?? "")));
  const leads = new Map<string, Row>();
  for (let i = 0; i < leadIds.length; i += 200) {
    const { data, error } = await supabaseServer
      .from("leads")
      .select(LEAD_COLUMNS)
      .eq("owner_id", ownerId)
      .in("id", leadIds.slice(i, i + 200));
    if (error) throw new ApprovalError(`Could not read prospects: ${error.message}`, 500);
    for (const row of (data ?? []) as Row[]) leads.set(String(row.id), row);
  }
  const { data: suppressionRows } = await supabaseServer
    .from("suppressions")
    .select("email")
    .eq("owner_id", ownerId);
  const suppressed = new Set(((suppressionRows ?? []) as Row[]).map((r) => String(r.email ?? "").toLowerCase()));
  const settings = await getSupabaseSettingsServer(ownerId);

  const candidates: ApprovalCandidate[] = messageRows.map((r) => {
    const lead = r.lead_id ? leads.get(String(r.lead_id)) : undefined;
    return {
    id: String(r.id),
    lead_id: r.lead_id ? String(r.lead_id) : null,
    prospectName: lead
      ? prospectDisplayName({
          business: lead.business ? String(lead.business) : null,
          contactName: lead.contact_name ? String(lead.contact_name) : null,
          email: lead.email ? String(lead.email) : null,
          website: lead.website ? String(lead.website) : null,
        })
      : null,
    prospectEmail: lead?.email ? String(lead.email) : null,
    campaign_id: r.campaign_id ? String(r.campaign_id) : null,
    kind: r.kind ? String(r.kind) : null,
    step: r.step === null || r.step === undefined ? null : Number(r.step),
    status: r.status ? String(r.status) : null,
    subject: r.subject ? String(r.subject) : null,
    body: r.body ? String(r.body) : null,
    gatekeeper_status: r.gatekeeper_status ? String(r.gatekeeper_status) : null,
    };
  });

  const { eligibleIds, skipped: eligibilitySkips } = partitionApprovalCandidates(
    candidates,
    (row) => {
      const lead = row.lead_id ? leads.get(row.lead_id) : undefined;
      if (!lead) return null;
      const guardrail = evaluateLeadSendEligibility({
        lead: lead as never,
        minScore: settings?.min_score,
        senderEmail: settings?.sender_email,
        suppressedEmails: suppressed,
      });
      let protocolReason: string | null = null;
      if (guardrail.eligible) {
        const protocol = runProtocol({
          message: { id: row.id, subject: row.subject ?? "", body: row.body ?? "", kind: "initial", status: row.status ?? "" },
          lead: lead as unknown as ProtocolLead,
          senderName: settings?.sender_name ?? "",
          senderCompany: settings?.sender_company ?? "",
          senderRole: settings?.sender_role ?? "",
          intent: "schedule",
          explicitIds: [row.id],
        });
        if (!protocol.passed) protocolReason = receiptReasons(protocol)[0] ?? "Failed the outreach protocol.";
        else if (protocol.subject !== (row.subject ?? "") || protocol.body !== (row.body ?? ""))
          protocolReason =
            "Copy needs protocol normalisation before approval, so the approved copy schedules unchanged.";
      }
      return {
        prospectName: prospectDisplayName({
          business: lead.business ? String(lead.business) : null,
          contactName: lead.contact_name ? String(lead.contact_name) : null,
          email: lead.email ? String(lead.email) : null,
          website: lead.website ? String(lead.website) : null,
        }),
        prospectEmail: lead.email ? String(lead.email) : null,
        research: (lead.research as never) ?? null,
        research_at: lead.research_at ? String(lead.research_at) : null,
        research_ok: Boolean(lead.research_ok),
        guardrailReason: guardrail.eligible ? null : guardrail.reason,
        protocolReason,
      };
    },
    { campaignId },
  );
  skipped.push(...eligibilitySkips);

  const byId = new Map(candidates.map((c) => [c.id, c] as const));
  const approvedIds: string[] = [];
  const nowIso = new Date().toISOString();
  for (const id of eligibleIds) {
    const row = byId.get(id);
    if (!row) continue;
    // Conditional update = compare-and-swap on status, verdict and exact copy.
    let query = supabaseServer
      .from("messages")
      .update({ status: "approved", approved_at: nowIso, error: null, updated_at: nowIso } as never)
      .eq("owner_id", ownerId)
      .eq("id", id)
      .eq("status", "pending_approval")
      .eq("gatekeeper_status", "passed");
    query = row.subject === null ? query.is("subject", null) : query.eq("subject", row.subject as never);
    query = row.body === null ? query.is("body", null) : query.eq("body", row.body as never);
    const { data, error } = await query.select("id, status, gatekeeper_status");
    if (error) {
      skipped.push({
        id,
        category: "failed",
        reason: `Approval failed and was not saved: ${error.message}`,
        prospectName: row.prospectName ?? null,
        prospectEmail: row.prospectEmail ?? null,
      });
      continue;
    }
    const updated = (data ?? []) as Row[];
    if (updated.length === 1 && updated[0].status === "approved") {
      approvedIds.push(id);
    } else {
      skipped.push({
        id,
        category: "failed",
        reason: "This email changed while approval was running (edited, held, sent or already approved), so it was left as-is. Refresh and try again.",
        prospectName: row.prospectName ?? null,
        prospectEmail: row.prospectEmail ?? null,
      });
    }
  }

  // Lead status follows only for emails the database confirms as approved.
  const approvedLeadIds = dedupeIds(approvedIds.map((id) => byId.get(id)?.lead_id ?? ""));
  for (const leadId of approvedLeadIds) {
    await supabaseServer
      .from("leads")
      .update({ status: "approved", updated_at: nowIso } as never)
      .eq("owner_id", ownerId)
      .eq("id", leadId);
  }

  const requested = scope === "campaign" ? candidates.map((c) => c.id) : requestedIds;
  const result = summarizeBulkApproval({ scope, requestedIds: requested, eligibleIds, approvedIds, skipped });

  // Audit is best-effort but never silent in the result counts above.
  await supabaseServer.from("audit_logs").insert({
    id: `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
    owner_id: ownerId,
    action: "messages_approved_bulk",
    entity: "campaign",
    entity_id: campaignId ?? scope,
    detail: JSON.stringify({ scope, ...result.counts }),
    created_at: nowIso,
  } as never).then(() => undefined, () => undefined);

  return result;
}
