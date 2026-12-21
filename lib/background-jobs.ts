import { createHash, randomBytes } from "node:crypto";
import { supabaseServer } from "./supabase-server";

export type BackgroundJobType =
  | "onboarding_kb_compile"
  | "growth_advisor_research"
  | "email_review_rewrite";
export type BackgroundJobStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "completed_with_errors"
  | "failed";

/** Terminal states: once reached, a job is never overwritten by a late writer. */
export const TERMINAL_BACKGROUND_JOB_STATUSES: ReadonlySet<BackgroundJobStatus> = new Set([
  "succeeded",
  "completed_with_errors",
  "failed",
]);

export function isTerminalBackgroundJobStatus(status: BackgroundJobStatus): boolean {
  return TERMINAL_BACKGROUND_JOB_STATUSES.has(status);
}

/**
 * Scope-bound idempotency key for a bulk job: the same owner + job type +
 * exact target set (+ campaigns + instruction) dedupes to one active job,
 * while a different selection is different work and starts its own job.
 * Order and duplicates in the selection never change the key.
 */
export function deriveBackgroundJobScopeKey(input: {
  ownerId: string;
  jobType: BackgroundJobType;
  targetIds: readonly string[];
  campaignIds?: readonly (string | null | undefined)[];
  instruction?: string | null;
}): string {
  const canonical = JSON.stringify({
    ownerId: input.ownerId,
    jobType: input.jobType,
    targetIds: Array.from(new Set(input.targetIds.map((id) => String(id).trim()).filter(Boolean))).sort(),
    campaignIds: Array.from(
      new Set((input.campaignIds ?? []).map((id) => String(id ?? "").trim()).filter(Boolean)),
    ).sort(),
    instruction: (input.instruction ?? "").trim(),
  });
  return createHash("sha256").update(canonical).digest("hex");
}
export type BackgroundJobStepStatus = "pending" | "in_progress" | "done" | "failed";

export interface BackgroundJobStep {
  key: string;
  label: string;
  status: BackgroundJobStepStatus;
  weightSec: number;
  startedAt?: string;
  finishedAt?: string;
  detail?: string;
}

export interface BackgroundJobRecord {
  id: string;
  ownerId: string;
  jobType: BackgroundJobType;
  status: BackgroundJobStatus;
  currentStep: string;
  totalSteps: number;
  progressPct: number;
  estimatedSecondsRemaining: number;
  steps: BackgroundJobStep[];
  payload: Record<string, unknown>;
  /** Scope-bound dedupe key (also mirrored in payload for pre-migration rows). */
  idempotencyKey: string | null;
  result: Record<string, unknown> | null;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const FALLBACK_CATEGORY = "system_background_jobs";
const memJobs = new Map<string, BackgroundJobRecord>();

export function clearBackgroundJobsForTests(): void {
  memJobs.clear();
}
const STALE_JOB_MS = 20 * 60 * 1000;
// A running job writes progress (or a heartbeat) at least this often. If it goes
// quiet for longer than JOB_STALL_MS the server that owned it is gone - on
// serverless platforms a function is frozen as soon as its response is sent, so
// silence is the only reliable signal that the run died.
export const JOB_HEARTBEAT_MS = 10_000;
export const JOB_STALL_MS = 90_000;
export const STALLED_JOB_MESSAGE =
  "This job stopped before it finished because the server ran out of time. Retry to run it again — nothing already saved is lost.";

export function isJobStalled(
  job: Pick<BackgroundJobRecord, "status" | "updatedAt">,
  nowMs: number = Date.now(),
  stallMs: number = JOB_STALL_MS,
): boolean {
  if (job.status !== "running" && job.status !== "queued") return false;
  const updated = new Date(job.updatedAt).getTime();
  if (!Number.isFinite(updated)) return true;
  return nowMs - updated > stallMs;
}

function mapSqlRow(row: Record<string, unknown>): BackgroundJobRecord {
  return {
    id: String(row.id ?? ""),
    ownerId: String(row.owner_id ?? ""),
    jobType: String(row.job_type ?? "onboarding_kb_compile") as BackgroundJobType,
    status: String(row.status ?? "queued") as BackgroundJobStatus,
    currentStep: String(row.current_step ?? ""),
    totalSteps: Number(row.total_steps ?? 0),
    progressPct: Number(row.progress_pct ?? 0),
    estimatedSecondsRemaining: Number(row.estimated_seconds_remaining ?? 0),
    steps: Array.isArray(row.steps_json) ? (row.steps_json as BackgroundJobStep[]) : [],
    payload:
      row.payload && typeof row.payload === "object"
        ? (row.payload as Record<string, unknown>)
        : {},
    idempotencyKey:
      typeof row.idempotency_key === "string" && row.idempotency_key
        ? row.idempotency_key
        : row.payload &&
            typeof row.payload === "object" &&
            typeof (row.payload as Record<string, unknown>).idempotencyKey === "string"
          ? String((row.payload as Record<string, unknown>).idempotencyKey)
          : null,
    result:
      row.result && typeof row.result === "object"
        ? (row.result as Record<string, unknown>)
        : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    startedAt: String(row.started_at ?? new Date().toISOString()),
    finishedAt: row.finished_at ? String(row.finished_at) : null,
    createdAt: String(row.created_at ?? new Date().toISOString()),
    updatedAt: String(row.updated_at ?? new Date().toISOString()),
  };
}

/**
 * Honest progress: the share of step weight that has actually finished
 * (done or failed). No invented floor, no partial credit for an in-progress
 * step. ETA is only reported once at least one step has finished and a real
 * pace can be measured from elapsed time; before that it is 0, meaning
 * "unknown" — the UI must not dress that up as "almost done".
 */
export function computeJobProgressAndEta(
  steps: BackgroundJobStep[],
  startedAtIso: string,
  status: BackgroundJobStatus,
): { progressPct: number; estimatedSecondsRemaining: number; currentStep: string } {
  if (steps.length === 0) {
    return {
      progressPct: status === "succeeded" || status === "completed_with_errors" ? 100 : 0,
      estimatedSecondsRemaining: 0,
      currentStep: "",
    };
  }

  const totalWeight = Math.max(
    1,
    steps.reduce((sum, step) => sum + Math.max(1, step.weightSec), 0),
  );
  const finishedWeight = steps
    .filter((step) => step.status === "done" || step.status === "failed")
    .reduce((sum, step) => sum + Math.max(1, step.weightSec), 0);
  const activeStep =
    steps.find((step) => step.status === "in_progress") ??
    steps.find((step) => step.status === "failed") ??
    steps.find((step) => step.status === "pending") ??
    steps[steps.length - 1];

  if (status === "succeeded" || status === "completed_with_errors") {
    // The job processed everything it was going to process; per-step
    // done/failed states carry which items actually succeeded.
    return { progressPct: 100, estimatedSecondsRemaining: 0, currentStep: activeStep.label };
  }
  if (status === "failed") {
    return {
      progressPct: Math.round((finishedWeight / totalWeight) * 100),
      estimatedSecondsRemaining: 0,
      currentStep: activeStep.label,
    };
  }

  const progressPct = Math.min(99, Math.round((finishedWeight / totalWeight) * 100));
  const remainingWeight = totalWeight - finishedWeight;
  const elapsedSec = (Date.now() - new Date(startedAtIso).getTime()) / 1000;
  const estimatedSecondsRemaining =
    finishedWeight > 0 && Number.isFinite(elapsedSec) && elapsedSec > 0 && remainingWeight > 0
      ? Math.max(1, Math.round((elapsedSec / finishedWeight) * remainingWeight))
      : 0;

  return { progressPct, estimatedSecondsRemaining, currentStep: activeStep.label };
}

async function saveJobFallback(job: BackgroundJobRecord): Promise<void> {
  if (!supabaseServer) return;
  const { error } = await supabaseServer.from("knowledge").upsert(
    {
      id: `system_job_${job.id}`,
      owner_id: job.ownerId,
      category: FALLBACK_CATEGORY,
      title: `${job.jobType}:${job.status}`,
      content: JSON.stringify(job),
      sort: 999,
      is_master: false,
      updated_at: job.updatedAt,
    } as never,
    { onConflict: "id" },
  );
  if (error) {
    console.warn("[background-jobs] fallback job write failed", error.message);
  }
}

/**
 * Persist a job row. Works before and after the scope/terminal-state
 * migration: if the idempotency_key column does not exist yet the write is
 * retried without it (the key also lives in payload), and any other table
 * rejection (e.g. the legacy status check that does not know
 * completed_with_errors) falls back to the knowledge row, which reads merge
 * back in by newest updatedAt. Returns the table error, if any, so creation
 * can detect a unique-index race on the scope key.
 */
async function saveJobRecord(
  job: BackgroundJobRecord,
): Promise<{ error: { message: string; code?: string } | null }> {
  memJobs.set(`${job.ownerId}:${job.id}`, job);
  if (!supabaseServer) return { error: null };
  const row: Record<string, unknown> = {
    id: job.id,
    owner_id: job.ownerId,
    job_type: job.jobType,
    status: job.status,
    current_step: job.currentStep,
    total_steps: job.totalSteps,
    progress_pct: job.progressPct,
    estimated_seconds_remaining: job.estimatedSecondsRemaining,
    steps_json: job.steps,
    payload: job.payload,
    idempotency_key: job.idempotencyKey,
    result: job.result,
    error_message: job.errorMessage,
    started_at: job.startedAt,
    finished_at: job.finishedAt,
    created_at: job.createdAt,
    updated_at: job.updatedAt,
  };
  let { error } = await supabaseServer
    .from("background_jobs")
    .upsert(row as never, { onConflict: "id" });
  if (error && /idempotency_key/.test(error.message)) {
    delete row.idempotency_key;
    ({ error } = await supabaseServer
      .from("background_jobs")
      .upsert(row as never, { onConflict: "id" }));
  }
  if (error) {
    await saveJobFallback(job);
    return { error: { message: error.message, code: (error as { code?: string }).code } };
  }
  return { error: null };
}

function normalizeParsedJob(parsed: BackgroundJobRecord): BackgroundJobRecord {
  return {
    ...parsed,
    idempotencyKey:
      parsed.idempotencyKey ??
      (typeof parsed.payload?.idempotencyKey === "string" ? parsed.payload.idempotencyKey : null),
  };
}

/** Newest record per job id wins, whichever store accepted the last write. */
function mergeJobRecords(records: BackgroundJobRecord[]): BackgroundJobRecord[] {
  const byId = new Map<string, BackgroundJobRecord>();
  for (const record of records) {
    const existing = byId.get(record.id);
    if (!existing || record.updatedAt.localeCompare(existing.updatedAt) > 0) {
      byId.set(record.id, record);
    }
  }
  return Array.from(byId.values());
}

export async function listBackgroundJobsForOwner(
  ownerId: string,
  jobType?: BackgroundJobType,
  limit = 10,
): Promise<BackgroundJobRecord[]> {
  if (!ownerId) return [];
  if (!supabaseServer) {
    return Array.from(memJobs.values())
      .filter((j) => j.ownerId === ownerId && (!jobType || j.jobType === jobType))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }

  let q = supabaseServer
    .from("background_jobs")
    .select("id, owner_id, job_type, status, current_step, total_steps, progress_pct, estimated_seconds_remaining, steps_json, payload, idempotency_key, result, error_message, started_at, finished_at, created_at, updated_at")
    .eq("owner_id", ownerId)
    .order("created_at", { ascending: false })
    .limit(limit * 2);
  if (jobType) q = q.eq("job_type", jobType);

  const [{ data, error }, { data: kbRows }] = await Promise.all([
    q,
    supabaseServer
      .from("knowledge")
      .select("content, updated_at")
      .eq("owner_id", ownerId)
      .eq("category", FALLBACK_CATEGORY)
      .order("updated_at", { ascending: false })
      .limit(limit * 2),
  ]);

  const records: BackgroundJobRecord[] = [];
  if (!error && Array.isArray(data)) {
    records.push(...data.map((r) => mapSqlRow(r as Record<string, unknown>)));
  } else if (error) {
    console.warn("[background-jobs] job list read failed; using fallback rows", error.message);
  }
  for (const row of kbRows ?? []) {
    try {
      const parsed = normalizeParsedJob(
        JSON.parse(String((row as { content?: string }).content ?? "{}")) as BackgroundJobRecord,
      );
      if (parsed.ownerId !== ownerId) continue;
      if (jobType && parsed.jobType !== jobType) continue;
      records.push(parsed);
    } catch {
      /* skip corrupt */
    }
  }
  return mergeJobRecords(records)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, limit);
}

export async function getBackgroundJobForOwner(
  ownerId: string,
  jobId: string,
): Promise<BackgroundJobRecord | null> {
  if (!ownerId || !jobId) return null;
  if (!supabaseServer) {
    const found = memJobs.get(`${ownerId}:${jobId}`) ?? null;
    return found && found.ownerId === ownerId ? found : null;
  }

  const [{ data, error }, { data: kb }] = await Promise.all([
    supabaseServer
      .from("background_jobs")
      .select("id, owner_id, job_type, status, current_step, total_steps, progress_pct, estimated_seconds_remaining, steps_json, payload, idempotency_key, result, error_message, started_at, finished_at, created_at, updated_at")
      .eq("id", jobId)
      .eq("owner_id", ownerId)
      .maybeSingle(),
    supabaseServer
      .from("knowledge")
      .select("content")
      .eq("id", `system_job_${jobId}`)
      .eq("owner_id", ownerId)
      .maybeSingle(),
  ]);

  const records: BackgroundJobRecord[] = [];
  if (!error && data) records.push(mapSqlRow(data as Record<string, unknown>));
  const raw = (kb as { content?: string } | null)?.content;
  if (raw) {
    try {
      const parsed = normalizeParsedJob(JSON.parse(raw) as BackgroundJobRecord);
      if (parsed.ownerId === ownerId) records.push(parsed);
    } catch {
      /* skip corrupt */
    }
  }
  return mergeJobRecords(records)[0] ?? null;
}

export async function getLatestBackgroundJobForOwner(
  ownerId: string,
  jobType: BackgroundJobType,
): Promise<BackgroundJobRecord | null> {
  const list = await listBackgroundJobsForOwner(ownerId, jobType, 5);
  return list[0] ?? null;
}

/**
 * Creates a persistent background job, or returns the active job for the
 * exact same scope so refreshes/double-clicks never trigger duplicate runs.
 *
 * With an idempotencyKey, only an active job with that same key is reused
 * (or failed when stale/forced); a different selection starts its own job
 * alongside the running one instead of silently returning the old job's
 * targets. Without a key, legacy callers keep the old one-active-job-per
 * type behaviour.
 */
export async function createOrReuseBackgroundJob(input: {
  ownerId: string;
  jobType: BackgroundJobType;
  steps: BackgroundJobStep[];
  payload?: Record<string, unknown>;
  idempotencyKey?: string | null;
  force?: boolean;
  forceRestartIfFailed?: boolean;
  staleAfterMs?: number;
}): Promise<{ job: BackgroundJobRecord; reused: boolean }> {
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  const existingList = await listBackgroundJobsForOwner(
    input.ownerId,
    input.jobType,
    idempotencyKey ? 25 : 3,
  );
  const active = existingList.find(
    (j) =>
      (j.status === "queued" || j.status === "running") &&
      (!idempotencyKey || j.idempotencyKey === idempotencyKey),
  );
  const staleMs = input.staleAfterMs ?? STALE_JOB_MS;

  if (active) {
    const ageMs = Date.now() - new Date(active.updatedAt).getTime();
    if (!input.force && ageMs < staleMs) {
      return { job: active, reused: true };
    }
    await failBackgroundJob(
      input.ownerId,
      active.id,
      input.force ? "Restarted by user request." : "Previous job timed out before finishing.",
    );
  }

  const nowIso = new Date().toISOString();
  // Preserve steps the caller already finished (e.g. "loading_kb" done);
  // only the first unfinished step becomes in_progress.
  let activated = false;
  const initialSteps: BackgroundJobStep[] = input.steps.map((step) => {
    if (step.status === "done" || step.status === "failed") {
      return { ...step, finishedAt: step.finishedAt ?? nowIso };
    }
    if (!activated) {
      activated = true;
      return { ...step, status: "in_progress" as const, startedAt: step.startedAt ?? nowIso };
    }
    return { ...step, status: "pending" as const };
  });
  const metrics = computeJobProgressAndEta(initialSteps, nowIso, "running");

  const job: BackgroundJobRecord = {
    id: `job_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`,
    ownerId: input.ownerId,
    jobType: input.jobType,
    status: "running",
    currentStep: metrics.currentStep,
    totalSteps: initialSteps.length,
    progressPct: metrics.progressPct,
    estimatedSecondsRemaining: metrics.estimatedSecondsRemaining,
    steps: initialSteps,
    payload: { ...(input.payload ?? {}), ...(idempotencyKey ? { idempotencyKey } : {}) },
    idempotencyKey,
    result: null,
    errorMessage: null,
    startedAt: nowIso,
    finishedAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const { error } = await saveJobRecord(job);
  if (error && idempotencyKey && (error.code === "23505" || /duplicate key|unique/i.test(error.message))) {
    // Lost a race against the partial unique index: the winner is the job.
    const winner = (await listBackgroundJobsForOwner(input.ownerId, input.jobType, 25)).find(
      (j) =>
        j.id !== job.id &&
        (j.status === "queued" || j.status === "running") &&
        j.idempotencyKey === idempotencyKey,
    );
    if (winner) {
      memJobs.delete(`${input.ownerId}:${job.id}`);
      return { job: winner, reused: true };
    }
  }
  return { job, reused: false };
}

export async function advanceBackgroundJobStep(
  ownerId: string,
  jobId: string,
  stepKey: string,
  status: BackgroundJobStepStatus,
  detail?: string,
): Promise<BackgroundJobRecord | null> {
  const job = await getBackgroundJobForOwner(ownerId, jobId);
  if (!job) return null;
  if (isTerminalBackgroundJobStatus(job.status)) return job;

  const nowIso = new Date().toISOString();
  const steps = job.steps.map((s) => {
    if (s.key !== stepKey) return s;
    return {
      ...s,
      status,
      startedAt: s.startedAt ?? (status === "in_progress" || status === "done" ? nowIso : undefined),
      finishedAt: status === "done" || status === "failed" ? nowIso : s.finishedAt,
      detail: detail ?? s.detail,
    };
  });

  // A failed step is one failed item, not a failed job: bulk jobs record the
  // failure against that item and keep going. The terminal state is derived
  // from all item outcomes at completion time.
  const nextStatus: BackgroundJobStatus = "running";
  const metrics = computeJobProgressAndEta(steps, job.startedAt, nextStatus);

  const updated: BackgroundJobRecord = {
    ...job,
    status: nextStatus,
    steps,
    currentStep: metrics.currentStep,
    progressPct: metrics.progressPct,
    estimatedSecondsRemaining: metrics.estimatedSecondsRemaining,
    updatedAt: nowIso,
  };
  await saveJobRecord(updated);
  return updated;
}

export async function touchBackgroundJob(
  ownerId: string,
  jobId: string,
): Promise<BackgroundJobRecord | null> {
  const job = await getBackgroundJobForOwner(ownerId, jobId);
  if (!job) return null;
  if (job.status !== "running" && job.status !== "queued") return job;

  const nowIso = new Date().toISOString();
  const metrics = computeJobProgressAndEta(job.steps, job.startedAt, job.status);
  const updated: BackgroundJobRecord = {
    ...job,
    currentStep: metrics.currentStep,
    progressPct: metrics.progressPct,
    estimatedSecondsRemaining: metrics.estimatedSecondsRemaining,
    updatedAt: nowIso,
  };
  await saveJobRecord(updated);
  return updated;
}

/**
 * Fail a job whose owner process died mid-run so the UI stops showing a frozen
 * percentage forever and the user can retry.
 */
export async function failStalledBackgroundJob(
  ownerId: string,
  job: BackgroundJobRecord,
  stallMs: number = JOB_STALL_MS,
): Promise<BackgroundJobRecord> {
  if (!isJobStalled(job, Date.now(), stallMs)) return job;
  const activeStep = job.steps.find((s) => s.status === "in_progress");
  const failed = await failBackgroundJob(ownerId, job.id, STALLED_JOB_MESSAGE, activeStep?.key);
  return failed ?? job;
}

/**
 * Finish a job with the terminal state its item outcomes earned. Failed
 * steps stay failed — completion never force-marks them done — and a job
 * that already reached a terminal state is returned unchanged.
 */
export async function completeBackgroundJob(
  ownerId: string,
  jobId: string,
  result: Record<string, unknown>,
  opts?: {
    status?: "succeeded" | "completed_with_errors" | "failed";
    errorMessage?: string | null;
    currentStep?: string;
  },
): Promise<BackgroundJobRecord | null> {
  const job = await getBackgroundJobForOwner(ownerId, jobId);
  if (!job) return null;
  if (isTerminalBackgroundJobStatus(job.status)) return job;

  const status = opts?.status ?? "succeeded";
  const nowIso = new Date().toISOString();
  const steps: BackgroundJobStep[] = job.steps.map((step) =>
    step.status === "failed" || step.status === "done"
      ? step
      : {
          ...step,
          // Unfinished steps at completion: for a clean success they are the
          // finalisation stages that just ran; with errors/failure they were
          // never reached and must not claim success.
          status: status === "succeeded" ? ("done" as const) : step.status,
          startedAt: step.startedAt ?? nowIso,
          finishedAt: status === "succeeded" ? (step.finishedAt ?? nowIso) : step.finishedAt,
        },
  );

  const updated: BackgroundJobRecord = {
    ...job,
    status,
    steps,
    currentStep:
      opts?.currentStep ??
      (status === "succeeded"
        ? (steps[steps.length - 1]?.label ?? "Completed")
        : status === "completed_with_errors"
          ? "Finished with errors"
          : "Failed"),
    progressPct: status === "failed" ? computeJobProgressAndEta(steps, job.startedAt, status).progressPct : 100,
    estimatedSecondsRemaining: 0,
    result,
    errorMessage: status === "succeeded" ? null : (opts?.errorMessage ?? job.errorMessage),
    finishedAt: nowIso,
    updatedAt: nowIso,
  };
  await saveJobRecord(updated);
  return updated;
}

export async function failBackgroundJob(
  ownerId: string,
  jobId: string,
  errorMessage: string,
  failedStepKey?: string,
): Promise<BackgroundJobRecord | null> {
  const job = await getBackgroundJobForOwner(ownerId, jobId);
  if (!job) return null;
  if (isTerminalBackgroundJobStatus(job.status)) return job;

  const nowIso = new Date().toISOString();
  const steps: BackgroundJobStep[] = job.steps.map((s) => {
    const isFailedTarget = failedStepKey ? s.key === failedStepKey : s.status === "in_progress";
    if (!isFailedTarget) return s;
    return {
      ...s,
      status: "failed",
      finishedAt: nowIso,
      detail: errorMessage,
    };
  });

  const failedStep = steps.find((s) => s.status === "failed");
  const updated: BackgroundJobRecord = {
    ...job,
    status: "failed",
    steps,
    currentStep: failedStep?.label ?? job.currentStep,
    estimatedSecondsRemaining: 0,
    errorMessage,
    finishedAt: nowIso,
    updatedAt: nowIso,
  };
  await saveJobRecord(updated);
  return updated;
}
