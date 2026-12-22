import { supabaseServer } from "./supabase-server";
import {
  assessEmailGate,
  isVerifyContactEligible,
  needsContactStatusApplies,
  VERIFY_CONTACT_INELIGIBLE_STATUSES,
} from "./email-gate";
import { verifyEmailSmtp } from "./email-verification/smtpVerify";
import { verifyOrRecoverRealEmail, type VerifyLeadLike } from "./email-verification/verifyAndRecover";
import { normalizeEmail } from "./columns";
import { assessResearchCompleteness } from "./research-completeness";

/**
 * Bulk Verify contacts (2026-12-21 blocker): after research, hundreds of
 * leads can sit in needs_contact with no way to re-run verification, so
 * Qualify/Write process 0. This engine processes a bounded chunk per call:
 * SMTP/MX check of the current address first, then a deep hunt for a
 * published address on the prospect's own site / exact-entity web results.
 * Honest states only — verified unlocks qualification; risky/unverifiable/
 * invalid stay needs_contact with the reason and check time recorded.
 * Nothing is deleted here and Gatekeeper is untouched.
 */

export type VerifyContactState = "verified" | "recovered" | "risky" | "unverifiable" | "invalid" | "skipped";

export interface VerifyContactResult {
  leadId: string;
  business: string;
  state: VerifyContactState;
  email: string | null;
  reason: string;
}

export interface VerifyContactsChunk {
  processed: number;
  verified: number;
  recovered: number;
  risky: number;
  unverifiable: number;
  invalid: number;
  skipped: number;
  remaining: number;
  results: VerifyContactResult[];
}

const LEAD_COLUMNS =
  "id, owner_id, business, website, location, email, email_norm, email_verified, email_source, email_verified_at, email_evidence_url, status, do_not_contact, contact_name, role, contact_name_verified, research, notes, extra, campaign_id";

/**
 * Save a lead patch, tolerating a database that has not run the
 * email_verification_* migration yet: drop those columns and retry (the
 * verdict still lands in research JSON, the legacy fallback Leads reads
 * in detail). Any other error throws — never report a saved verdict that
 * was not saved.
 */
async function updateLead(ownerId: string, leadId: string, patch: Record<string, unknown>) {
  const attempt = async (values: Record<string, unknown>) =>
    db().from("leads").update(values as never).eq("id", leadId).eq("owner_id", ownerId);
  let { error } = await attempt(patch);
  if (error && /email_verification_/.test(error.message)) {
    const slim = { ...patch };
    for (const key of Object.keys(slim)) {
      if (key.startsWith("email_verification_")) delete slim[key];
    }
    ({ error } = await attempt(slim));
  }
  return error;
}

function db() {
  if (!supabaseServer) throw new Error("Database is not configured on the server.");
  return supabaseServer;
}

async function persistVerified(ownerId: string, lead: Record<string, unknown>, email: string, source: string, evidenceUrl: string | null, reason = "Mailbox verified.") {
  const now = new Date().toISOString();
  const research = (lead.research && typeof lead.research === "object" ? { ...(lead.research as Record<string, unknown>) } : {}) as Record<string, unknown>;
  research.contact_verification_status = "Verified";
  research.contact_verification_state = "verified";
  research.contact_verification_reason = reason;
  research.contact_checked_at = now;
  research.contact_verified_at = now;
  if (Array.isArray(research.missing_data)) {
    research.missing_data = research.missing_data.filter(
      (item) => !/contact|email verification|verified email/i.test(String(item)),
    );
  }
  const patch: Record<string, unknown> = {
    email,
    email_norm: normalizeEmail(email) ?? email,
    email_verified: true,
    email_source: source,
    email_evidence_url: evidenceUrl,
    email_verified_at: now,
    email_verification_state: "verified",
    email_verification_reason: reason,
    email_verification_checked_at: now,
    email_verification_email: email.trim().toLowerCase(),
    research,
    updated_at: now,
  };
  // Verified must land in the next honest pipeline stage. Previously only
  // needs_contact moved, so verified needs_research/new/queued leads stayed
  // stranded even when their stored research was complete.
  const status = String(lead.status ?? "");
  if (["needs_contact", "needs_research", "new", "queued_research", "researched"].includes(status)) {
    const hasResearch = Boolean(lead.research && typeof lead.research === "object");
    const complete = hasResearch && assessResearchCompleteness({ research: research as never }).complete;
    patch.status = complete ? "researched" : hasResearch ? "needs_research" : "queued_research";
    patch.research_ok = complete;
  }
  const error = await updateLead(ownerId, String(lead.id), patch);
  if (error) throw new Error(`Could not save verification for ${String(lead.business ?? lead.id)}: ${error.message}`);
}

async function persistUnverified(ownerId: string, lead: Record<string, unknown>, state: string, reason: string) {
  const now = new Date().toISOString();
  const research = (lead.research && typeof lead.research === "object" ? { ...(lead.research as Record<string, unknown>) } : {}) as Record<string, unknown>;
  research.contact_verification_status = state === "invalid" ? "Invalid Contact" : "Needs Contact Verification";
  research.contact_verification_state = state;
  research.contact_verification_reason = reason;
  research.contact_checked_at = now;
  const checkedEmail = String(lead.email_norm ?? lead.email ?? "").trim().toLowerCase() || null;
  const patch: Record<string, unknown> = {
    email_verified: false,
    email_verified_at: now,
    email_verification_state: state,
    email_verification_reason: reason,
    email_verification_checked_at: now,
    email_verification_email: checkedEmail,
    research,
    research_ok: false,
    updated_at: now,
  };
  if (needsContactStatusApplies(lead as never)) patch.status = "needs_contact";
  const error = await updateLead(ownerId, String(lead.id), patch);
  if (error) throw new Error(`Could not save verification result for ${String(lead.business ?? lead.id)}: ${error.message}`);
}

async function verifyOne(ownerId: string, lead: Record<string, unknown>): Promise<VerifyContactResult> {
  const business = String(lead.business ?? "Prospect");
  const leadId = String(lead.id);
  const gate = assessEmailGate(lead as never);
  if (gate.verified) {
    return { leadId, business, state: "skipped", email: gate.email, reason: "Already verified." };
  }
  if (!needsContactStatusApplies(lead as never)) {
    return { leadId, business, state: "skipped", email: gate.email, reason: `Status ${String(lead.status ?? "unknown")} is not eligible for contact verification.` };
  }

  // 1) SMTP/MX check of the current address.
  let smtpState: string | null = null;
  let smtpReason = "";
  if (gate.email) {
    const smtp = await verifyEmailSmtp(gate.email, { timeoutMs: 4_000 }).catch(() => null);
    if (smtp) {
      smtpState = smtp.state;
      smtpReason = smtp.reason;
      if (smtp.state === "verified") {
        await persistVerified(ownerId, lead, gate.email, "smtp_verified", null, smtp.reason || "Mailbox verified by SMTP/MX check.");
        return { leadId, business, state: "verified", email: gate.email, reason: smtp.reason || "Mailbox verified by SMTP/MX check." };
      }
      if (smtp.state === "invalid") {
        // Still hunt: the published address may differ from the dead one.
        smtpReason = smtp.reason;
      }
    }
  }

  // 2) Deep hunt for a published address (own site + exact-entity web).
  const hunt = await verifyOrRecoverRealEmail({
    ownerId,
    lead: lead as unknown as VerifyLeadLike,
    currentEmail: gate.email,
    deepHunt: true,
    timeoutMs: 15_000,
  }).catch(() => null);
  if (hunt?.ok && hunt.email) {
    await persistVerified(ownerId, lead, hunt.email, hunt.source ?? "deep_hunt", hunt.evidenceUrl ?? null, hunt.recovered ? "Found and verified a published address for this prospect." : "Current address verified against published evidence / live MX.");
    return {
      leadId,
      business,
      state: hunt.recovered ? "recovered" : "verified",
      email: hunt.email,
      reason: hunt.recovered
        ? "Found and verified a published address for this prospect."
        : "Current address verified against published evidence / live MX.",
    };
  }

  const state: VerifyContactState =
    smtpState === "invalid" ? "invalid" : smtpState === "risky" ? "risky" : "unverifiable";
  const reason =
    state === "invalid"
      ? `Current address is invalid (${smtpReason || "no live mail server"}) and no published replacement was found.`
      : state === "risky"
        ? `Mailbox check was risky (${smtpReason || "catch-all"}) and no published address could be confirmed.`
        : "Could not confirm a mailbox (SMTP unreachable/blocked) and no published address was found on their site or exact-match web results.";
  await persistUnverified(ownerId, lead, state, reason);
  return { leadId, business, state, email: gate.email, reason };
}

export async function verifyContactsChunk(input: {
  ownerId: string;
  campaignId?: string | null;
  leadIds?: string[];
  limit?: number;
}): Promise<VerifyContactsChunk> {
  const limit = Math.max(1, Math.min(10, input.limit ?? 5));
  // Live bug: the old query took the first `limit` unverified rows overall
  // (null email_verified_at sorts first), then filtered in JS. Progressed /
  // stopped leads (sent, disqualified, …) filled that window, so a 304-lead
  // bulk run instantly processed 0 while single-lead verify worked. Exclude
  // ineligible statuses in SQL and keep scanning pages until the chunk is
  // full of genuinely eligible leads or the scope is exhausted.
  const leads: Record<string, unknown>[] = [];
  const pageSize = Math.max(limit, 50);
  for (let offset = 0; leads.length < limit; offset += pageSize) {
    let query = db()
      .from("leads")
      .select(LEAD_COLUMNS)
      .eq("owner_id", input.ownerId)
      .not("status", "in", `(${VERIFY_CONTACT_INELIGIBLE_STATUSES.join(",")})`)
      .or("email_verified.is.null,email_verified.eq.false,do_not_contact.eq.true,email.is.null")
      .order("email_verified_at", { ascending: true, nullsFirst: true })
      .order("id", { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (input.campaignId) query = query.eq("campaign_id", input.campaignId);
    if (input.leadIds && input.leadIds.length > 0) query = query.in("id", input.leadIds.slice(0, 50));
    const { data, error } = await query;
    if (error) throw new Error(`Could not load prospects to verify: ${error.message}`);
    const rows = (data ?? []) as unknown as Record<string, unknown>[];
    for (const lead of rows) {
      if (isVerifyContactEligible(lead as never)) leads.push(lead);
      if (leads.length >= limit) break;
    }
    if (rows.length < pageSize) break;
  }

  const results: VerifyContactResult[] = [];
  // Bounded concurrency: deep hunts are network-heavy; 3 at a time keeps
  // Vercel CPU/egress sane while a 5-lead chunk finishes well under 60s.
  let index = 0;
  async function worker() {
    while (index < leads.length) {
      const lead = leads[index++];
      try {
        results.push(await verifyOne(input.ownerId, lead));
      } catch (err) {
        results.push({
          leadId: String(lead.id),
          business: String(lead.business ?? "Prospect"),
          state: "unverifiable",
          email: null,
          reason: err instanceof Error ? err.message : "Verification failed for this prospect.",
        });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, leads.length) }, worker));

  // Remaining uses the same eligibility scope as selection (not just
  // status=needs_contact, which undercounted unverified researched /
  // qualified-status leads and disagreed with Research's 304).
  let remainingQuery = db()
    .from("leads")
    .select("id", { count: "exact", head: true })
    .eq("owner_id", input.ownerId)
    .not("status", "in", `(${VERIFY_CONTACT_INELIGIBLE_STATUSES.join(",")})`)
    .or("email_verified.is.null,email_verified.eq.false,do_not_contact.eq.true,email.is.null");
  if (input.campaignId) remainingQuery = remainingQuery.eq("campaign_id", input.campaignId);
  if (input.leadIds && input.leadIds.length > 0) remainingQuery = remainingQuery.in("id", input.leadIds.slice(0, 50));
  const { count } = await remainingQuery;

  const tally = (state: VerifyContactState) => results.filter((r) => r.state === state).length;
  return {
    processed: results.length,
    verified: tally("verified"),
    recovered: tally("recovered"),
    risky: tally("risky"),
    unverifiable: tally("unverifiable"),
    invalid: tally("invalid"),
    skipped: tally("skipped"),
    remaining: count ?? 0,
    results,
  };
}
