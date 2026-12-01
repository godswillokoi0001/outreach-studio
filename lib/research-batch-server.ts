import { supabaseServer } from "./supabase-server";
import type { Lead } from "./types";
import { RESEARCH_BATCH_CHUNK_SIZE, RESEARCH_BATCH_STAGGER_MS } from "./research-batch";
import { runIndependentProspectResearch } from "./research";
import {
  verifyOrRecoverRealEmail,
  type VerifyLeadLike,
} from "./email-verification/verifyAndRecover";
import { getLeadBouncedEmails } from "./send-failure";

/**
 * Server side of one micro-batch of prospect research.
 *
 * Each lead is researched by the same independent pipeline the rest of the app
 * uses (live site + key subpages + DOM/Lighthouse audit + a verified
 * decision-maker), then persisted immediately. A dead or unreadable site marks
 * only that lead and the chunk keeps going.
 */

export interface ResearchBatchStepOutcome {
  processed: string[];
  failed: { id: string; error: string }[];
  verified: number;
  skipped: number;
  results: {
    leadId: string;
    business: string | null;
    researchStatus: "verified" | "limited_public_info";
    hookCount: number;
    issueCount: number;
  }[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mapLead(row: Record<string, unknown>): Lead {
  return {
    id: String(row.id ?? ""),
    ownerId: row.owner_id ? String(row.owner_id) : undefined,
    campaign_id: row.campaign_id ? String(row.campaign_id) : null,
    business: row.business ? String(row.business) : null,
    contact_name: row.contact_name ? String(row.contact_name) : null,
    contact_name_verified:
      typeof row.contact_name_verified === "boolean" ? row.contact_name_verified : undefined,
    role: row.role ? String(row.role) : null,
    email: row.email ? String(row.email) : null,
    email_norm: row.email_norm ? String(row.email_norm) : null,
    email_source: row.email_source ? String(row.email_source) : null,
    email_evidence_url: row.email_evidence_url ? String(row.email_evidence_url) : null,
    email_verified_at: row.email_verified_at ? String(row.email_verified_at) : null,
    email_verified:
      typeof row.email_verified === "boolean" ? row.email_verified : undefined,
    website: row.website ? String(row.website) : null,
    phone: row.phone ? String(row.phone) : null,
    location: row.location ? String(row.location) : null,
    industry: row.industry ? String(row.industry) : null,
    notes: row.notes ? String(row.notes) : null,
    extra: row.extra ? String(row.extra) : null,
    source: row.source ? String(row.source) : null,
    source_ref: row.source_ref ? String(row.source_ref) : null,
    sheet_row: typeof row.sheet_row === "number" ? row.sheet_row : null,
    status: (row.status as Lead["status"]) ?? "new",
    score: typeof row.score === "number" ? row.score : null,
    priority: (row.priority as Lead["priority"]) ?? null,
    score_reason: (row.score_reason as Lead["score_reason"]) ?? null,
    research: (row.research as Lead["research"]) ?? null,
    research_at: row.research_at ? String(row.research_at) : null,
    research_ok: Boolean(row.research_ok),
    manual_research: row.manual_research ? String(row.manual_research) : null,
    last_contacted_at: row.last_contacted_at ? String(row.last_contacted_at) : null,
    created_at: String(row.created_at ?? ""),
    updated_at: String(row.updated_at ?? ""),
  };
}

export async function researchBatchStep(input: {
  ownerId: string;
  leadIds: string[];
}): Promise<ResearchBatchStepOutcome> {
  if (!supabaseServer) throw new Error("The workspace database is not configured.");
  const ids = Array.from(new Set(input.leadIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  if (ids.length === 0) {
    return { processed: [], failed: [], verified: 0, skipped: 0, results: [] };
  }
  if (ids.length > RESEARCH_BATCH_CHUNK_SIZE) {
    throw new Error(`Send at most ${RESEARCH_BATCH_CHUNK_SIZE} leads per research batch step.`);
  }

  const { data, error } = await supabaseServer
    .from("leads")
    .select("*")
    .eq("owner_id", input.ownerId)
    .in("id", ids);
  if (error) throw new Error(`Could not read the selected leads: ${error.message}`);

  const leads = new Map<string, Lead>();
  for (const row of (data ?? []) as Record<string, unknown>[]) {
    const lead = mapLead(row);
    if (lead.id) leads.set(lead.id, lead);
  }

  const processed: string[] = [];
  const failed: { id: string; error: string }[] = [];
  const results: ResearchBatchStepOutcome["results"] = [];

  for (let index = 0; index < ids.length; index += 1) {
    if (index > 0) await sleep(RESEARCH_BATCH_STAGGER_MS);
    const id = ids[index];
    const lead = leads.get(id);
    if (!lead) {
      failed.push({ id, error: "Lead not found in this workspace." });
      continue;
    }
    try {
      // Research checkpoint: verify the address, or recover the real one from
      // their own site before this lead is ever drafted or scheduled.
      const verification = await verifyOrRecoverRealEmail({
        ownerId: input.ownerId,
        lead: lead as unknown as VerifyLeadLike,
        currentEmail: lead.email,
        excludedEmails: getLeadBouncedEmails(lead),
        timeoutMs: 7_000,
      }).catch(() => null);
      if (verification?.ok && verification.email) {
        lead.email = verification.email;
        lead.email_norm = verification.email;
        lead.email_verified = true;
      }

      const outcome = await runIndependentProspectResearch(lead, {
        ownerId: input.ownerId,
        forceFresh: true,
        persist: true,
      });
      const research = outcome.research;
      processed.push(id);
      results.push({
        leadId: id,
        business: lead.business,
        researchStatus: research.research_status === "verified" ? "verified" : "limited_public_info",
        hookCount: research.appreciation_hooks?.length ?? 0,
        issueCount: research.verified_site_issues?.length ?? 0,
      });
    } catch (err) {
      // One unreachable site must never abort the batch.
      failed.push({
        id,
        error: err instanceof Error ? err.message : "Research failed for this lead.",
      });
    }
  }

  return {
    processed,
    failed,
    verified: results.filter((result) => result.researchStatus === "verified").length,
    skipped: failed.length,
    results,
  };
}
