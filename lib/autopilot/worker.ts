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
  type ApplyGatekeeperFixesResult,
} from "../gatekeeper/server";
import {
  AUTOPILOT_MAX_ATTEMPTS,
  AUTOPILOT_MAX_REPAIRS,
  coolingDownUntilIso,
  isRateLimitFailure,
  missionIsActive,
  nextRetryIso,
  retryAfterMsFrom,
} from "./plan";
import {
  claimAutopilotItems,
  countRemainingItems,
  getAutopilotMission,
  getAutopilotMissionById,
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

/** One tick stays comfortably under the 30s serverless ceiling. */
const TICK_BUDGET_MS = 22_000;
const MIN_ITEM_BUDGET_MS = 7_000;

class StageTimeoutError extends Error {
  constructor(stage: string, ms: number) {
    super(`${stage} took longer than ${Math.round(ms / 1000)}s.`);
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
  const name = lead?.business?.trim() || lead?.email?.trim() || lead?.website?.trim();
  return name || fallbackId || "this email";
}

function firstReason(reasons: string[] | undefined): string {
  const reason = (reasons ?? []).filter(Boolean)[0];
  return reason ? reason : "The Gatekeeper still found a problem after two repairs.";
}

function isHumanBlocker(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return /missing email|invalid email|suppressed|unsubscrib|contact is/i.test(text);
}

type ItemOutcome =
  | { kind: "completed"; repaired: boolean; summary: string }
  | { kind: "held"; summary: string; error: string }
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
  const remaining = () => Math.max(2_000, deadline - Date.now());

  await updateMissionItem(ctx.ownerId, item.id, { step: "research" });

  // 1) Research + God-Level rewrite, de-anchored from live verified facts.
  await updateMissionItem(ctx.ownerId, item.id, { step: "rewrite" });
  const rewrite = await withTimeout(
    rewriteEmailsForOperator({ ownerId: ctx.ownerId, messageIds: [item.message_id] }),
    remaining(),
    "Rewrite",
  );
  const rewritten = rewrite.items[0];
  if (!rewritten || !rewritten.ok) {
    const error = rewritten?.error ?? "The rewrite engine could not draft this email.";
    if (isRateLimitFailure(error)) return { kind: "rate_limited", error };
    if (isHumanBlocker(error)) {
      return { kind: "held", summary: `Held — ${name}: ${error.toLowerCase()}.`, error };
    }
    return { kind: "transient", error };
  }

  // 2) Save the verified draft onto the message before inspecting it.
  await applyRewriteItemAction({ ownerId: ctx.ownerId, action: "accept", messageId: item.message_id });

  // 3) Gatekeeper audit.
  await updateMissionItem(ctx.ownerId, item.id, { step: "gatekeeper" });
  let inspection = await withTimeout(
    inspectGatekeeperBatch({ ownerId: ctx.ownerId, messageIds: [item.message_id], intent }),
    remaining(),
    "Gatekeeper",
  );
  let repaired = false;
  const blockedInspection = inspection.blocked ?? [];
  const failingEntries = [...inspection.held, ...blockedInspection];
  let heldReasons: string[] =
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
      }),
      remaining(),
      "Rewrite",
    );
    if (!retry.items[0]?.ok) {
      heldReasons = [retry.items[0]?.error ?? "The rewrite engine could not repair this email."];
      continue;
    }
    await applyRewriteItemAction({ ownerId: ctx.ownerId, action: "accept", messageId: item.message_id });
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

  // 5) Strict zero-bypass: never promote, send or schedule a failing email.
  if (inspection.held.length > 0 || (inspection.blocked ?? []).length > 0 || inspection.passed.length === 0) {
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

async function releaseUnprocessed(ownerId: string, items: AutopilotMissionItem[]): Promise<void> {
  for (const item of items) {
    await requeueAutopilotItem(ownerId, item.id, {
      error: "Returned to the queue after this tick's time budget.",
    });
  }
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

  // Wake up from a rate-limit nap when its window has passed.
  if (mission.status === "cooling_down") {
    const until = mission.paused_until ? Date.parse(mission.paused_until) : 0;
    if (Number.isFinite(until) && until > now) {
      return {
        ...empty,
        missions: [mission.id],
        coolingDown: true,
        message: "AI providers are cooling down — this mission resumes automatically.",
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
    const remaining = await countRemainingItems(mission.id);
    if (remaining === 0) {
      const done = await updateMission(ownerId, mission, {
        status: "completed",
        finishedAt: new Date().toISOString(),
        activity: { text: `All done — ${mission.completed_items} finished, ${mission.held_items} held.`, tone: "ok" },
      });
      return {
        ...empty,
        missions: [mission.id],
        message: done?.last_activity_log ?? "Mission complete.",
      };
    }
    return { ...empty, missions: [mission.id], message: "Waiting for the next scheduled retry." };
  }

  const { data: leadRows } = await supabaseServer
    .from("leads")
    .select("*")
    .eq("owner_id", ownerId);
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
    await updateMissionItem(ownerId, item.id, { processingStartedAt: new Date().toISOString(), lastError: null });

    try {
      const outcome =
        mission.goal === "research_only"
          ? await runResearchOnly(item, ctx, budgetMs)
          : await runRewriteMission(item, mission, ctx, budgetMs);

      if (outcome.kind === "rate_limited") {
        await requeueAutopilotItem(ownerId, item.id, { error: outcome.error });
        if (remainingClaimed.length > 0) await releaseUnprocessed(ownerId, remainingClaimed);
        const pausedUntil = coolingDownUntilIso(retryAfterMsFrom(outcome.error), Date.now());
        const cached = await updateMission(ownerId, mission, {
          status: "cooling_down",
          pausedUntil,
          activity: { text: "Free AI providers cooling down — auto-resuming in ~2 min.", tone: "warn" },
        });
        if (cached) mission = cached;
        result.coolingDown = true;
        result.message = "Free AI providers cooling down — the mission resumes automatically.";
        return result;
      }

      if (outcome.kind === "transient") {
        const attempts = item.attempts + 1;
        if (attempts < AUTOPILOT_MAX_ATTEMPTS) {
          await updateMissionItem(ownerId, item.id, {
            status: "queued",
            attempts,
            nextRetryAt: nextRetryIso(attempts),
            processingStartedAt: null,
            lastError: outcome.error,
            step: null,
          });
          const next = await updateMission(ownerId, mission, {
            activity: { text: `${labelFor(ctx.leads.get(item.lead_id ?? "") ?? null, item.lead_id)} hiccuped — retrying shortly (${attempts}/${AUTOPILOT_MAX_ATTEMPTS}).`, tone: "warn" },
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
            activity: { text: `Set aside after ${attempts} tries — ${outcome.error}`, tone: "bad" },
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
        activity: { text: outcome.summary, tone: "ok" },
      });
      if (next) mission = next;
      result.completed += 1;
      result.processed += 1;
      if (outcome.repaired) result.autoRepaired += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isRateLimitFailure(error)) {
        await requeueAutopilotItem(ownerId, item.id, { error: message });
        if (remainingClaimed.length > 0) await releaseUnprocessed(ownerId, remainingClaimed);
        const pausedUntil = coolingDownUntilIso(retryAfterMsFrom(error), Date.now());
        const cached = await updateMission(ownerId, mission, {
          status: "cooling_down",
          pausedUntil,
          activity: { text: "Free AI providers cooling down — auto-resuming in ~2 min.", tone: "warn" },
        });
        if (cached) mission = cached;
        result.coolingDown = true;
        result.message = "Free AI providers cooling down — the mission resumes automatically.";
        return result;
      }

      const attempts = item.attempts + 1;
      if (attempts < AUTOPILOT_MAX_ATTEMPTS && !isHumanBlocker(error)) {
        await updateMissionItem(ownerId, item.id, {
          status: "queued",
          attempts,
          nextRetryAt: nextRetryIso(attempts),
          processingStartedAt: null,
          lastError: message,
        });
        const next = await updateMission(ownerId, mission, {
          activity: { text: `Hiccup on ${labelFor(ctx.leads.get(item.lead_id ?? "") ?? null, item.lead_id)} — retrying shortly.`, tone: "warn" },
        });
        if (next) mission = next;
      } else {
        await updateMissionItem(ownerId, item.id, {
          status: "failed",
          attempts,
          processingStartedAt: null,
          lastError: message,
          outcome: `Set aside — ${message}`,
        });
        const next = await updateMission(ownerId, mission, {
          increment: { failed_items: 1 },
          activity: { text: `Set aside ${labelFor(ctx.leads.get(item.lead_id ?? "") ?? null, item.lead_id)} — ${message}`, tone: "bad" },
        });
        if (next) mission = next;
        result.failed += 1;
      }
      result.processed += 1;
    }
  }

  // Release anything claimed but not reached, so nothing is stuck "processing".
  if (remainingClaimed.length > 0) await releaseUnprocessed(ownerId, remainingClaimed);

  // Completion: only when nothing is queued or in flight.
  const stillLeft = await countRemainingItems(mission.id);
  if (stillLeft === 0) {
    const finished = await updateMission(ownerId, mission, {
      status: "completed",
      finishedAt: new Date().toISOString(),
      activity: {
        text: `All done — ${mission.completed_items} finished, ${mission.held_items} held, ${mission.failed_items} set aside.`,
        tone: "ok",
      },
    });
    result.message = finished?.last_activity_log ?? "Mission complete.";
  } else {
    result.message = `${mission.completed_items} of ${mission.total_items} done · ${stillLeft} to go.`;
  }

  return result;
}
