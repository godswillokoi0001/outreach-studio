/**
 * Autopilot step worker: one short, self-healing tick.
 *
 * Every tick claims at most three durable items, finishes inside the serverless
 * budget, and writes its result before returning. A crash, a rate limit, or a
 * Gatekeeper rejection only affects the email in hand — the mission keeps its
 * place and the next tick (browser or cron) continues.
 */

import { supabaseServer } from "../supabase-server";
import type { Lead } from "../types";
import { ensureFreshResearchForDraft, researchNeedsDeepRefresh } from "../research";
import {
  applyRewriteItemAction,
  rewriteEmailsForOperator,
} from "../email-rewrite-server";
import { scheduleEmailsForBestWindows } from "../scheduler-server";
import {
  applyGatekeeperFixes,
  inspectGatekeeperBatch,
  repairGreetingBlockersBeforeApproval,
  type ApplyGatekeeperFixesResult,
  type GatekeeperBatchResult,
} from "../gatekeeper/server";
import {
  AUTOPILOT_MAX_ATTEMPTS,
  AUTOPILOT_MAX_COOLDOWN_CYCLES,
  AUTOPILOT_MAX_REPAIRS,
  autopilotCooldownDecision,
  autopilotLeadLabel,
  autopilotRetryDecision,
  classifyAutopilotFailure,
  coolingDownUntilIso,
  describeMissionFinish,
  missionIsActive,
  retryAfterMsFrom,
} from "./plan";
import {
  claimAutopilotItems,
  countMissionCounters,
  getAutopilotMission,
  getAutopilotMissionById,
  heartbeatAutopilotMission,
  listQueuedAutopilotItems,
  listAutopilotMissions,
  listRunnableMissions,
  requeueAutopilotItem,
  updateMission,
  updateMissionItem,
} from "./queue";
import type {
  AutopilotMission,
  AutopilotMissionItem,
  AutopilotTickResult,
} from "./types";

/**
 * One tick stays under the 60s serverless ceiling. The old 22s budget was
 * smaller than a single forced deep-research refresh (25s) inside the
 * rewrite stage, so every attempt timed out, retried identically, and the
 * mission sat at 0 of N. Research is now its own stage (see below).
 */
const TICK_BUDGET_MS = 48_000;
const MIN_ITEM_BUDGET_MS = 12_000;

class StageTimeoutError extends Error {
  status = 504;
  retryable = true;
  constructor(stage: string, ms: number) {
    super(`${stage} took longer than ${Math.round(ms / 1000)}s.`);
    this.name = "StageTimeoutError";
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, stage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new StageTimeoutError(stage, ms)), Math.max(1, ms));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function labelFor(lead: Lead | null, fallbackId: string | null): string {
  // Never surface a raw lead id or a source placeholder ("Verified Google
  // listing") as a prospect name in the activity feed.
  void fallbackId;
  return autopilotLeadLabel(lead);
}

function firstReason(reasons: string[] | undefined): string {
  const reason = (reasons ?? []).filter(Boolean)[0];
  return reason ? reason : "The Gatekeeper still found a problem after two repairs.";
}

type ItemOutcome =
  | { kind: "completed"; repaired: boolean; summary: string }
  | { kind: "held"; summary: string; error: string }
  | { kind: "deferred"; summary: string }
  | { kind: "billing_auth"; error: string }
  | { kind: "rate_limited"; error: string }
  | { kind: "transient"; error: string };

interface TickContext {
  ownerId: string;
  leads: Map<string, Lead>;
}

/** Research-only missions stop after saving verified live research. */
async function runResearchOnly(
  item: AutopilotMissionItem,
  ctx: TickContext,
  budgetMs: number,
): Promise<ItemOutcome> {
  const lead = item.lead_id ? ctx.leads.get(item.lead_id) ?? null : null;
  if (!lead) {
    return { kind: "held", summary: "Held — the prospect record is missing.", error: "Lead record missing." };
  }
  if (!lead.email?.trim()) {
    return { kind: "held", summary: "Held — no email address on file.", error: "Missing email address" };
  }
  await updateMissionItem(ctx.ownerId, item.id, { step: "research" });
  if (!researchNeedsDeepRefresh(lead)) {
    return {
      kind: "completed",
      repaired: false,
      summary: `Research already fresh for ${labelFor(lead, item.lead_id)}.`,
    };
  }
  const enriched = await withTimeout(
    ensureFreshResearchForDraft(ctx.ownerId, lead),
    budgetMs,
    "Research",
  );
  ctx.leads.set(lead.id, enriched);
  if (researchNeedsDeepRefresh(enriched)) {
    return {
      kind: "held",
      summary: `Held — ${labelFor(lead, item.lead_id)}'s site could not be verified.`,
      error: "Research could not be verified from the live site.",
    };
  }
  return {
    kind: "completed",
    repaired: false,
    summary: `Research saved for ${labelFor(lead, item.lead_id)}.`,
  };
}

/** Rewrite → Gatekeeper → self-repair → promote, exactly like a careful user. */
async function runRewriteMission(
  item: AutopilotMissionItem,
  mission: AutopilotMission,
  ctx: TickContext,
  budgetMs: number,
): Promise<ItemOutcome> {
  if (!item.message_id) {
    return { kind: "held", summary: "Held — the email no longer exists.", error: "Message record missing." };
  }
  const lead = item.lead_id ? ctx.leads.get(item.lead_id) ?? null : null;
  const name = labelFor(lead, item.lead_id);
  const intent = mission.goal === "full_to_scheduled" ? "schedule" : "send";
  const deadline = Date.now() + budgetMs;
  const remaining = () => Math.max(1_000, deadline - Date.now());

  // 0) Deterministic greeting repair BEFORE research/rewrite AI: a
  //    greeting-only blocker is repaired to "Hello team,", Gatekeeper-passed
  //    and hash-pinned here, then promoted/scheduled below with no research
  //    refresh and no rewrite call. Anything else falls through to the
  //    normal mission stages untouched.
  await updateMissionItem(ctx.ownerId, item.id, { step: "gatekeeper" });
  const greetingRepair = await withTimeout(
    repairGreetingBlockersBeforeApproval({ ownerId: ctx.ownerId, messageIds: [item.message_id] }),
    remaining(),
    "Greeting repair",
  ).catch(() => null);
  if (greetingRepair?.held.length && !greetingRepair.ready.includes(item.message_id)) {
    const reason = greetingRepair.held[0].reasons[0] ?? "Recipient email could not be verified.";
    return { kind: "held", summary: `Held — ${name}: ${reason}`, error: reason };
  }
  const greetingPassed = Boolean(greetingRepair?.ready.includes(item.message_id));
  let inspection: GatekeeperBatchResult | null = greetingPassed
    ? {
        passed: [
          {
            messageId: item.message_id,
            status: "passed",
            report: {
              checkedAt: new Date().toISOString(),
              passed: true,
              outcome: "pass",
              score: 100,
              checks: [],
              reasons: [],
              fixable: "auto_fixable",
              verifiedContentHash: greetingRepair?.verifiedHashes[item.message_id],
              verifiedAt: new Date().toISOString(),
            },
          },
        ],
        held: [],
        blocked: [],
      }
    : null;
  let repaired = greetingPassed;
  let heldReasons: string[] = [];
  if (!inspection) {
    // 1) Research is its own tick stage. Deep research alone can take ~25s;
    //    forcing it inside the rewrite stage blew the tick budget on every
    //    attempt, so the same lead hiccuped forever and nothing progressed.
    if (lead && item.current_step !== "research_done" && researchNeedsDeepRefresh(lead)) {
      await updateMissionItem(ctx.ownerId, item.id, { step: "research" });
      const enriched = await withTimeout(
        ensureFreshResearchForDraft(ctx.ownerId, lead, { forceRefresh: true }),
        remaining(),
        "Research",
      );
      ctx.leads.set(lead.id, enriched);
      // Even if the refresh came back thin, move on: the Gatekeeper decides
      // held vs passed on the evidence that exists. Re-researching the same
      // lead every tick is the loop we are fixing.
      return {
        kind: "deferred",
        summary: `Research checked for ${name} — rewriting next.`,
      };
    }

    // 2) Rewrite from the research already on file (no second forced refresh).
    await updateMissionItem(ctx.ownerId, item.id, { step: "rewrite" });
    const rewrite = await withTimeout(
      rewriteEmailsForOperator({
        ownerId: ctx.ownerId,
        messageIds: [item.message_id],
        skipResearchRefresh: true,
        deadlineMs: deadline,
      }),
      remaining(),
      "Rewrite",
    );
    const rewritten = rewrite.items[0];
    if (!rewritten || !rewritten.ok) {
      const error = rewritten?.error ?? "The rewrite engine could not draft this email.";
      const failure = classifyAutopilotFailure(error);
      if (failure.kind === "billing_auth") return { kind: "billing_auth", error };
      if (failure.kind === "rate_limited") return { kind: "rate_limited", error };
      if (failure.kind === "human_blocker") {
        return { kind: "held", summary: `Held — ${name}: ${error.toLowerCase()}.`, error };
      }
      return { kind: "transient", error };
    }

    // 2) Save the verified draft onto the message before inspecting it.
    await withTimeout(
      applyRewriteItemAction({ ownerId: ctx.ownerId, action: "accept", messageId: item.message_id }),
      remaining(),
      "Saving the draft",
    );

    // 3) Gatekeeper audit.
    await updateMissionItem(ctx.ownerId, item.id, { step: "gatekeeper" });
      inspection = await withTimeout(
      inspectGatekeeperBatch({ ownerId: ctx.ownerId, messageIds: [item.message_id], intent }),
      remaining(),
      "Gatekeeper",
    );
      repaired = false;
    const blockedInspection = inspection.blocked ?? [];
    const failingEntries = [...inspection.held, ...blockedInspection];
      heldReasons =
      (failingEntries[0]?.report.reasons?.length
        ? failingEntries[0].report.reasons
        : failingEntries[0]?.report.checks
            .filter((check) => !check.passed)
            .map((check) => check.reason)
            .filter((reason): reason is string => Boolean(reason))) ?? [];

    // 4) Autonomous self-repair loop (deterministic fix, then a fresh rewrite
    //    that quotes the Gatekeeper's own feedback).
    const maxRepairs = Math.max(
      0,
      Math.min(mission.config?.autoRepairAttempts ?? AUTOPILOT_MAX_REPAIRS, AUTOPILOT_MAX_REPAIRS),
    );
    for (let attempt = 1; attempt <= maxRepairs && (inspection.held.length > 0 || (inspection.blocked ?? []).length > 0); attempt += 1) {
      await updateMissionItem(ctx.ownerId, item.id, { step: "auto_repair", repairAttempts: attempt });
      if (attempt === 1) {
        const fix: ApplyGatekeeperFixesResult = await withTimeout(
          applyGatekeeperFixes({ ownerId: ctx.ownerId, messageIds: [item.message_id], intent }),
          remaining(),
          "Auto-repair",
        );
        if (fix.ready.includes(item.message_id)) {
          repaired = true;
          inspection = { passed: inspection.held, held: [], blocked: [] };
          break;
        }
        heldReasons = fix.held[0]?.reasons?.length ? fix.held[0].reasons : heldReasons;
        continue;
      }
      const feedback = heldReasons.slice(0, 4).join("; ");
      const retry = await withTimeout(
        rewriteEmailsForOperator({
          ownerId: ctx.ownerId,
          messageIds: [item.message_id],
          instruction: `Gatekeeper feedback to fix exactly, without inventing anything: ${feedback}`,
          skipResearchRefresh: true,
          deadlineMs: deadline,
        }),
        remaining(),
        "Rewrite",
      );
      if (!retry.items[0]?.ok) {
        heldReasons = [retry.items[0]?.error ?? "The rewrite engine could not repair this email."];
        continue;
      }
      await withTimeout(
      applyRewriteItemAction({ ownerId: ctx.ownerId, action: "accept", messageId: item.message_id }),
      remaining(),
      "Saving the draft",
    );
      inspection = await withTimeout(
        inspectGatekeeperBatch({ ownerId: ctx.ownerId, messageIds: [item.message_id], intent }),
        remaining(),
        "Gatekeeper",
      );
      if (inspection.passed.length > 0) {
        repaired = true;
        break;
      }
      heldReasons =
        inspection.held[0]?.report.checks
          .filter((check) => !check.passed)
          .map((check) => check.reason)
          .filter((reason): reason is string => Boolean(reason)) ?? heldReasons;
    }

  }

  // 5) Strict zero-bypass: never promote, send or schedule a failing email.
  if (!inspection || inspection.held.length > 0 || (inspection.blocked ?? []).length > 0 || inspection.passed.length === 0) {
    const reason = firstReason(heldReasons);
    return {
      kind: "held",
      summary: `Held — ${name}: ${reason}`,
      error: reason,
    };
  }

  // 6) Promote only what passed.
  await updateMissionItem(ctx.ownerId, item.id, { step: "promote" });
  const client = supabaseServer;
  if (!client) throw new Error("The workspace database is not configured.");
  const nowIso = new Date().toISOString();

  if (mission.goal === "research_and_rewrite") {
    const { error } = await client
      .from("messages")
      .update({ status: "pending_approval", updated_at: nowIso } as never)
      .eq("owner_id", ctx.ownerId)
      .eq("id", item.message_id);
    if (error) throw new Error(`Could not save the draft: ${error.message}`);
    return {
      kind: "completed",
      repaired,
      summary: repaired
        ? `Auto-repaired ${name} — passed Gatekeeper, waiting in Awaiting approval.`
        : `${name} passed Gatekeeper — waiting in Awaiting approval.`,
    };
  }

  const { error: approveError } = await client
    .from("messages")
    .update({ status: "approved", approved_at: nowIso, updated_at: nowIso } as never)
    .eq("owner_id", ctx.ownerId)
    .eq("id", item.message_id);
  if (approveError) throw new Error(`Could not approve the email: ${approveError.message}`);

  if (mission.goal === "full_to_approved") {
    return {
      kind: "completed",
      repaired,
      summary: repaired
        ? `Auto-repaired ${name} — passed Gatekeeper and moved to Approved.`
        : `${name} passed Gatekeeper and moved to Approved.`,
    };
  }

  const schedule = await withTimeout(
    scheduleEmailsForBestWindows(ctx.ownerId, { messageIds: [item.message_id], statuses: ["approved"] }),
    remaining(),
    "Scheduling",
  );
  if (schedule.scheduled < 1) {
    return {
      kind: "held",
      summary: `Approved ${name}, but it could not be scheduled yet: ${schedule.info}`,
      error: schedule.info,
    };
  }
  return {
    kind: "completed",
    repaired,
    summary: repaired
      ? `Auto-repaired ${name} — passed Gatekeeper and scheduled.`
      : `${name} passed Gatekeeper and scheduled.`,
  };
}

/** Promote a Gatekeeper-passed (hash-pinned) email per mission goal. */
async function promotePassed(
  item: AutopilotMissionItem,
  mission: AutopilotMission,
  ownerId: string,
  name: string,
): Promise<ItemOutcome> {
  const client = supabaseServer;
  if (!client || !item.message_id) throw new Error("The workspace database is not configured.");
  const nowIso = new Date().toISOString();
  if (mission.goal === "research_and_rewrite") {
    const { error } = await client.from("messages")
      .update({ status: "pending_approval", updated_at: nowIso } as never)
      .eq("owner_id", ownerId).eq("id", item.message_id);
    if (error) throw new Error(`Could not save the draft: ${error.message}`);
    return { kind: "completed", repaired: true, summary: `Auto-repaired ${name} — passed Gatekeeper, waiting in Awaiting approval.` };
  }
  const { error: approveError } = await client.from("messages")
    .update({ status: "approved", approved_at: nowIso, updated_at: nowIso } as never)
    .eq("owner_id", ownerId).eq("id", item.message_id)
    .eq("gatekeeper_status", "passed");
  if (approveError) throw new Error(`Could not approve the email: ${approveError.message}`);
  if (mission.goal === "full_to_approved") {
    return { kind: "completed", repaired: true, summary: `Auto-repaired ${name} — passed Gatekeeper and moved to Approved.` };
  }
  const schedule = await scheduleEmailsForBestWindows(ownerId, {
    messageIds: [item.message_id], statuses: ["approved"],
  });
  if (schedule.scheduled < 1) {
    return { kind: "held", summary: `Approved ${name}, but it could not be scheduled yet: ${schedule.info}`, error: schedule.info };
  }
  return { kind: "completed", repaired: true, summary: `Auto-repaired ${name} — passed Gatekeeper and scheduled.` };
}

/**
 * Deterministic greeting sweep over queued items BEFORE any AI stage and
 * even while providers cool down: greeting-only blockers are repaired to
 * "Hello team,", Gatekeeper-passed and promoted with zero AI calls, so a
 * provider outage can never stall the whole mission at 0 of N again.
 * Items with other blockers stay queued for research/rewrite.
 */
async function deterministicGreetingSweep(
  mission: AutopilotMission,
): Promise<{ mission: AutopilotMission; completed: number; held: number }> {
  let current = mission;
  let completed = 0;
  let held = 0;
  if (mission.goal === "research_only" || !supabaseServer) return { mission: current, completed, held };
  const queued = await listQueuedAutopilotItems(mission.id, 24).catch(() => []);
  const withMessage = queued.filter((item) => item.message_id);
  if (withMessage.length === 0) return { mission: current, completed, held };
  const repair = await repairGreetingBlockersBeforeApproval({
    ownerId: mission.owner_id,
    messageIds: withMessage.map((item) => item.message_id as string),
  }).catch(() => null);
  if (!repair || (repair.ready.length === 0 && repair.held.length === 0)) {
    return { mission: current, completed, held };
  }
  const leadIds = Array.from(new Set(withMessage.map((i) => i.lead_id).filter(Boolean))) as string[];
  const { data: leadRows } = leadIds.length
    ? await supabaseServer.from("leads").select("*").eq("owner_id", mission.owner_id).in("id", leadIds)
    : { data: [] as unknown[] };
  const leads = new Map(((leadRows ?? []) as Record<string, unknown>[]).map((row) => [String(row.id ?? ""), row as unknown as Lead] as const));
  for (const item of withMessage) {
    const name = labelFor(item.lead_id ? leads.get(item.lead_id) ?? null : null, item.lead_id);
    if (repair.ready.includes(item.message_id as string)) {
      const outcome = await promotePassed(item, current, mission.owner_id, name).catch(
        (error): ItemOutcome => ({ kind: "held", summary: `Held — ${name}: ${error instanceof Error ? error.message : String(error)}`, error: String(error) }),
      );
      if (outcome.kind === "completed") {
        completed += 1;
        await updateMissionItem(mission.owner_id, item.id, {
          status: "completed", processingStartedAt: null, lastError: null,
          outcome: outcome.summary, step: null, repairAttempts: 1,
        });
        const next = await updateMission(mission.owner_id, current, {
          increment: { completed_items: 1, auto_repaired_items: 1 },
          consecutiveFailures: 0, lastError: null,
          activity: { text: outcome.summary, tone: "ok" },
        });
        if (next) current = next;
      } else if (outcome.kind === "held") {
        held += 1;
        await updateMissionItem(mission.owner_id, item.id, {
          status: "held", processingStartedAt: null, lastError: outcome.error,
          outcome: outcome.summary, step: null,
        });
        const next = await updateMission(mission.owner_id, current, {
          increment: { held_items: 1 },
          activity: { text: outcome.summary, tone: "warn" },
        });
        if (next) current = next;
      }
    } else {
      const heldEntry = repair.held.find((entry) => entry.id === item.message_id);
      if (heldEntry) {
        held += 1;
        const reason = heldEntry.reasons[0] ?? "Recipient email could not be verified.";
        await updateMissionItem(mission.owner_id, item.id, {
          status: "held", processingStartedAt: null, lastError: reason,
          outcome: `Held — ${name}: ${reason}`, step: null,
        });
        const next = await updateMission(mission.owner_id, current, {
          increment: { held_items: 1 },
          activity: { text: `Held — ${name}: ${reason}`, tone: "warn" },
        });
        if (next) current = next;
      }
    }
  }
  return { mission: current, completed, held };
}

async function releaseUnprocessed(ownerId: string, items: AutopilotMissionItem[]): Promise<void> {
  for (const item of items) {
    await requeueAutopilotItem(ownerId, item.id, {
      error: "Returned to the queue after this tick's time budget.",
    });
  }
}

/**
 * Finish only when every item is terminal, with counters derived from the
 * item rows at that moment. Returns the finished mission, or null when work
 * remains (queued incl. research_done/cooling, processing, unknown states).
 * This is the reconciliation point: stored counters are overwritten with
 * the derived truth, so final parts always sum to the total.
 */
async function maybeFinishMission(
  ownerId: string,
  mission: AutopilotMission,
): Promise<AutopilotMission | null> {
  const counters = await countMissionCounters(mission.id);
  if (!counters.allTerminal) return null;
  const finished = await updateMission(ownerId, mission, {
    status: "completed",
    finishedAt: new Date().toISOString(),
    counters,
    lastError: null,
    activity: { text: describeMissionFinish(counters), tone: "ok" },
  });
  return finished ?? mission;
}

/**
 * Work one mission (or the oldest runnable mission for the cron driver) for one
 * short tick. Returns a readable summary either way — it never throws for a
 * single bad lead.
 */
export async function processAutopilotTick(input: {
  missionId?: string;
  ownerId?: string;
  maxItems?: number;
}): Promise<AutopilotTickResult> {
  const empty: AutopilotTickResult = {
    ok: true,
    missions: [],
    processed: 0,
    completed: 0,
    held: 0,
    failed: 0,
    autoRepaired: 0,
    coolingDown: false,
    message: "Nothing to do right now.",
  };
  if (!supabaseServer) {
    return { ...empty, ok: false, message: "The workspace database is not configured." };
  }

  let mission: AutopilotMission | null = null;
  if (input.missionId) {
    mission = input.ownerId
      ? await getAutopilotMission(input.ownerId, input.missionId)
      : await getAutopilotMissionById(input.missionId);
  } else if (input.ownerId) {
    const missions = await listAutopilotMissions(input.ownerId, 10);
    mission = missions.find((candidate) => missionIsActive(candidate.status)) ?? null;
  } else {
    const missions = await listRunnableMissions(3);
    mission =
      missions.find((candidate) => candidate.status === "running") ??
      missions.find((candidate) => candidate.status === "cooling_down") ??
      null;
  }

  if (!mission) {
    return { ...empty, message: "No running mission — start one to begin." };
  }
  if (!missionIsActive(mission.status)) {
    return { ...empty, missions: [mission.id], message: `${mission.title} is not running.` };
  }

  const ownerId = mission.owner_id;
  const now = Date.now();

  // Deterministic greeting sweep first — including during provider
  // cooldown, which previously returned before any item could progress.
  const sweep = await deterministicGreetingSweep(mission).catch(() => null);
  if (sweep) mission = sweep.mission;
  const sweepDone = sweep ? sweep.completed + sweep.held : 0;

  // Wake up from a rate-limit nap when its window has passed.
  if (mission.status === "cooling_down") {
    const until = mission.paused_until ? Date.parse(mission.paused_until) : 0;
    if (Number.isFinite(until) && until > now) {
      // Heartbeat: the UI distinguishes "cooling down, driver alive" from
      // "waiting for the scheduler" by mission.updated_at.
      await heartbeatAutopilotMission(ownerId, mission.id);
      const finishedSweep = sweepDone > 0 ? await maybeFinishMission(ownerId, mission) : null;
      return {
        ...empty,
        missions: [mission.id],
        processed: sweepDone,
        completed: sweep?.completed ?? 0,
        held: sweep?.held ?? 0,
        autoRepaired: sweep?.completed ?? 0,
        coolingDown: !finishedSweep,
        message: finishedSweep
          ? finishedSweep.last_activity_log ?? "Mission complete."
          : sweepDone > 0
            ? `${sweepDone} greeting-blocked email(s) fixed without AI; the rest resume when providers recover.`
            : "AI providers are cooling down — this mission resumes automatically.",
      };
    }
    const resumed = await updateMission(ownerId, mission, {
      status: "running",
      pausedUntil: null,
      activity: { text: "Providers recovered — back to work.", tone: "ok" },
    });
    if (resumed) mission = resumed;
  }

  const startedAt = Date.now();
  const maxItems = Math.max(1, Math.min(Math.round(input.maxItems ?? 2), 3));
  const claimed = await claimAutopilotItems(mission.id, maxItems);
  if (claimed.length === 0) {
    const done = await maybeFinishMission(ownerId, mission);
    if (done) {
      return {
        ...empty,
        missions: [mission.id],
        message: done.last_activity_log ?? "Mission complete.",
      };
    }
    // Heartbeat while waiting for a retry window, so a live driver never
    // looks like a dead scheduler (and a dead one is honestly labelled).
    await heartbeatAutopilotMission(ownerId, mission.id);
    return { ...empty, missions: [mission.id], message: "Waiting for the next scheduled retry." };
  }

  // Only the claimed items' leads — loading every lead the owner has was
  // part of why ticks were slow enough to time out.
  const claimedLeadIds = Array.from(
    new Set(claimed.map((item) => item.lead_id).filter((id): id is string => Boolean(id))),
  );
  const { data: leadRows } = claimedLeadIds.length
    ? await supabaseServer.from("leads").select("*").eq("owner_id", ownerId).in("id", claimedLeadIds)
    : { data: [] as unknown[] };
  const ctx: TickContext = {
    ownerId,
    leads: new Map(
      ((leadRows ?? []) as Record<string, unknown>[]).map((row) => {
        const lead = { ...(row as unknown as Lead), id: String(row.id ?? "") };
        return [lead.id, lead] as const;
      }),
    ),
  };

  const result: AutopilotTickResult = {
    ...empty,
    missions: [mission.id],
    message: "",
    processed: 0,
  };

  const nameOf = (item: AutopilotMissionItem) =>
    labelFor(item.lead_id ? ctx.leads.get(item.lead_id) ?? null : null, item.lead_id);
  const keepStep = (item: AutopilotMissionItem) =>
    item.current_step === "research_done" ? ("research_done" as const) : null;

  /** Provider capacity: bounded naps, then an honest pause with the reason. */
  const handleRateLimited = async (
    item: AutopilotMissionItem,
    error: string,
    retryAfterMs: number | null,
    rest: AutopilotMissionItem[],
  ): Promise<AutopilotTickResult> => {
    await requeueAutopilotItem(ownerId, item.id, { error });
    if (rest.length > 0) await releaseUnprocessed(ownerId, rest);
    const naps = mission!.consecutive_failures + 1;
    if (autopilotCooldownDecision(naps).pause) {
      const paused = await updateMission(ownerId, mission!, {
        status: "paused",
        pausedUntil: null,
        lastError: error,
        consecutiveFailures: naps,
        activity: {
          text: `Paused after ${naps} provider cooldowns — ${error}. Fix the provider account or wait, then press Retry.`,
          tone: "bad",
        },
      });
      if (paused) mission = paused;
      result.paused = true;
      result.message = `Paused after ${naps} provider cooldowns — ${error}`;
      return result;
    }
    const pausedUntil = coolingDownUntilIso(retryAfterMs, Date.now());
    const cached = await updateMission(ownerId, mission!, {
      status: "cooling_down",
      pausedUntil,
      lastError: error,
      consecutiveFailures: naps,
      activity: {
        text: `AI providers cooling down (${naps}/${AUTOPILOT_MAX_COOLDOWN_CYCLES}) — ${error}`,
        tone: "warn",
      },
    });
    if (cached) mission = cached;
    result.coolingDown = true;
    result.message = "AI providers are cooling down — the mission resumes automatically.";
    return result;
  };

  /** Billing/auth wall: pause once with the real reason; never retry blindly. */
  const handleBillingAuth = async (
    item: AutopilotMissionItem,
    error: string,
    rest: AutopilotMissionItem[],
  ): Promise<AutopilotTickResult> => {
    await requeueAutopilotItem(ownerId, item.id, { error });
    if (rest.length > 0) await releaseUnprocessed(ownerId, rest);
    const paused = await updateMission(ownerId, mission!, {
      status: "paused",
      pausedUntil: null,
      lastError: error,
      activity: {
        text: `Paused — AI billing/auth needs attention: ${error}. Fix the provider account, then press Retry.`,
        tone: "bad",
      },
    });
    if (paused) mission = paused;
    result.paused = true;
    result.message = `Paused — AI billing/auth needs attention: ${error}`;
    return result;
  };

  let remainingClaimed = [...claimed];
  for (let index = 0; index < claimed.length; index += 1) {
    const item = claimed[index];
    const budgetMs = TICK_BUDGET_MS - (Date.now() - startedAt);
    if (budgetMs < MIN_ITEM_BUDGET_MS) {
      await releaseUnprocessed(ownerId, claimed.slice(index));
      remainingClaimed = [];
      break;
    }
    remainingClaimed = claimed.slice(index + 1);

    // Terminal guard: an item already at the cap (e.g. stale-lock recoveries
    // counted by the claim function) is set aside, never processed again,
    // and the rest of the queue continues without it.
    if (item.attempts >= AUTOPILOT_MAX_ATTEMPTS) {
      const reason = item.last_error ?? "Repeated worker interruptions.";
      await updateMissionItem(ownerId, item.id, {
        status: "failed",
        processingStartedAt: null,
        outcome: `Set aside after ${item.attempts} tries — ${reason}`,
        step: null,
      });
      const next = await updateMission(ownerId, mission, {
        increment: { failed_items: 1 },
        activity: { text: `Set aside ${nameOf(item)} after ${item.attempts} tries — ${reason}`, tone: "bad" },
      });
      if (next) mission = next;
      result.failed += 1;
      result.processed += 1;
      continue;
    }

    await updateMissionItem(ownerId, item.id, { processingStartedAt: new Date().toISOString(), lastError: null });

    try {
      const outcome =
        mission.goal === "research_only"
          ? await runResearchOnly(item, ctx, budgetMs)
          : await runRewriteMission(item, mission, ctx, budgetMs);

      if (outcome.kind === "rate_limited") {
        return handleRateLimited(item, outcome.error, retryAfterMsFrom(outcome.error), remainingClaimed);
      }
      if (outcome.kind === "billing_auth") {
        return handleBillingAuth(item, outcome.error, remainingClaimed);
      }

      if (outcome.kind === "deferred") {
        // Research stage done; rewrite runs next tick with a full budget.
        await updateMissionItem(ownerId, item.id, {
          status: "queued",
          nextRetryAt: new Date().toISOString(),
          processingStartedAt: null,
          lastError: null,
          step: "research_done",
        });
        const next = await updateMission(ownerId, mission, {
          consecutiveFailures: 0,
          lastError: null,
          activity: { text: outcome.summary, tone: "ok" },
        });
        if (next) mission = next;
        result.processed += 1;
        continue;
      }

      if (outcome.kind === "transient") {
        const attempts = item.attempts + 1;
        const decision = autopilotRetryDecision(attempts, "transient");
        if (!decision.terminal) {
          await updateMissionItem(ownerId, item.id, {
            status: "queued",
            attempts,
            nextRetryAt: decision.nextRetryAt,
            processingStartedAt: null,
            lastError: outcome.error,
            step: keepStep(item),
          });
          const next = await updateMission(ownerId, mission, {
            lastError: outcome.error,
            activity: {
              text: `${nameOf(item)} hit a problem — ${outcome.error} Retrying (${attempts}/${AUTOPILOT_MAX_ATTEMPTS}).`,
              tone: "warn",
            },
          });
          if (next) mission = next;
        } else {
          await updateMissionItem(ownerId, item.id, {
            status: "failed",
            attempts,
            processingStartedAt: null,
            lastError: outcome.error,
            outcome: `Failed after ${attempts} tries — ${outcome.error}`,
            step: null,
          });
          const next = await updateMission(ownerId, mission, {
            increment: { failed_items: 1 },
            lastError: outcome.error,
            activity: { text: `Set aside ${nameOf(item)} after ${attempts} tries — ${outcome.error}`, tone: "bad" },
          });
          if (next) mission = next;
          result.failed += 1;
        }
        result.processed += 1;
        continue;
      }

      if (outcome.kind === "held") {
        await updateMissionItem(ownerId, item.id, {
          status: "held",
          processingStartedAt: null,
          lastError: outcome.error,
          outcome: outcome.summary,
          step: null,
        });
        const next = await updateMission(ownerId, mission, {
          increment: { held_items: 1 },
          consecutiveFailures: 0,
          activity: { text: outcome.summary, tone: "warn" },
        });
        if (next) mission = next;
        result.held += 1;
        result.processed += 1;
        continue;
      }

      await updateMissionItem(ownerId, item.id, {
        status: "completed",
        processingStartedAt: null,
        lastError: null,
        outcome: outcome.summary,
        step: null,
        repairAttempts: outcome.repaired ? 1 : 0,
      });
      const next = await updateMission(ownerId, mission, {
        increment: { completed_items: 1, ...(outcome.repaired ? { auto_repaired_items: 1 } : {}) },
        consecutiveFailures: 0,
        lastError: null,
        activity: { text: outcome.summary, tone: "ok" },
      });
      if (next) mission = next;
      result.completed += 1;
      result.processed += 1;
      if (outcome.repaired) result.autoRepaired += 1;
    } catch (error) {
      const failure = classifyAutopilotFailure(error);
      const message = failure.reason;
      if (failure.kind === "rate_limited") {
        return handleRateLimited(item, message, retryAfterMsFrom(error), remainingClaimed);
      }
      if (failure.kind === "billing_auth") {
        return handleBillingAuth(item, message, remainingClaimed);
      }

      const attempts = item.attempts + 1;
      const decision = autopilotRetryDecision(attempts, failure.kind);
      if (!decision.terminal) {
        await updateMissionItem(ownerId, item.id, {
          status: "queued",
          attempts,
          nextRetryAt: decision.nextRetryAt,
          processingStartedAt: null,
          lastError: message,
          step: keepStep(item),
        });
        const next = await updateMission(ownerId, mission, {
          lastError: message,
          activity: {
            text: `${nameOf(item)} hit a problem — ${message} Retrying (${attempts}/${AUTOPILOT_MAX_ATTEMPTS}).`,
            tone: "warn",
          },
        });
        if (next) mission = next;
      } else if (failure.kind === "human_blocker") {
        await updateMissionItem(ownerId, item.id, {
          status: "held",
          attempts,
          processingStartedAt: null,
          lastError: message,
          outcome: `Held — ${nameOf(item)}: ${message}`,
          step: null,
        });
        const next = await updateMission(ownerId, mission, {
          increment: { held_items: 1 },
          activity: { text: `Held — ${nameOf(item)}: ${message}`, tone: "warn" },
        });
        if (next) mission = next;
        result.held += 1;
      } else {
        await updateMissionItem(ownerId, item.id, {
          status: "failed",
          attempts,
          processingStartedAt: null,
          lastError: message,
          outcome: `Set aside after ${attempts} tries — ${message}`,
          step: null,
        });
        const next = await updateMission(ownerId, mission, {
          increment: { failed_items: 1 },
          lastError: message,
          activity: { text: `Set aside ${nameOf(item)} after ${attempts} tries — ${message}`, tone: "bad" },
        });
        if (next) mission = next;
        result.failed += 1;
      }
      result.processed += 1;
    }
  }

  // Release anything claimed but not reached, so nothing is stuck "processing".
  if (remainingClaimed.length > 0) await releaseUnprocessed(ownerId, remainingClaimed);

  // Completion: only when every item is terminal, counters reconciled
  // from item statuses (never the increment cache).
  const finished = await maybeFinishMission(ownerId, mission);
  if (finished) {
    mission = finished;
    result.message = finished.last_activity_log ?? "Mission complete.";
  } else {
    const counters = await countMissionCounters(mission.id);
    result.message = `${counters.terminal} of ${counters.total} processed · ${counters.remaining} to go.`;
  }

  return result;
}
