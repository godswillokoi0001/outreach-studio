/**
 * Durable Autopilot queue: mission rows, item rows, and the atomic claim.
 *
 * The tables ship in `20261209000000_autopilot_missions.sql`. Until that runs,
 * every function here degrades to a clear "migration needed" answer instead of
 * crashing the page.
 */

import { supabaseServer } from "../supabase-server";
import {
  AUTOPILOT_ACTIVITY_LIMIT,
  AUTOPILOT_MAX_FATAL_ERRORS,
  defaultMissionTitle,
  deriveMissionCounters,
  pushActivity,
  type MissionCounters,
} from "./plan";
import type {
  AutopilotGoal,
  AutopilotItemStatus,
  AutopilotMission,
  AutopilotMissionConfig,
  AutopilotMissionItem,
  AutopilotStep,
} from "./types";

const MIGRATION_MISSING = /autopilot_missions|autopilot_mission_items|claim_autopilot_items|schema cache|does not exist/i;
const CANDIDATE_STATUSES = ["pending_approval", "approved", "draft", "failed"];

export class AutopilotMigrationMissingError extends Error {
  constructor() {
    super(
      "Autopilot needs its database tables. Run supabase/migrations/20261209000000_autopilot_missions.sql, then start the mission again.",
    );
  }
}

function requireClient() {
  if (!supabaseServer) throw new Error("The workspace database is not configured.");
  return supabaseServer;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function mapMission(row: Record<string, unknown>): AutopilotMission {
  return {
    id: str(row.id),
    owner_id: str(row.owner_id),
    title: str(row.title),
    goal: (str(row.goal) || "research_and_rewrite") as AutopilotGoal,
    status: (str(row.status) || "running") as AutopilotMission["status"],
    config: (row.config && typeof row.config === "object" ? row.config : {}) as AutopilotMissionConfig,
    total_items: num(row.total_items),
    completed_items: num(row.completed_items),
    auto_repaired_items: num(row.auto_repaired_items),
    held_items: num(row.held_items),
    failed_items: num(row.failed_items),
    skipped_items: num(row.skipped_items),
    paused_until: row.paused_until ? String(row.paused_until) : null,
    last_activity_log: row.last_activity_log ? String(row.last_activity_log) : null,
    last_error: row.last_error ? String(row.last_error) : null,
    consecutive_failures: num(row.consecutive_failures),
    activity_feed: Array.isArray(row.activity_feed)
      ? (row.activity_feed as AutopilotMission["activity_feed"]).slice(0, AUTOPILOT_ACTIVITY_LIMIT)
      : [],
    started_at: str(row.started_at),
    finished_at: row.finished_at ? String(row.finished_at) : null,
    updated_at: str(row.updated_at),
  };
}

function mapItem(row: Record<string, unknown>): AutopilotMissionItem {
  return {
    id: str(row.id),
    mission_id: str(row.mission_id),
    owner_id: str(row.owner_id),
    lead_id: row.lead_id ? String(row.lead_id) : null,
    message_id: row.message_id ? String(row.message_id) : null,
    status: (str(row.status) || "queued") as AutopilotItemStatus,
    current_step: row.current_step ? (str(row.current_step) as AutopilotStep) : null,
    attempts: num(row.attempts),
    repair_attempts: num(row.repair_attempts),
    next_retry_at: row.next_retry_at ? String(row.next_retry_at) : null,
    processing_started_at: row.processing_started_at ? String(row.processing_started_at) : null,
    last_error: row.last_error ? String(row.last_error) : null,
    outcome_summary: row.outcome_summary ? String(row.outcome_summary) : null,
    updated_at: str(row.updated_at),
  };
}

/**
 * Counters derived from item rows, keyed by mission id.
 *
 * Stored mission counters are only a cache: concurrent ticks incrementing
 * from stale snapshots lost counts and regressed. Item statuses are the
 * truth, so every read derives from them (one query for all missions).
 */
export async function fetchMissionCounters(
  missionIds: string[],
): Promise<Map<string, MissionCounters>> {
  const result = new Map<string, MissionCounters>();
  const ids = Array.from(new Set(missionIds.filter(Boolean)));
  if (ids.length === 0) return result;
  const client = requireClient();
  // Paginate: PostgREST caps a page at 1000 rows, and a truncated item
  // list would undercount exactly like the bug this derivation fixes.
  const rows: Record<string, unknown>[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await client
      .from("autopilot_mission_items")
      .select("mission_id, status, repair_attempts")
      .in("mission_id", ids)
      .range(from, from + 999);
    if (error) {
      if (MIGRATION_MISSING.test(error.message)) return result;
      throw new Error(`Could not read mission items: ${error.message}`);
    }
    const page = (data ?? []) as Record<string, unknown>[];
    rows.push(...page);
    if (page.length < 1000) break;
  }
  const byMission = new Map<string, { status: string; repair_attempts: number }[]>();
  for (const row of rows) {
    const missionId = str(row.mission_id);
    const list = byMission.get(missionId) ?? [];
    list.push({ status: str(row.status), repair_attempts: num(row.repair_attempts) });
    byMission.set(missionId, list);
  }
  for (const [missionId, items] of byMission) {
    result.set(missionId, deriveMissionCounters(items));
  }
  return result;
}

/** Overlay derived counters; stored values only survive when no items exist. */
export function withDerivedCounters(
  mission: AutopilotMission,
  counters: MissionCounters | undefined,
): AutopilotMission {
  if (!counters || counters.total === 0) return mission;
  return {
    ...mission,
    total_items: counters.total,
    completed_items: counters.completed,
    auto_repaired_items: counters.autoRepaired,
    held_items: counters.held,
    failed_items: counters.failed,
    skipped_items: counters.skipped,
  };
}

async function deriveForMissions(missions: AutopilotMission[]): Promise<AutopilotMission[]> {
  if (missions.length === 0) return missions;
  const counters = await fetchMissionCounters(missions.map((mission) => mission.id));
  return missions.map((mission) => withDerivedCounters(mission, counters.get(mission.id)));
}

async function deriveForMission(mission: AutopilotMission | null): Promise<AutopilotMission | null> {
  if (!mission) return null;
  const [derived] = await deriveForMissions([mission]);
  return derived;
}

/** Derived counters for one mission (finish decisions, reconciliation). */
export async function countMissionCounters(missionId: string): Promise<MissionCounters> {
  const counters = await fetchMissionCounters([missionId]);
  return counters.get(missionId) ?? deriveMissionCounters([]);
}

/** Create a mission and its durable item queue in one call. */
export async function createAutopilotMission(input: {
  ownerId: string;
  goal: AutopilotGoal;
  campaignId?: string | null;
  sourceStatus?: string;
  messageIds?: string[];
  title?: string;
}): Promise<{ mission: AutopilotMission; itemCount: number }> {
  const client = requireClient();
  const requestedStatus = (input.sourceStatus ?? "pending_approval").trim();
  const explicit = Array.from(
    new Set((input.messageIds ?? []).map((id) => String(id ?? "").trim()).filter(Boolean)),
  );

  const { data: messageRows, error: messageError } = await client
    .from("messages")
    .select("id, lead_id, status, campaign_id")
    .eq("owner_id", input.ownerId);
  if (messageError) {
    if (MIGRATION_MISSING.test(messageError.message)) throw new AutopilotMigrationMissingError();
    throw new Error(`Could not read the emails: ${messageError.message}`);
  }

  const candidates = ((messageRows ?? []) as Record<string, unknown>[])
    .filter((row) => !["sent", "sending", "scheduled", "cancelled"].includes(str(row.status)))
    .filter((row) => (requestedStatus === "all" ? CANDIDATE_STATUSES.includes(str(row.status)) : str(row.status) === requestedStatus))
    .filter((row) => !input.campaignId || str(row.campaign_id) === input.campaignId)
    .filter((row) => (explicit.length > 0 ? explicit.includes(str(row.id)) : true));

  const ids = candidates.map((row) => str(row.id)).filter(Boolean);
  if (ids.length === 0) {
    throw new Error(
      explicit.length > 0
        ? "None of those emails can be worked on (they may already be sent or scheduled)."
        : "No emails matched that request. Try Awaiting Approval or pick a campaign with drafted emails.",
    );
  }

  const title = input.title?.trim() || defaultMissionTitle(input.goal, ids.length);
  const config: AutopilotMissionConfig = {
    campaignId: input.campaignId ?? null,
    sourceStatus: requestedStatus,
    autoRepairAttempts: 2,
  };

  const { data: missionRow, error: missionError } = await client
    .from("autopilot_missions")
    .insert({
      owner_id: input.ownerId,
      title,
      goal: input.goal,
      status: "running",
      config,
      total_items: ids.length,
      last_activity_log: `Mission started — ${ids.length} email${ids.length === 1 ? "" : "s"} queued.`,
      activity_feed: [
        { at: new Date().toISOString(), text: `Mission started for ${ids.length} email${ids.length === 1 ? "" : "s"}.`, tone: "ok" },
      ],
    } as never)
    .select("*")
    .single();
  if (missionError || !missionRow) {
    if (MIGRATION_MISSING.test(missionError?.message ?? "")) throw new AutopilotMigrationMissingError();
    throw new Error(`Could not start the mission: ${missionError?.message ?? "no row returned"}`);
  }
  const mission = mapMission(missionRow as Record<string, unknown>);

  const leadByMessage = new Map<string, string | null>();
  for (const row of candidates) leadByMessage.set(str(row.id), row.lead_id ? str(row.lead_id) : null);

  const items = ids.map((id) => ({
    mission_id: mission.id,
    owner_id: input.ownerId,
    lead_id: leadByMessage.get(id) ?? null,
    message_id: id,
    status: "queued",
    updated_at: new Date().toISOString(),
  }));

  for (let index = 0; index < items.length; index += 200) {
    const chunk = items.slice(index, index + 200);
    const { error } = await client.from("autopilot_mission_items").insert(chunk as never);
    if (error) {
      // The mission must not look healthy while its queue is missing.
      await client
        .from("autopilot_missions")
        .update({ status: "stopped", finished_at: new Date().toISOString(), last_activity_log: "Could not queue the emails." } as never)
        .eq("id", mission.id)
        .eq("owner_id", input.ownerId);
      throw new Error(`Could not queue the mission items: ${error.message}`);
    }
  }

  return { mission, itemCount: ids.length };
}

export async function listAutopilotMissions(ownerId: string, limit = 5): Promise<AutopilotMission[]> {
  const client = requireClient();
  const { data, error } = await client
    .from("autopilot_missions")
    .select("*")
    .eq("owner_id", ownerId)
    .order("started_at", { ascending: false })
    .limit(Math.max(1, Math.min(limit, 20)));
  if (error) {
    if (MIGRATION_MISSING.test(error.message)) return [];
    throw new Error(`Could not read missions: ${error.message}`);
  }
  return deriveForMissions(((data ?? []) as Record<string, unknown>[]).map(mapMission));
}

export async function getAutopilotMission(
  ownerId: string,
  missionId: string,
): Promise<AutopilotMission | null> {
  const client = requireClient();
  const { data, error } = await client
    .from("autopilot_missions")
    .select("*")
    .eq("owner_id", ownerId)
    .eq("id", missionId)
    .maybeSingle();
  if (error) {
    if (MIGRATION_MISSING.test(error.message)) return null;
    throw new Error(`Could not read the mission: ${error.message}`);
  }
  return deriveForMission(data ? mapMission(data as Record<string, unknown>) : null);
}

/** The newest mission that is still moving (used by the review strip). */
export async function getActiveAutopilotMission(ownerId: string): Promise<AutopilotMission | null> {
  const missions = await listAutopilotMissions(ownerId, 5);
  return missions.find((mission) => mission.status === "running" || mission.status === "cooling_down") ?? missions[0] ?? null;
}

/** Pause, resume or stop. Stopping is immediate and keeps finished work. */
export async function controlAutopilotMission(input: {
  ownerId: string;
  missionId: string;
  action: "pause" | "resume" | "stop";
}): Promise<AutopilotMission> {
  const client = requireClient();
  const nowIso = new Date().toISOString();
  const patch =
    input.action === "pause"
      ? { status: "paused", last_activity_log: "Paused. Your finished emails stay exactly as they are.", updated_at: nowIso }
      : input.action === "resume"
        ? { status: "running", paused_until: null, last_activity_log: "Back to work — picking up where it left off.", updated_at: nowIso }
        : {
            status: "stopped",
            finished_at: nowIso,
            paused_until: null,
            last_activity_log: "Stopped. Everything finished so far is saved.",
            updated_at: nowIso,
          };

  const { data, error } = await client
    .from("autopilot_missions")
    .update(patch as never)
    .eq("owner_id", input.ownerId)
    .eq("id", input.missionId)
    .select("*")
    .single();
  if (error || !data) {
    if (MIGRATION_MISSING.test(error?.message ?? "")) throw new AutopilotMigrationMissingError();
    throw new Error(`Could not update the mission: ${error?.message ?? "no row returned"}`);
  }
  if (input.action === "resume") {
    // A human pressing Retry after fixing billing/auth (or a cooldown pause)
    // starts a fresh bounded budget; otherwise the next nap would re-pause.
    await client
      .from("autopilot_missions")
      .update({ consecutive_failures: 0, last_error: null } as never)
      .eq("owner_id", input.ownerId)
      .eq("id", input.missionId);
  }
  if (input.action === "stop") {
    // Release in-flight rows so a resume never double-processes them.
    await client
      .from("autopilot_mission_items")
      .update({ status: "skipped", processing_started_at: null, updated_at: nowIso } as never)
      .eq("mission_id", input.missionId)
      .eq("owner_id", input.ownerId)
      .eq("status", "processing");
  }
  return (await deriveForMission(mapMission(data as Record<string, unknown>)))!;
}

/** Minimal client shape the claim needs, so the binding is testable. */
export interface AutopilotRpcClient {
  rpc: (name: string, args: Record<string, unknown>) => Promise<{
    data: unknown;
    error: { message: string } | null;
  }>;
}

/**
 * Claim up to three queued items.
 *
 * `rpc` is invoked through the client, never detached into a local variable:
 * supabase-js implements it as `this.rest.rpc(...)`, so a detached call loses
 * `this` and throws "Cannot read properties of undefined (reading 'rest')" —
 * which froze every mission at 0 of N. The method is bound for the same reason.
 */
export async function claimItemsWithClient(
  client: AutopilotRpcClient,
  missionId: string,
  limit = 2,
): Promise<AutopilotMissionItem[]> {
  const rpc = client.rpc.bind(client);
  const { data, error } = await rpc("claim_autopilot_items", {
    p_mission_id: missionId,
    p_limit: Math.max(1, Math.min(Math.round(limit), 3)),
    p_now: new Date().toISOString(),
  });
  if (error) {
    if (MIGRATION_MISSING.test(error.message)) throw new AutopilotMigrationMissingError();
    throw new Error(`Could not claim mission items: ${error.message}`);
  }
  return ((data ?? []) as Record<string, unknown>[]).map(mapItem);
}

/** Queued items for the deterministic greeting sweep (no claim needed:
 * repair is idempotent and promote updates are owner/status scoped). */
export async function listQueuedAutopilotItems(
  missionId: string,
  limit = 24,
): Promise<AutopilotMissionItem[]> {
  const client = requireClient();
  const { data, error } = await client
    .from("autopilot_mission_items")
    .select("*")
    .eq("mission_id", missionId)
    .eq("status", "queued")
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error) return [];
  return ((data ?? []) as Record<string, unknown>[]).map(mapItem);
}

export async function claimAutopilotItems(
  missionId: string,
  limit = 2,
): Promise<AutopilotMissionItem[]> {
  return claimItemsWithClient(requireClient() as unknown as AutopilotRpcClient, missionId, limit);
}

export async function updateMission(
  ownerId: string,
  mission: AutopilotMission,
  patch: {
    status?: AutopilotMission["status"];
    pausedUntil?: string | null;
    finishedAt?: string | null;
    lastActivity?: string;
    activity?: { text: string; tone?: "ok" | "warn" | "bad" };
    increment?: Partial<
      Pick<
        AutopilotMission,
        "completed_items" | "auto_repaired_items" | "held_items" | "failed_items"
      >
    >;
    /** Absolute counters derived from item rows (finish reconciliation). */
    counters?: MissionCounters;
    /** Last runtime error, shown inline in the mission bar. */
    lastError?: string | null;
    /** Consecutive fatal tick failures (reset by a clean tick). */
    consecutiveFailures?: number;
  },
): Promise<AutopilotMission | null> {
  const client = requireClient();
  const nowIso = new Date().toISOString();
  // Re-read before writing: concurrent ticks (browser + cron) each hold a
  // snapshot, and writing counters/status/feed from a stale snapshot lost
  // increments and regressed counts (done 4 → 3). Fresh row wins for every
  // field the patch does not explicitly set; counters merge monotonically
  // (max) unless absolute derived counters are supplied at finish.
  const fresh = (await getAutopilotMission(ownerId, mission.id)) ?? mission;
  const intended = {
    completed_items: mission.completed_items + (patch.increment?.completed_items ?? 0),
    auto_repaired_items: mission.auto_repaired_items + (patch.increment?.auto_repaired_items ?? 0),
    held_items: mission.held_items + (patch.increment?.held_items ?? 0),
    failed_items: mission.failed_items + (patch.increment?.failed_items ?? 0),
  };
  const next = patch.counters
    ? {
        completed_items: patch.counters.completed,
        auto_repaired_items: patch.counters.autoRepaired,
        held_items: patch.counters.held,
        failed_items: patch.counters.failed,
      }
    : {
        completed_items: Math.max(fresh.completed_items, intended.completed_items),
        auto_repaired_items: Math.max(fresh.auto_repaired_items, intended.auto_repaired_items),
        held_items: Math.max(fresh.held_items, intended.held_items),
        failed_items: Math.max(fresh.failed_items, intended.failed_items),
      };
  const activityFeed = patch.activity
    ? pushActivity(fresh.activity_feed, { at: nowIso, text: patch.activity.text, tone: patch.activity.tone })
    : fresh.activity_feed;

  const values: Record<string, unknown> = {
    status: patch.status ?? fresh.status,
    paused_until: patch.pausedUntil === undefined ? fresh.paused_until : patch.pausedUntil,
    finished_at: patch.finishedAt === undefined ? fresh.finished_at : patch.finishedAt,
    completed_items: next.completed_items,
    auto_repaired_items: next.auto_repaired_items,
    held_items: next.held_items,
    failed_items: next.failed_items,
    last_activity_log: patch.lastActivity ?? patch.activity?.text ?? fresh.last_activity_log,
    activity_feed: activityFeed,
    updated_at: nowIso,
  };
  if (patch.counters && patch.counters.total > 0) values.total_items = patch.counters.total;
  if (patch.lastError !== undefined) values.last_error = patch.lastError;
  if (patch.consecutiveFailures !== undefined) values.consecutive_failures = patch.consecutiveFailures;

  const save = (payload: Record<string, unknown>) =>
    client
      .from("autopilot_missions")
      .update(payload as never)
      .eq("owner_id", ownerId)
      .eq("id", mission.id)
      .select("*")
      .single();

  let { data, error } = await save(values);
  if (error && (patch.lastError !== undefined || patch.consecutiveFailures !== undefined)) {
    // Databases without the failure columns still need a mission that stops, so
    // the patch is retried with only the columns that have always existed.
    const fallback = { ...values };
    delete fallback.last_error;
    delete fallback.consecutive_failures;
    ({ data, error } = await save(fallback));
  }
  if (error || !data) return null;
  return deriveForMission(mapMission(data as Record<string, unknown>));
}

/**
 * Count one fatal tick failure and pause the mission on the second in a row.
 * The message is persisted, so the UI can explain itself after a reload.
 */
export async function recordAutopilotFatalError(input: {
  ownerId: string;
  missionId: string;
  error: string;
}): Promise<AutopilotMission | null> {
  const mission = await getAutopilotMission(input.ownerId, input.missionId);
  if (!mission) return null;
  const failures = mission.consecutive_failures + 1;
  const shouldPause = failures >= AUTOPILOT_MAX_FATAL_ERRORS;
  const saved = await updateMission(input.ownerId, mission, {
    ...(shouldPause ? { status: "paused" as const } : {}),
    lastError: input.error,
    consecutiveFailures: failures,
    activity: {
      text: shouldPause
        ? `Paused after ${failures} failed attempts — ${input.error}`
        : `This step failed — ${input.error}. Trying once more.`,
      tone: "bad",
    },
  });
  if (saved && shouldPause && saved.status !== "paused") {
    // The failure columns are not in this database yet, so the streak could not
    // be stored. The crash loop still has to stop: pause with the columns that
    // have always existed and keep the reason in the activity feed.
    return updateMission(input.ownerId, saved, {
      status: "paused",
      activity: { text: `Paused after ${failures} failed attempts — ${input.error}`, tone: "bad" },
    });
  }
  return saved;
}

/** A clean tick clears the failure streak so the bar stops shouting. */
export async function clearAutopilotFailures(
  ownerId: string,
  mission: AutopilotMission,
): Promise<void> {
  if (mission.consecutive_failures === 0 && !mission.last_error) return;
  await updateMission(ownerId, mission, { consecutiveFailures: 0, lastError: null });
}

export async function updateMissionItem(
  ownerId: string,
  itemId: string,
  patch: {
    status?: AutopilotItemStatus;
    step?: AutopilotStep | null;
    attempts?: number;
    repairAttempts?: number;
    nextRetryAt?: string | null;
    processingStartedAt?: string | null;
    lastError?: string | null;
    outcome?: string | null;
  },
): Promise<void> {
  const client = requireClient();
  const { error } = await client
    .from("autopilot_mission_items")
    .update({
      ...(patch.status ? { status: patch.status } : {}),
      ...(patch.step !== undefined ? { current_step: patch.step } : {}),
      ...(patch.attempts !== undefined ? { attempts: patch.attempts } : {}),
      ...(patch.repairAttempts !== undefined ? { repair_attempts: patch.repairAttempts } : {}),
      ...(patch.nextRetryAt !== undefined ? { next_retry_at: patch.nextRetryAt } : {}),
      ...(patch.processingStartedAt !== undefined ? { processing_started_at: patch.processingStartedAt } : {}),
      ...(patch.lastError !== undefined ? { last_error: patch.lastError } : {}),
      ...(patch.outcome !== undefined ? { outcome_summary: patch.outcome } : {}),
      updated_at: new Date().toISOString(),
    } as never)
    .eq("owner_id", ownerId)
    .eq("id", itemId);
  // A silently dropped attempts/status write is how a bounded retry becomes
  // an infinite loop, so persistence failures must surface to the tick.
  if (error) throw new Error(`Could not save mission item state: ${error.message}`);
}

/** Driver heartbeat: touch updated_at only, never rewrite counters. */
export async function heartbeatAutopilotMission(ownerId: string, missionId: string): Promise<void> {
  const client = requireClient();
  await client
    .from("autopilot_missions")
    .update({ updated_at: new Date().toISOString() } as never)
    .eq("owner_id", ownerId)
    .eq("id", missionId);
}

/** Every mission the cron driver may work on, newest first. */
export async function listRunnableMissions(limit = 5): Promise<AutopilotMission[]> {
  const client = requireClient();
  const { data, error } = await client
    .from("autopilot_missions")
    .select("*")
    .in("status", ["running", "cooling_down"])
    .order("updated_at", { ascending: true })
    .limit(Math.max(1, Math.min(limit, 20)));
  if (error) {
    if (MIGRATION_MISSING.test(error.message)) return [];
    throw new Error(`Could not read missions: ${error.message}`);
  }
  return deriveForMissions(((data ?? []) as Record<string, unknown>[]).map(mapMission));
}

export async function getAutopilotMissionById(missionId: string): Promise<AutopilotMission | null> {
  const client = requireClient();
  const { data, error } = await client
    .from("autopilot_missions")
    .select("*")
    .eq("id", missionId)
    .maybeSingle();
  if (error || !data) return null;
  return deriveForMission(mapMission(data as Record<string, unknown>));
}

/** Put a claimed item back in line (rate limits, crashes, tick budget). */
export async function requeueAutopilotItem(
  ownerId: string,
  itemId: string,
  options: { nextRetryAt?: string | null; error?: string | null } = {},
): Promise<void> {
  await updateMissionItem(ownerId, itemId, {
    status: "queued",
    processingStartedAt: null,
    nextRetryAt: options.nextRetryAt === undefined ? null : options.nextRetryAt,
    lastError: options.error === undefined ? null : options.error,
    step: null,
  });
}

/**
 * Remaining work for one mission: every non-terminal item (queued incl.
 * research_done/cooling waits, processing, unknown statuses). Completion
 * must use this — counting only queued+processing let missions finish
 * with items in other states uncounted.
 */
export async function countRemainingItems(missionId: string): Promise<number> {
  const counters = await countMissionCounters(missionId);
  return counters.remaining;
}
