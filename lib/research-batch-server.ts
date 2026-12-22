import { supabaseServer } from "./supabase-server";
import type { Lead } from "./types";
import {
  RESEARCH_BATCH_CHUNK_SIZE,
  RESEARCH_BATCH_STAGGER_MS,
  researchQueueEligibility,
} from "./research-batch";
import { runIndependentProspectResearch } from "./research";
import {
  verifyOrRecoverRealEmail,
  type VerifyLeadLike,
} from "./email-verification/verifyAndRecover";
import { getLeadBouncedEmails } from "./send-failure";
import { assessEmailGate, needsContactStatusApplies } from "./email-gate";
import { legacyResearchBatchStep } from "./research-jobs-server";
import { RESEARCH_LEAD_COLUMNS, mapResearchLeadRow } from "./research-jobs-server";

/**
 * Legacy single-chunk research endpoint helper.
 *
 * Normal path: delegates to the durable research job system, which claims
 * leads with a lease, persists every result and retries failures. If the
 * research-jobs migration has not been applied yet, it falls back to an
 * inline pass that uses the same verify-or-recover email engine and research
 * pipeline, so an older database still works.
 */
export interface ResearchBatchStepOutcome {
  processed: string[];
  failed: { id: string; error: string }[];
  verified: number;
  skipped: number;
  results: {
    leadId: string;
    business: string | null;
    researchStatus: string;
    hookCount?: number;
    issueCount?: number;
  }[];
  jobId?: string | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function inlineResearchStep(input: {
  ownerId: string;
  leadIds: string[];
}): Promise<ResearchBatchStepOutcome> {
  if (!supabaseServer) throw new Error("The workspace database is not configured.");
  const ids = Array.from(new Set(input.leadIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  if (ids.length === 0) {
    return { processed: [], failed: [], verified: 0, skipped: 0, results: [], jobId: null };
  }
  if (ids.length > RESEARCH_BATCH_CHUNK_SIZE) {
    throw new Error(`Send at most ${RESEARCH_BATCH_CHUNK_SIZE} leads per research batch step.`);
  }

  const { data, error } = await supabaseServer
    .from("leads")
    .select(RESEARCH_LEAD_COLUMNS)
    .eq("owner_id", input.ownerId)
    .in("id", ids);
  if (error) throw new Error(`Could not read the selected leads: ${error.message}`);

  const leads = new Map<string, Lead>();
  for (const row of (data ?? []) as unknown as Record<string, unknown>[]) {
    const lead = mapResearchLeadRow(row);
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
    const eligibility = researchQueueEligibility(lead);
    if (!eligibility.eligible) {
      failed.push({ id, error: eligibility.reason });
      continue;
    }
    try {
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
      Object.assign(lead, outcome.lead);
      const gate = assessEmailGate(lead);
      if (!gate.verified && needsContactStatusApplies(lead)) {
        const { data: saved, error } = await supabaseServer
          .from("leads")
          .update({
            status: "needs_contact",
            email_verified: false,
            research_ok: false,
            research: {
              ...research,
              contact_verification_status: "Needs Contact Verification",
              missing_data: Array.from(new Set([...(research.missing_data ?? []), gate.reason])),
            },
          } as never)
          .eq("id", lead.id)
          .eq("owner_id", input.ownerId)
          .select("id")
          .maybeSingle();
        if (error || !saved) {
          throw new Error(
            `Research saved for ${lead.business ?? lead.id} but needs-contact state could not be saved: ${error?.message ?? "lead row not found for this owner"}`,
          );
        }
        lead.status = "needs_contact";
      }
      processed.push(id);
      results.push({
        leadId: id,
        business: lead.business,
        researchStatus: research.research_status === "verified" ? "verified" : "limited_public_info",
        hookCount: research.appreciation_hooks?.length ?? 0,
        issueCount: research.verified_site_issues?.length ?? 0,
      });
    } catch (err) {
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
    jobId: null,
  };
}

export async function researchBatchStep(input: {
  ownerId: string;
  leadIds: string[];
  campaignId?: string | null;
  signal?: AbortSignal;
}): Promise<ResearchBatchStepOutcome> {
  try {
    return await legacyResearchBatchStep(input);
  } catch (err) {
    if (err instanceof Error && /migration 20270201000000/i.test(err.message)) {
      return inlineResearchStep({ ownerId: input.ownerId, leadIds: input.leadIds });
    }
    throw err;
  }
}
