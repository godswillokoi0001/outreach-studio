import type { SupabaseClient } from "@supabase/supabase-js";
import { randomId } from "./crypto";
import { supabaseServer } from "./supabase-server";
import type { Lead } from "./types";
import { runIndependentProspectResearch } from "./research";
import {
  verifyOrRecoverRealEmail,
  type VerifyLeadLike,
} from "./email-verification/verifyAndRecover";
import { getLeadBouncedEmails } from "./send-failure";
import { assessEmailGate, needsContactStatusApplies } from "./email-gate";
import { hasCompleteResearch, researchQueueEligibility } from "./research-batch";
import { buildResearchLeadPatch } from "./research-persist";
import { assessResearchCompleteness } from "./research-completeness";
import {
  RESEARCH_JOB_CHUNK_LIMIT,
  RESEARCH_JOB_LEASE_MS,
  RESEARCH_JOB_MAX_ITEMS,
  RESEARCH_STEP_HARD_DEADLINE_MS,
  RESEARCH_STEP_TIME_BUDGET_MS,
  canClaimResearchJob,
  classifyResearchError,
  computeResearchJobProgress,
  isAttemptRefundReason,
  normalizeResearchLeadIds,
  researchJobResumeAction,
  type ResearchJobFailure,
  type ResearchJobProgress,
  type ResearchJobRecord,
} from "./research-jobs";

/**
 * Server side of durable bulk research.
 *
 * Safe across concurrent serverless instances:
 *  - jobs + per-lead items are persisted in Postgres;
 *  - claiming uses `FOR UPDATE SKIP LOCKED` with a lease (RPC);
 *  - completion updates the item and recomputes job progress transactionally;
 *  - failures are classified (retry / skipped / failed) with exponential backoff;
 *  - cancellation/pause is checked between leads and inside the SQL claim.
 */

/** Explicit projection: never pull research/body blobs we do not need. */
export const RESEARCH_LEAD_COLUMNS = [
  "id",
  "owner_id",
  "campaign_id",
  "business",
  "contact_name",
  "contact_name_verified",
  "contact_name_evidence",
  "role",
  "email",
  "email_norm",
  "email_source",
  "email_evidence_url",
  "email_verified_at",
  "email_verified",
  "do_not_contact",
  "website",
  "phone",
  "location",
  "industry",
  "notes",
  "extra",
  "source",
  "source_ref",
  "sheet_row",
  "status",
  "score",
  "priority",
  "score_reason",
  "research",
  "research_at",
  "research_ok",
  "manual_research",
  "last_contacted_at",
  "created_at",
  "updated_at",
].join(", ");

export const RESEARCH_JOB_COLUMNS = [
  "id",
  "owner_id",
  "campaign_id",
  "status",
  "total_items",
  "completed_items",
  "verified_items",
  "skipped_items",
  "failed_items",
  "cancelled_items",
  "last_error",
  "heartbeat_at",
  "started_at",
  "finished_at",
  "cancelled_at",
  "created_at",
  "updated_at",
].join(", ");

function db(): SupabaseClient {
  if (!supabaseServer) throw new Error("The workspace database is not configured.");
  // The generated Database type predates the research job tables; these
  // queries are always owner-scoped and validated in this module.
  return supabaseServer as unknown as SupabaseClient;
}

function errorStatus(message: string, status: number): Error {
  const err = new Error(message) as Error & { status?: number };
  err.status = status;
  return err;
}

function isMissingResearchJobsTable(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (error.code === "42P01" || error.code === "PGRST205") return true;
  return /research_jobs|research_job_items|schema cache|does not exist/i.test(error.message ?? "");
}

const MIGRATION_HINT =
  "Durable research jobs need database migration 20270201000000_research_batch_jobs.sql to be applied.";

export function mapResearchLeadRow(row: Record<string, unknown>): Lead {
  return {
    id: String(row.id ?? ""),
    ownerId: row.owner_id ? String(row.owner_id) : undefined,
    campaign_id: row.campaign_id ? String(row.campaign_id) : null,
    business: row.business ? String(row.business) : null,
    contact_name: row.contact_name ? String(row.contact_name) : null,
    contact_name_verified:
      typeof row.contact_name_verified === "boolean" ? row.contact_name_verified : undefined,
    contact_name_evidence: (row.contact_name_evidence as Lead["contact_name_evidence"]) ?? null,
    role: row.role ? String(row.role) : null,
    email: row.email ? String(row.email) : null,
    email_norm: row.email_norm ? String(row.email_norm) : null,
    email_source: row.email_source ? String(row.email_source) : null,
    email_evidence_url: row.email_evidence_url ? String(row.email_evidence_url) : null,
    email_verified_at: row.email_verified_at ? String(row.email_verified_at) : null,
    email_verified: typeof row.email_verified === "boolean" ? row.email_verified : undefined,
    do_not_contact: typeof row.do_not_contact === "boolean" ? row.do_not_contact : null,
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

/** Race work against the remaining step time so the request never hits the platform kill at 60s. */
function withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), Math.max(1, ms));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

const STEP_DEADLINE_MESSAGE = "The step deadline was reached; this lead stays queued.";

export interface LeadResearchOutcome {
  researchStatus: "verified" | "limited_public_info";
  hookCount: number;
  issueCount: number;
  /** Email gate: true when no verified address — lead is needs_contact. */
  needsContact?: boolean;
  needsContactReason?: string;
  /** Pipeline status written with the research patch. */
  leadStatus?: Lead["status"];
  researchOk?: boolean;
  persisted?: boolean;
}

/** Verify/recover the address, then run the same independent research pipeline. */
export async function researchLeadNow(ownerId: string, lead: Lead): Promise<LeadResearchOutcome> {
  const verification = await verifyOrRecoverRealEmail({
    ownerId,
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
    ownerId,
    forceFresh: true,
    persist: true,
  });
  const research = outcome.research;
  // The research patch already transitioned status (researched /
  // needs_research / needs_contact) and confirmed the row saved; a save
  // failure throws above and the job retries instead of counting verified.
  Object.assign(lead, outcome.lead);
  // Email gate (2026-12-21): verification during research, before
  // qualification/drafting. No verified address => needs_contact with the
  // specific reason recorded; progressed leads are not demoted.
  const gate = assessEmailGate(lead);
  if (!gate.verified && needsContactStatusApplies(lead)) {
    if (!supabaseServer) {
      throw new Error(`Research saved for ${lead.business ?? lead.id} but needs-contact state could not be saved: database not configured.`);
    }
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
      .eq("owner_id", ownerId)
      .select("id")
      .maybeSingle();
    if (error || !saved) {
      throw new Error(
        `Research saved for ${lead.business ?? lead.id} but needs-contact state could not be saved: ${error?.message ?? "lead row not found for this owner"}`,
      );
    }
    lead.status = "needs_contact";
    lead.email_verified = false;
    lead.research_ok = false;
  }
  return {
    researchStatus: research.research_status === "verified" ? "verified" : "limited_public_info",
    hookCount: research.appreciation_hooks?.length ?? 0,
    issueCount: research.verified_site_issues?.length ?? 0,
    needsContact: !gate.verified,
    needsContactReason: gate.verified ? undefined : gate.reason,
    leadStatus: lead.status,
    researchOk: outcome.researchOk && gate.verified,
    persisted: outcome.persisted,
  };
}

function mapJobRow(row: Record<string, unknown>): ResearchJobRecord {
  return {
    id: String(row.id ?? ""),
    owner_id: String(row.owner_id ?? ""),
    campaign_id: row.campaign_id ? String(row.campaign_id) : null,
    status: (row.status as ResearchJobRecord["status"]) ?? "queued",
    total_items: Number(row.total_items ?? 0),
    completed_items: Number(row.completed_items ?? 0),
    verified_items: Number(row.verified_items ?? 0),
    skipped_items: Number(row.skipped_items ?? 0),
    failed_items: Number(row.failed_items ?? 0),
    cancelled_items: Number(row.cancelled_items ?? 0),
    last_error: row.last_error ? String(row.last_error) : null,
    heartbeat_at: row.heartbeat_at ? String(row.heartbeat_at) : null,
    started_at: row.started_at ? String(row.started_at) : null,
    finished_at: row.finished_at ? String(row.finished_at) : null,
    cancelled_at: row.cancelled_at ? String(row.cancelled_at) : null,
    created_at: String(row.created_at ?? ""),
    updated_at: String(row.updated_at ?? ""),
  };
}

async function nextQueuedAttemptAt(ownerId: string, jobId: string): Promise<string | null> {
  const { data } = await db()
    .from("research_job_items")
    .select("next_attempt_at")
    .eq("owner_id", ownerId)
    .eq("job_id", jobId)
    .eq("status", "queued")
    .order("next_attempt_at", { ascending: true })
    .limit(1);
  const row = (data ?? [])[0] as { next_attempt_at?: string | null } | undefined;
  return row?.next_attempt_at ? String(row.next_attempt_at) : null;
}

async function loadJobRecord(ownerId: string, jobId: string): Promise<ResearchJobRecord | null> {
  const { data, error } = await db()
    .from("research_jobs")
    .select(RESEARCH_JOB_COLUMNS)
    .eq("owner_id", ownerId)
    .eq("id", jobId)
    .maybeSingle();
  if (error) {
    if (isMissingResearchJobsTable(error)) throw errorStatus(MIGRATION_HINT, 503);
    throw new Error(`Could not read the research job: ${error.message}`);
  }
  return data ? mapJobRow(data as unknown as Record<string, unknown>) : null;
}

async function findActiveJob(ownerId: string, campaignId: string | null): Promise<ResearchJobRecord | null> {
  let query = db()
    .from("research_jobs")
    .select(RESEARCH_JOB_COLUMNS)
    .eq("owner_id", ownerId)
    .in("status", ["queued", "running", "paused"]);
  query = campaignId ? query.eq("campaign_id", campaignId) : query.is("campaign_id", null);
  const { data, error } = await query.order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (error) {
    if (isMissingResearchJobsTable(error)) throw errorStatus(MIGRATION_HINT, 503);
    throw new Error(`Could not read the active research job: ${error.message}`);
  }
  return data ? mapJobRow(data as unknown as Record<string, unknown>) : null;
}

async function refreshJobRow(jobId: string): Promise<void> {
  const { error } = await db().rpc("refresh_research_job", { p_job_id: jobId });
  if (error) {
    if (isMissingResearchJobsTable(error)) throw errorStatus(MIGRATION_HINT, 503);
    throw new Error(`Could not refresh the research job progress: ${error.message}`);
  }
}

/** Record the most recent failure on the job row itself (last_error). */
async function recordJobLastError(jobId: string, message: string): Promise<void> {
  const { error } = await db()
    .from("research_jobs")
    .update({ last_error: message.slice(0, 500), updated_at: new Date().toISOString() })
    .eq("id", jobId);
  if (error) {
    console.error(`[research-jobs] could not write last_error for job ${jobId}:`, error.message);
  }
}

async function addItemsToJob(ownerId: string, jobId: string, leadIds: string[]): Promise<void> {
  if (leadIds.length === 0) return;
  const rows = leadIds.map((leadId) => ({
    job_id: jobId,
    owner_id: ownerId,
    lead_id: leadId,
    status: "queued",
    next_attempt_at: new Date().toISOString(),
  }));
  const { error } = await db()
    .from("research_job_items")
    .upsert(rows, { onConflict: "job_id,lead_id", ignoreDuplicates: true });
  if (error) {
    if (isMissingResearchJobsTable(error)) throw errorStatus(MIGRATION_HINT, 503);
    throw new Error(`Could not add leads to the research job: ${error.message}`);
  }
  await refreshJobRow(jobId);
}

/**
 * Put failed/cancelled items of a terminal job back in the queue with a
 * fresh attempt budget. When leadIds are given, only those leads are
 * requeued; otherwise every failed/cancelled item is. Skipped items
 * (lead not found / blocked contact) are not requeued: retrying them
 * unchanged would only loop.
 */
async function fetchRetryLeadIds(
  ownerId: string,
  jobId: string,
  leadIds: string[],
): Promise<string[]> {
  let query = db()
    .from("research_job_items")
    .select("lead_id")
    .eq("owner_id", ownerId)
    .eq("job_id", jobId)
    .in("status", ["failed", "cancelled"]);
  if (leadIds.length > 0) query = query.in("lead_id", leadIds);
  const { data, error } = await query;
  if (error) {
    if (isMissingResearchJobsTable(error)) throw errorStatus(MIGRATION_HINT, 503);
    throw new Error(`Could not read the failed research leads: ${error.message}`);
  }
  return ((data ?? []) as unknown as Record<string, unknown>[])
    .map((row) => String(row.lead_id ?? ""))
    .filter(Boolean);
}

async function requeueTerminalItems(
  ownerId: string,
  jobId: string,
  leadIds: string[],
): Promise<string[]> {
  const retryLeadIds = await fetchRetryLeadIds(ownerId, jobId, leadIds);
  if (retryLeadIds.length === 0) return [];

  const { error: updateError } = await db()
    .from("research_job_items")
    .update({
      status: "queued",
      attempts: 0,
      outcome: null,
      error: null,
      result: null,
      claimed_by: null,
      claimed_until: null,
      started_at: null,
      finished_at: null,
      next_attempt_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("owner_id", ownerId)
    .eq("job_id", jobId)
    .in("lead_id", retryLeadIds)
    .in("status", ["failed", "cancelled"]);
  if (updateError) {
    throw new Error(`Could not requeue the failed research leads: ${updateError.message}`);
  }
  return retryLeadIds;
}

async function countPendingItems(ownerId: string, jobId: string): Promise<number> {
  const { count, error } = await db()
    .from("research_job_items")
    .select("id", { count: "exact", head: true })
    .eq("owner_id", ownerId)
    .eq("job_id", jobId)
    .in("status", ["queued", "processing"]);
  if (error) throw new Error(`Could not count pending research leads: ${error.message}`);
  return count ?? 0;
}

export interface StartResearchJobInput {
  ownerId: string;
  campaignId?: string | null;
  leadIds?: unknown;
  /** Resume an existing job instead of creating a new one. */
  jobId?: string | null;
}

export async function createOrResumeResearchJob(
  input: StartResearchJobInput,
): Promise<{ job: ResearchJobProgress; created: boolean }> {
  const client = db();
  const leadIds = normalizeResearchLeadIds(input.leadIds, RESEARCH_JOB_MAX_ITEMS);
  const campaignId = input.campaignId?.trim() || null;

  // Best-effort recovery of dead workers before looking for an active job.
  try {
    await client.rpc("recover_abandoned_research_jobs", {});
  } catch {
    /* migration may not be applied yet; handled by the queries below */
  }

  if (input.jobId) {
    const existing = await loadJobRecord(input.ownerId, input.jobId);
    if (!existing) throw errorStatus("That research job was not found in this workspace.", 404);
    const action = researchJobResumeAction(existing, leadIds);
    if (action === "nothing_to_do") {
      return { job: computeResearchJobProgress(existing), created: false };
    }
    if (action === "requeue_terminal") {
      // Resuming a finished/failed/cancelled job actually requeues its
      // failed/cancelled items and adds any requested leads. It is never
      // a no-op that silently drops them.
      // If another active job already owns this campaign, the retry leads
      // join that job; requeueing them here would strand them in a
      // terminal job that can never claim work.
      const active = await findActiveJob(input.ownerId, existing.campaign_id);
      if (active && active.id !== existing.id) {
        const retryLeadIds = await fetchRetryLeadIds(input.ownerId, existing.id, leadIds);
        await addItemsToJob(
          input.ownerId,
          active.id,
          normalizeResearchLeadIds([...retryLeadIds, ...leadIds]),
        );
        const fresh = (await loadJobRecord(input.ownerId, active.id)) ?? active;
        return { job: computeResearchJobProgress(fresh), created: false };
      }
      const requeued = await requeueTerminalItems(input.ownerId, existing.id, leadIds);
      void requeued;
      await addItemsToJob(input.ownerId, existing.id, leadIds);
      const pending = await countPendingItems(input.ownerId, existing.id);
      if (pending === 0) {
        // Everything requested was already completed: stay terminal and
        // report the honest finished state instead of a stuck queue.
        const fresh = (await loadJobRecord(input.ownerId, existing.id)) ?? existing;
        return { job: computeResearchJobProgress(fresh), created: false };
      }
      const { error } = await client
        .from("research_jobs")
        .update({
          status: "queued",
          finished_at: null,
          cancelled_at: null,
          last_error: null,
          heartbeat_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq("owner_id", input.ownerId)
        .eq("id", existing.id);
      if (error) {
        throw new Error(`Could not resume the research job: ${error.message}`);
      }
      await refreshJobRow(existing.id);
      const fresh = (await loadJobRecord(input.ownerId, existing.id)) ?? existing;
      return { job: computeResearchJobProgress(fresh), created: false };
    }
    if (existing.status === "paused") {
      const { error } = await client.rpc("resume_research_job", {
        p_owner_id: input.ownerId,
        p_job_id: existing.id,
      });
      if (error) throw new Error(`Could not resume the research job: ${error.message}`);
    }
    await addItemsToJob(input.ownerId, existing.id, leadIds);
    const fresh = (await loadJobRecord(input.ownerId, existing.id)) ?? existing;
    return { job: computeResearchJobProgress(fresh), created: false };
  }

  let job = await findActiveJob(input.ownerId, campaignId);
  let created = false;
  if (!job) {
    const { data, error } = await client
      .from("research_jobs")
      .insert({
        owner_id: input.ownerId,
        campaign_id: campaignId,
        status: "queued",
      })
      .select(RESEARCH_JOB_COLUMNS)
      .single();
    if (error) {
      if (isMissingResearchJobsTable(error)) throw errorStatus(MIGRATION_HINT, 503);
      if (error.code === "23505") {
        // Another tab created the active job between our read and insert.
        job = await findActiveJob(input.ownerId, campaignId);
        if (!job) throw new Error(`Could not start the research job: ${error.message}`);
      } else {
        throw new Error(`Could not create the research job: ${error.message}`);
      }
    } else if (data) {
      job = mapJobRow(data as unknown as Record<string, unknown>);
      created = true;
    }
  }

  if (!job) throw new Error("Could not start the research job.");
  await addItemsToJob(input.ownerId, job.id, leadIds);
  const fresh = (await loadJobRecord(input.ownerId, job.id)) ?? job;
  return { job: computeResearchJobProgress(fresh), created };
}

export interface ResearchJobStatus {
  job: ResearchJobProgress;
  failures: ResearchJobFailure[];
}

export async function getResearchJobStatus(input: {
  ownerId: string;
  jobId: string;
}): Promise<ResearchJobStatus> {
  const record = await loadJobRecord(input.ownerId, input.jobId);
  if (!record) throw errorStatus("That research job was not found in this workspace.", 404);
  const { data, error } = await db()
    .from("research_job_items")
    .select("lead_id, status, outcome, attempts, error, finished_at")
    .eq("owner_id", input.ownerId)
    .eq("job_id", input.jobId)
    .in("status", ["failed", "skipped"])
    .order("updated_at", { ascending: false })
    .limit(100);
  if (error) throw new Error(`Could not read the research job failures: ${error.message}`);
  const failures: ResearchJobFailure[] = ((data ?? []) as unknown as Record<string, unknown>[]).map((row) => ({
    leadId: String(row.lead_id ?? ""),
    status: String(row.status ?? ""),
    outcome: row.outcome ? String(row.outcome) : null,
    attempts: Number(row.attempts ?? 0),
    error: row.error ? String(row.error) : null,
    finishedAt: row.finished_at ? String(row.finished_at) : null,
  }));
  return { job: computeResearchJobProgress(record), failures };
}

export async function pauseResearchJob(input: {
  ownerId: string;
  jobId: string;
}): Promise<ResearchJobProgress> {
  const { error } = await db().rpc("pause_research_job", {
    p_owner_id: input.ownerId,
    p_job_id: input.jobId,
  });
  if (error) {
    if (isMissingResearchJobsTable(error)) throw errorStatus(MIGRATION_HINT, 503);
    throw new Error(`Could not pause the research job: ${error.message}`);
  }
  const record = await loadJobRecord(input.ownerId, input.jobId);
  if (!record) throw errorStatus("That research job was not found in this workspace.", 404);
  return computeResearchJobProgress(record);
}

export async function resumeResearchJob(input: {
  ownerId: string;
  jobId: string;
  leadIds?: unknown;
}): Promise<ResearchJobProgress> {
  const { job } = await createOrResumeResearchJob({
    ownerId: input.ownerId,
    jobId: input.jobId,
    leadIds: input.leadIds,
  });
  return job;
}

export async function cancelResearchJob(input: {
  ownerId: string;
  jobId: string;
}): Promise<ResearchJobProgress> {
  const { error } = await db().rpc("cancel_research_job", {
    p_owner_id: input.ownerId,
    p_job_id: input.jobId,
  });
  if (error) {
    if (isMissingResearchJobsTable(error)) throw errorStatus(MIGRATION_HINT, 503);
    throw new Error(`Could not cancel the research job: ${error.message}`);
  }
  const record = await loadJobRecord(input.ownerId, input.jobId);
  if (!record) throw errorStatus("That research job was not found in this workspace.", 404);
  return computeResearchJobProgress(record);
}

export interface ResearchBatchStepOutcome {
  processed: string[];
  failed: { id: string; error: string }[];
  retrying: { id: string; error: string; retryAfterMs: number | null }[];
  verified: number;
  skipped: number;
  results: {
    leadId: string;
    business: string | null;
    researchStatus: "verified" | "limited_public_info";
    hookCount: number;
    issueCount: number;
  }[];
  job: ResearchJobProgress | null;
  claimed: number;
  /** Earliest queued retry time when nothing is due right now. */
  nextAttemptAt: string | null;
}

interface ClaimedItem {
  id: string;
  job_id: string;
  lead_id: string;
  attempts: number;
  max_attempts: number;
  started_at: string | null;
}

/**
 * Claim up to `limit` due leads for a job and process them one by one.
 * Each result is persisted immediately; an aborted request or expired budget
 * requeues its remaining claimed items so nothing is silently lost.
 */
export async function claimAndProcessResearchJob(input: {
  ownerId: string;
  jobId: string;
  limit?: number;
  workerId?: string;
  signal?: AbortSignal;
}): Promise<ResearchBatchStepOutcome> {
  const client = db();
  const limit = Math.max(1, Math.min(RESEARCH_JOB_CHUNK_LIMIT, Math.round(input.limit ?? RESEARCH_JOB_CHUNK_LIMIT)));
  const workerId = input.workerId || randomId("res");
  const startedAtMs = Date.now();

  const recordBefore = await loadJobRecord(input.ownerId, input.jobId);
  if (!recordBefore) throw errorStatus("That research job was not found in this workspace.", 404);

  const empty: ResearchBatchStepOutcome = {
    processed: [],
    failed: [],
    retrying: [],
    verified: 0,
    skipped: 0,
    results: [],
    job: computeResearchJobProgress(recordBefore),
    claimed: 0,
    nextAttemptAt: null,
  };

  if (input.signal?.aborted) return empty;
  if (!canClaimResearchJob(recordBefore.status)) {
    if (recordBefore.status === "paused") {
      // A paused job must be resumed explicitly before it claims work.
      return empty;
    }
    return empty;
  }

  const { data, error } = await client.rpc("claim_research_job_items", {
    p_owner_id: input.ownerId,
    p_job_id: input.jobId,
    p_limit: limit,
    p_worker: workerId,
    p_lease_ms: RESEARCH_JOB_LEASE_MS,
  });
  if (error) {
    if (isMissingResearchJobsTable(error)) throw errorStatus(MIGRATION_HINT, 503);
    throw new Error(`Could not claim research leads: ${error.message}`);
  }

  const claimed = ((data ?? []) as unknown as Record<string, unknown>[]).map((row) => ({
    id: String(row.id ?? ""),
    job_id: String(row.job_id ?? input.jobId),
    lead_id: String(row.lead_id ?? ""),
    attempts: Number(row.attempts ?? 1),
    max_attempts: Number(row.max_attempts ?? 5),
    started_at: row.started_at ? String(row.started_at) : null,
  })) as ClaimedItem[];

  if (claimed.length === 0) {
    const fresh = await loadJobRecord(input.ownerId, input.jobId);
    return {
      ...empty,
      job: fresh ? computeResearchJobProgress(fresh) : empty.job,
      nextAttemptAt: await nextQueuedAttemptAt(input.ownerId, input.jobId),
    };
  }

  /**
   * Persist one item outcome. Returns false when the write failed: the
   * caller must not count the lead as processed/verified then — the item
   * stays claimed until its lease expires and is retried honestly.
   * Pause/cancel/abort/deadline requeues refund the claim's attempt so
   * stopping a job never burns a lead's retry budget.
   */
  const completeItem = async (
    item: ClaimedItem,
    status: "completed" | "skipped" | "failed" | "retry",
    opts: { outcome?: string; result?: unknown; error?: string; retryAfterMs?: number | null } = {},
  ): Promise<boolean> => {
    const refundAttempt =
      status === "retry" && opts.error !== undefined && isAttemptRefundReason(opts.error);
    if (refundAttempt && item.attempts > 0) {
      const { error: refundError } = await client
        .from("research_job_items")
        .update({ attempts: item.attempts - 1, updated_at: new Date().toISOString() })
        .eq("owner_id", input.ownerId)
        .eq("id", item.id)
        .eq("status", "processing");
      if (refundError) {
        console.error(
          `[research-jobs] could not refund attempt for item ${item.lead_id} (${item.id}):`,
          refundError.message,
        );
      }
    }
    const { error: completeError } = await client.rpc("complete_research_job_item", {
      p_owner_id: input.ownerId,
      p_item_id: item.id,
      p_status: status,
      p_outcome: opts.outcome ?? null,
      p_result: opts.result ?? null,
      p_error: opts.error ?? null,
      p_retry_after_ms:
        typeof opts.retryAfterMs === "number" && Number.isFinite(opts.retryAfterMs)
          ? Math.round(opts.retryAfterMs)
          : null,
    });
    if (completeError) {
      console.error(
        `[research-jobs] could not persist item ${item.lead_id} (${item.id}) status=${status}:`,
        completeError.message,
      );
      await recordJobLastError(
        input.jobId,
        `Could not save the research result for lead ${item.lead_id}: ${completeError.message}`,
      );
      return false;
    }
    if (opts.error && status !== "completed" && !refundAttempt) {
      await recordJobLastError(input.jobId, opts.error);
    }
    return true;
  };

  const processed: string[] = [];
  const failed: { id: string; error: string }[] = [];
  const retrying: { id: string; error: string; retryAfterMs: number | null }[] = [];
  const results: ResearchBatchStepOutcome["results"] = [];
  let verified = 0;
  let skipped = 0;
  let stopReason: string | null = null;

  for (let index = 0; index < claimed.length; index += 1) {
    const item = claimed[index];

    if (!stopReason) {
      if (input.signal?.aborted) stopReason = "The request was cancelled; this lead stays queued.";
      else if (Date.now() - startedAtMs > RESEARCH_STEP_TIME_BUDGET_MS) {
        stopReason = "The step time budget was reached; this lead stays queued.";
      } else {
        const liveJob = await loadJobRecord(input.ownerId, input.jobId);
        if (!liveJob) stopReason = "The research job no longer exists.";
        else if (liveJob.status === "paused") stopReason = "The research job was paused.";
        else if (liveJob.status === "cancelled") stopReason = "The research job was cancelled.";
      }
    }

    if (stopReason) {
      // Put the claimed-but-unprocessed lead straight back in the queue.
      await completeItem(item, "retry", { error: stopReason, retryAfterMs: 2_000 });
      retrying.push({ id: item.lead_id, error: stopReason, retryAfterMs: 2_000 });
      continue;
    }

    const { data: leadRow, error: leadError } = await client
      .from("leads")
      .select(RESEARCH_LEAD_COLUMNS)
      .eq("owner_id", input.ownerId)
      .eq("id", item.lead_id)
      .maybeSingle();
    if (leadError) {
      const reason = `Could not read the selected lead: ${leadError.message}`;
      await completeItem(item, "retry", { error: reason });
      retrying.push({ id: item.lead_id, error: reason, retryAfterMs: null });
      continue;
    }
    if (!leadRow) {
      const reason = "Lead not found in this workspace.";
      await completeItem(item, "skipped", { outcome: "lead_not_found", error: reason });
      skipped += 1;
      failed.push({ id: item.lead_id, error: reason });
      continue;
    }

    const lead = mapResearchLeadRow(leadRow as unknown as Record<string, unknown>);

    // Server-side queue guard: a stale client or an old queued job must never
    // rescan disqualified/blocked/contacted leads. Fresh-complete is checked
    // after the idempotent-reuse path below so a just-finished attempt still
    // completes honestly instead of being reported as a skip.
    const eligibility = researchQueueEligibility(lead);
    if (
      !eligibility.eligible &&
      eligibility.category !== "complete" &&
      eligibility.category !== "already_progressed"
    ) {
      await completeItem(item, "skipped", {
        outcome: "ineligible_research_queue",
        error: eligibility.reason,
      });
      skipped += 1;
      failed.push({ id: lead.id, error: eligibility.reason });
      continue;
    }

    // Repair a stranded transition before reuse/skip: older research saves
    // wrote the blob without moving status, so a complete lead could sit in
    // needs_research forever. Rewriting the same patch (no provider call)
    // lands status/fields; failure retries instead of counting verified.
    const repairStrandedResearch = async (): Promise<string | null> => {
      if (!lead.research || !lead.research_at) return null;
      const complete = assessResearchCompleteness({
        research: lead.research,
        researchAt: lead.research_at,
      }).complete;
      const built = buildResearchLeadPatch({
        lead,
        research: lead.research,
        researchAt: lead.research_at,
        complete,
      });
      if (built.status === lead.status && lead.research_ok === complete) return null;
      const { data: saved, error } = await client
        .from("leads")
        .update({ ...built.patch, updated_at: new Date().toISOString() } as never)
        .eq("owner_id", input.ownerId)
        .eq("id", lead.id)
        .select("id")
        .maybeSingle();
      if (error || !saved) {
        return `Research was already saved but its status could not be repaired: ${error?.message ?? "lead row not found for this owner"}`;
      }
      Object.assign(lead, built.lead);
      return null;
    };

    // Idempotency: if a previous attempt persisted fresh research after this
    // item started, reuse it instead of calling providers/sites a second time.
    const startedMs = item.started_at ? Date.parse(item.started_at) : NaN;
    const researchedMs = lead.research_at ? Date.parse(lead.research_at) : NaN;
    if (
      lead.research &&
      Number.isFinite(startedMs) &&
      Number.isFinite(researchedMs) &&
      researchedMs >= startedMs - 1_000
    ) {
      const repairError = await repairStrandedResearch();
      if (repairError) {
        await completeItem(item, "retry", { error: repairError });
        retrying.push({ id: lead.id, error: repairError, retryAfterMs: null });
        continue;
      }
      const status: "verified" | "limited_public_info" = hasCompleteResearch(lead)
        ? "verified"
        : "limited_public_info";
      const hookCount = lead.research.appreciation_hooks?.length ?? 0;
      const issueCount = lead.research.verified_site_issues?.length ?? 0;
      const persistedReuse = await completeItem(item, "completed", {
        outcome: status,
        result: { leadId: lead.id, business: lead.business, researchStatus: status, hookCount, issueCount, reused: true },
      });
      if (!persistedReuse) {
        failed.push({
          id: lead.id,
          error: "Research finished but the result could not be saved; it will be retried.",
        });
        continue;
      }
      processed.push(lead.id);
      results.push({ leadId: lead.id, business: lead.business, researchStatus: status, hookCount, issueCount });
      if (status === "verified") verified += 1;
      continue;
    }

    if (!eligibility.eligible && hasCompleteResearch(lead)) {
      // Stale queued item for research that is already complete: repair the
      // stranded status and complete honestly instead of rescanning or
      // reporting a skip while the lead stays unqualifiable.
      const repairError = await repairStrandedResearch();
      if (repairError) {
        await completeItem(item, "retry", { error: repairError });
        retrying.push({ id: lead.id, error: repairError, retryAfterMs: null });
        continue;
      }
      const hookCount = lead.research?.appreciation_hooks?.length ?? 0;
      const issueCount = lead.research?.verified_site_issues?.length ?? 0;
      const persistedRepair = await completeItem(item, "completed", {
        outcome: "verified",
        result: {
          leadId: lead.id,
          business: lead.business,
          researchStatus: "verified",
          hookCount,
          issueCount,
          reused: true,
          leadStatus: lead.status,
          researchOk: true,
          persisted: true,
        },
      });
      if (!persistedRepair) {
        failed.push({
          id: lead.id,
          error: "Research finished but the result could not be saved; it will be retried.",
        });
        continue;
      }
      processed.push(lead.id);
      results.push({ leadId: lead.id, business: lead.business, researchStatus: "verified", hookCount, issueCount });
      verified += 1;
      continue;
    }

    if (!eligibility.eligible) {
      await completeItem(item, "skipped", {
        outcome: "ineligible_research_queue",
        error: eligibility.reason,
      });
      skipped += 1;
      failed.push({ id: lead.id, error: eligibility.reason });
      continue;
    }

    try {
      const work = researchLeadNow(input.ownerId, lead);
      // If the deadline wins the race, the late result must not become an unhandled rejection.
      work.catch(() => {});
      const remainingMs = RESEARCH_STEP_HARD_DEADLINE_MS - (Date.now() - startedAtMs);
      const outcome = await withDeadline(work, Math.max(4_000, remainingMs), STEP_DEADLINE_MESSAGE);
      const persisted = await completeItem(item, "completed", {
        outcome: outcome.researchStatus,
        result: { leadId: lead.id, business: lead.business, ...outcome },
      });
      if (!persisted) {
        failed.push({
          id: lead.id,
          error: "Research finished but the result could not be saved; it will be retried.",
        });
        continue;
      }
      processed.push(lead.id);
      results.push({ leadId: lead.id, business: lead.business, ...outcome });
      if (outcome.researchStatus === "verified") verified += 1;
    } catch (err) {
      const reason = err instanceof Error ? err.message : "Research failed for this lead.";
      if (reason === STEP_DEADLINE_MESSAGE) {
        await completeItem(item, "retry", { error: reason, retryAfterMs: 2_000 });
        retrying.push({ id: lead.id, error: reason, retryAfterMs: 2_000 });
        continue;
      }
      const classification = classifyResearchError(err);
      if (classification.kind === "retry") {
        await completeItem(item, "retry", {
          error: reason,
          retryAfterMs: classification.retryAfterMs,
        });
        retrying.push({ id: lead.id, error: reason, retryAfterMs: classification.retryAfterMs });
      } else if (classification.kind === "skipped") {
        await completeItem(item, "skipped", { outcome: "blocked_contact", error: reason });
        skipped += 1;
        failed.push({ id: lead.id, error: reason });
      } else {
        await completeItem(item, "failed", { outcome: "error", error: reason });
        skipped += 1;
        failed.push({ id: lead.id, error: reason });
      }
    }
  }

  const fresh = await loadJobRecord(input.ownerId, input.jobId);
  const progress = fresh ? computeResearchJobProgress(fresh) : empty.job;
  return {
    processed,
    failed,
    retrying,
    verified,
    skipped,
    results,
    job: progress,
    claimed: claimed.length,
    nextAttemptAt: progress && !progress.terminal && progress.pending > 0
      ? await nextQueuedAttemptAt(input.ownerId, input.jobId)
      : null,
  };
}

/**
 * Backwards-compatible single chunk endpoint (used by callers that still send
 * raw leadIds without a job). It still runs through a durable job so every
 * lead gets claimed, persisted and retried consistently.
 */
export async function legacyResearchBatchStep(input: {
  ownerId: string;
  leadIds: string[];
  campaignId?: string | null;
  signal?: AbortSignal;
}): Promise<{
  processed: string[];
  failed: { id: string; error: string }[];
  verified: number;
  skipped: number;
  results: { leadId: string; business: string | null; researchStatus: string }[];
  jobId: string | null;
}> {
  const leadIds = normalizeResearchLeadIds(input.leadIds, RESEARCH_JOB_CHUNK_LIMIT);
  if (leadIds.length === 0) {
    return { processed: [], failed: [], verified: 0, skipped: 0, results: [], jobId: null };
  }
  const { job } = await createOrResumeResearchJob({
    ownerId: input.ownerId,
    campaignId: input.campaignId ?? null,
    leadIds,
  });
  const step = await claimAndProcessResearchJob({
    ownerId: input.ownerId,
    jobId: job.jobId,
    limit: leadIds.length,
    signal: input.signal,
  });
  return {
    processed: step.processed,
    failed: step.failed,
    verified: step.verified,
    skipped: step.skipped,
    results: step.results,
    jobId: job.jobId,
  };
}

export async function legacyInlineResearchStep(input: {
  ownerId: string;
  leadIds: string[];
}): Promise<{
  processed: string[];
  failed: { id: string; error: string }[];
  verified: number;
  skipped: number;
  results: { leadId: string; business: string | null; researchStatus: string }[];
  jobId: string | null;
}> {
  const client = db();
  const ids = normalizeResearchLeadIds(input.leadIds, RESEARCH_JOB_CHUNK_LIMIT);
  if (ids.length === 0) {
    return { processed: [], failed: [], verified: 0, skipped: 0, results: [], jobId: null };
  }
  const { data, error } = await client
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
  const results: { leadId: string; business: string | null; researchStatus: string }[] = [];
  for (const id of ids) {
    const lead = leads.get(id);
    if (!lead) {
      failed.push({ id, error: "Lead not found in this workspace." });
      continue;
    }
    try {
      const outcome = await researchLeadNow(input.ownerId, lead);
      processed.push(id);
      results.push({ leadId: id, business: lead.business, researchStatus: outcome.researchStatus });
    } catch (err) {
      failed.push({ id, error: err instanceof Error ? err.message : "Research failed for this lead." });
    }
  }
  return { processed, failed, verified: 0, skipped: failed.length, results, jobId: null };
}

export interface ResearchJobDriveSummary {
  jobsDriven: number;
  processed: number;
  failed: number;
  verified: number;
  errors: { jobId: string; error: string }[];
}

/**
 * Server-side continuation for durable research jobs, so a batch keeps
 * moving after the tab closes. Only jobs the user already started
 * (queued/running — never paused or cancelled) are driven, oldest
 * heartbeat first, inside a strict time budget. Each job is claimed and
 * processed through the same lease path the browser uses, so a cron run
 * and an open tab can never double-process a lead.
 */
export async function driveDueResearchJobs(input?: {
  maxJobs?: number;
  budgetMs?: number;
}): Promise<ResearchJobDriveSummary> {
  const client = db();
  const maxJobs = Math.max(1, Math.min(10, Math.round(input?.maxJobs ?? 5)));
  const budgetMs = Math.max(5_000, Math.min(50_000, input?.budgetMs ?? 45_000));
  const startedAt = Date.now();

  try {
    await client.rpc("recover_abandoned_research_jobs", {});
  } catch {
    /* handled by the queries below */
  }

  const { data, error } = await client
    .from("research_jobs")
    .select("id, owner_id")
    .in("status", ["queued", "running"])
    .order("heartbeat_at", { ascending: true, nullsFirst: true })
    .limit(maxJobs);
  if (error) {
    if (isMissingResearchJobsTable(error)) throw errorStatus(MIGRATION_HINT, 503);
    throw new Error(`Could not read due research jobs: ${error.message}`);
  }

  const summary: ResearchJobDriveSummary = {
    jobsDriven: 0,
    processed: 0,
    failed: 0,
    verified: 0,
    errors: [],
  };
  for (const row of (data ?? []) as unknown as Record<string, unknown>[]) {
    if (Date.now() - startedAt > budgetMs) break;
    const jobId = String(row.id ?? "");
    const ownerId = String(row.owner_id ?? "");
    if (!jobId || !ownerId) continue;
    try {
      const step = await claimAndProcessResearchJob({
        ownerId,
        jobId,
        limit: RESEARCH_JOB_CHUNK_LIMIT,
        workerId: randomId("cron"),
      });
      summary.jobsDriven += 1;
      summary.processed += step.processed.length;
      summary.failed += step.failed.length;
      summary.verified += step.verified;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      summary.errors.push({ jobId, error: message });
      await recordJobLastError(jobId, message).catch(() => undefined);
    }
  }
  return summary;
}
