import { supabaseServer } from "./supabase-server";
import type { OperatorBatchStepOutcome } from "./operator-batch";
import { receiptReasons, runProtocol, type ProtocolLead } from "./protocol/pipeline";
import { approvalGateRefusal } from "./gatekeeper/approval-gate";
import { assessResearchCompleteness } from "./research-completeness";
import { repairGreetingBlockersBeforeApproval } from "./gatekeeper/server";

/**
 * Server-side mutations for the Operator's chunked bulk jobs.
 *
 * Every write is scoped to the authenticated owner AND verified by a read-back
 * before it is counted as processed. The operator never approves or sends on
 * the strength of an unverified update call.
 */

const TERMINAL_MESSAGE_STATUSES = new Set(["sent", "sending", "scheduled"]);
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function nowIso(): string {
  return new Date().toISOString();
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
  return chunks;
}

/**
 * Move explicitly named emails between Awaiting Approval and Approved.
 * This never sends: sending stays behind the Gmail send tool's confirmation.
 */
export async function setOperatorMessageStatuses(input: {
  ownerId: string;
  messageIds: string[];
  status: "pending_approval" | "approved";
}): Promise<OperatorBatchStepOutcome> {
  if (!supabaseServer) throw new Error("The workspace database is not configured.");
  const ids = Array.from(new Set(input.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  const processed: string[] = [];
  const failed: { id: string; error: string }[] = [];
  if (ids.length === 0) return { processed, failed };

  const { data, error } = await supabaseServer
    .from("messages")
    .select("id, status, lead_id, subject, body, kind, gatekeeper_status")
    .eq("owner_id", input.ownerId)
    .in("id", ids);
  if (error) throw new Error(`Could not read the selected emails: ${error.message}`);

  const rows = new Map<
    string,
    {
      id: string;
      status: string;
      lead_id: string | null;
      subject: string;
      body: string;
      kind: string;
      gatekeeper_status: string | null;
    }
  >();
  for (const row of (data ?? []) as Record<string, unknown>[]) {
    rows.set(String(row.id), {
      id: String(row.id),
      status: String(row.status ?? ""),
      lead_id: row.lead_id ? String(row.lead_id) : null,
      subject: String(row.subject ?? ""),
      body: String(row.body ?? ""),
      kind: String(row.kind ?? "initial"),
      gatekeeper_status: row.gatekeeper_status ? String(row.gatekeeper_status) : null,
    });
  }

  // Deterministic greeting repair before operator bulk approval, same as
  // Email Review: greeting-only held/unchecked emails are repaired,
  // Gatekeeper-passed and hash-pinned with no AI; other blockers untouched.
  if (input.status === "approved") {
    const greetingIds = Array.from(rows.values())
      .filter((row) => row.status === "pending_approval" && row.gatekeeper_status !== "passed")
      .map((row) => row.id);
    if (greetingIds.length > 0) {
      const repaired = await repairGreetingBlockersBeforeApproval({
        ownerId: input.ownerId,
        messageIds: greetingIds,
      }).catch(() => null);
      if (repaired?.repaired.length) {
        const { data: fresh } = await supabaseServer
          .from("messages")
          .select("id, status, lead_id, subject, body, kind, gatekeeper_status")
          .eq("owner_id", input.ownerId)
          .in("id", repaired.repaired);
        for (const row of (fresh ?? []) as Record<string, unknown>[]) {
          rows.set(String(row.id), {
            id: String(row.id),
            status: String(row.status ?? ""),
            lead_id: row.lead_id ? String(row.lead_id) : null,
            subject: String(row.subject ?? ""),
            body: String(row.body ?? ""),
            kind: String(row.kind ?? "initial"),
            gatekeeper_status: row.gatekeeper_status ? String(row.gatekeeper_status) : null,
          });
        }
      }
    }
  }

  // Approval requires a real contact address; suppressed contacts are blocked
  // again by the send path's guardrails, so this step cannot bypass them.
  const leadIds = Array.from(new Set(Array.from(rows.values()).map((row) => row.lead_id).filter((id): id is string => Boolean(id))));
  const leadEmailById = new Map<string, string>();
  const leadById = new Map<string, ProtocolLead>();
  for (const part of chunkArray(leadIds, 100)) {
    const { data: leadRows } = await supabaseServer
      .from("leads")
      .select(
        "id, owner_id, business, contact_name, contact_name_verified, contact_name_evidence, role, email, email_norm, website, status, score, research, research_at, research_ok, do_not_contact, email_verified, email_source, email_evidence_url, email_verified_at",
      )
      .eq("owner_id", input.ownerId)
      .in("id", part);
    for (const lead of (leadRows ?? []) as Record<string, unknown>[]) {
      leadEmailById.set(String(lead.id), String(lead.email ?? "").trim());
      leadById.set(String(lead.id), lead as unknown as ProtocolLead);
    }
  }

  for (const id of ids) {
    const row = rows.get(id);
    if (!row) {
      failed.push({ id, error: "Email not found in this workspace." });
      continue;
    }
    if (TERMINAL_MESSAGE_STATUSES.has(row.status)) {
      failed.push({ id, error: `Email is already ${row.status}; it was left untouched.` });
      continue;
    }
    if (input.status === "approved") {
      const email = row.lead_id ? leadEmailById.get(row.lead_id) ?? "" : "";
      if (!EMAIL_SHAPE.test(email)) {
        failed.push({ id, error: "Contact has no usable email address." });
        continue;
      }
      const gateRefusal = approvalGateRefusal({
        gatekeeperStatus: row.gatekeeper_status,
        subject: row.subject,
        body: row.body,
        recipientEmail: email,
      });
      if (gateRefusal) {
        failed.push({ id, error: gateRefusal });
        continue;
      }
      // Bulk approval runs the same five stages as the UI: an email that fails
      // the protocol is refused here with its exact reason.
      const protocol = runProtocol({
        message: {
          id,
          subject: row.subject,
          body: row.body,
          kind: row.kind === "followup" || row.kind === "reply" ? row.kind : "initial",
          status: row.status,
        },
        lead: (row.lead_id ? leadById.get(row.lead_id) ?? null : null) as ProtocolLead | null,
        senderName: "",
        intent: "approve",
        explicitIds: ids,
      });
      if (!protocol.passed) {
        failed.push({ id, error: receiptReasons(protocol)[0] ?? "Failed the outreach protocol." });
        continue;
      }
      const leadRow = row.lead_id ? leadById.get(row.lead_id) as unknown as Record<string, unknown> | undefined : undefined;
      const research = assessResearchCompleteness({
        research: (leadRow?.research ?? null) as never,
        researchAt: (leadRow?.research_at ?? null) as string | null,
        researchOk: (leadRow?.research_ok ?? null) as boolean | null,
      });
      if (!research.complete) {
        failed.push({ id, error: `Research is incomplete: missing ${research.missing.join(", ")}.` });
        continue;
      }
      if (row.status !== "pending_approval") {
        failed.push({ id, error: `Email is ${row.status}, not awaiting approval.` });
        continue;
      }
    }

    const patch =
      input.status === "approved"
        ? { status: "approved", approved_at: nowIso() }
        : { status: "pending_approval", approved_at: null };
    let updateQuery = supabaseServer
      .from("messages")
      .update({ ...patch, updated_at: nowIso() } as never)
      .eq("id", id)
      .eq("owner_id", input.ownerId);
    if (input.status === "approved") {
      updateQuery = updateQuery.eq("status", "pending_approval").eq("gatekeeper_status", "passed").eq("subject", row.subject).eq("body", row.body);
    }
    const { data: updated, error: updateError } = await updateQuery.select("id, status");
    const saved = Array.isArray(updated) ? (updated[0] as { id?: unknown; status?: unknown } | undefined) : undefined;
    if (updateError || !saved?.id) {
      failed.push({ id, error: updateError?.message || "The email changed before it could be updated, so it was left untouched." });
      continue;
    }
    if (String(saved.status) !== input.status) {
      failed.push({ id, error: `Email stayed ${String(saved.status)} instead of ${input.status}.` });
      continue;
    }
    processed.push(id);
  }

  return { processed, failed };
}

/** Add explicitly named leads to one exact campaign id, verified by read-back. */
export async function addOperatorLeadsToCampaign(input: {
  ownerId: string;
  leadIds: string[];
  campaignId: string;
}): Promise<OperatorBatchStepOutcome> {
  if (!supabaseServer) throw new Error("The workspace database is not configured.");
  const ids = Array.from(new Set(input.leadIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  const processed: string[] = [];
  const failed: { id: string; error: string }[] = [];
  if (ids.length === 0) return { processed, failed };

  const campaignId = input.campaignId.trim();
  const { data: campaign, error: campaignError } = await supabaseServer
    .from("campaigns")
    .select("id")
    .eq("owner_id", input.ownerId)
    .eq("id", campaignId)
    .maybeSingle();
  if (campaignError) throw new Error(`Could not read the campaign: ${campaignError.message}`);
  if (!campaign) {
    throw new Error("That campaign no longer exists. Reload Campaigns and try again.");
  }

  const { data: leadRows, error: leadError } = await supabaseServer
    .from("leads")
    .select("id, campaign_id")
    .eq("owner_id", input.ownerId)
    .in("id", ids);
  if (leadError) throw new Error(`Could not read the selected leads: ${leadError.message}`);
  const existing = new Map<string, string | null>();
  for (const lead of (leadRows ?? []) as Record<string, unknown>[]) {
    existing.set(String(lead.id), lead.campaign_id ? String(lead.campaign_id) : null);
  }

  for (const id of ids) {
    if (!existing.has(id)) {
      failed.push({ id, error: "Lead not found in this workspace." });
      continue;
    }
    if (existing.get(id) === campaignId) {
      // Already linked: still a success, never a duplicate write.
      processed.push(id);
      continue;
    }
    const { data: updated, error: updateError } = await supabaseServer
      .from("leads")
      .update({ campaign_id: campaignId, updated_at: nowIso() } as never)
      .eq("id", id)
      .eq("owner_id", input.ownerId)
      .select("id, campaign_id");
    const saved = Array.isArray(updated) ? (updated[0] as { id?: unknown; campaign_id?: unknown } | undefined) : undefined;
    if (updateError || !saved?.id) {
      failed.push({ id, error: updateError?.message || "The email changed before it could be updated, so it was left untouched." });
      continue;
    }
    if (String(saved.campaign_id ?? "") !== campaignId) {
      failed.push({ id, error: "Lead stayed in its old campaign." });
      continue;
    }
    processed.push(id);
  }

  return { processed, failed };
}
