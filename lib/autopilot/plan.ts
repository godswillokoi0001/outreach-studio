/** Pure mission rules: labels, retry timing, rate-limit detection, activity. */

import type { AutopilotGoal, AutopilotMission, AutopilotMissionStatus } from "./types";

/**
 * Read a gateway error without importing it: this module is bundled for the
 * browser, and the gateway pulls in Node-only crypto.
 */
function gatewayFacts(error: unknown): { status?: number; retryAfterMs?: number | null } {
  if (!error || typeof error !== "object") return {};
  const candidate = error as { status?: unknown; retryAfterMs?: unknown };
  return {
    status: typeof candidate.status === "number" ? candidate.status : undefined,
    retryAfterMs:
      typeof candidate.retryAfterMs === "number" || candidate.retryAfterMs === null
        ? (candidate.retryAfterMs as number | null)
        : undefined,
  };
}

export const AUTOPILOT_GOALS: AutopilotGoal[] = [
  "research_only",
  "research_and_rewrite",
  "full_to_approved",
  "full_to_scheduled",
];

import { MAX_PROCESS_ATTEMPTS } from "../resilience/policy";

/** One flat cap for the whole app: no nested retry multipliers. */
export const AUTOPILOT_MAX_ATTEMPTS = MAX_PROCESS_ATTEMPTS;
/** Consecutive fatal tick errors before the mission pauses itself. */
export const AUTOPILOT_MAX_FATAL_ERRORS = 2;
export const AUTOPILOT_MAX_REPAIRS = MAX_PROCESS_ATTEMPTS;
/**
 * The strip only ever shows the last few lines. Fifty entries per mission row
 * were re-sent on every poll — pure bandwidth for text nobody can see.
 */
export const AUTOPILOT_ACTIVITY_LIMIT = 15;
export const AUTOPILOT_MIN_NAP_MS = 60_000;
export const AUTOPILOT_MAX_NAP_MS = 10 * 60_000;

export function isAutopilotGoal(value: unknown): value is AutopilotGoal {
  return typeof value === "string" && (AUTOPILOT_GOALS as string[]).includes(value);
}

export function autopilotGoalLabel(goal: AutopilotGoal): string {
  switch (goal) {
    case "research_only":
      return "Research only";
    case "research_and_rewrite":
      return "Research & rewrite";
    case "full_to_approved":
      return "Research, rewrite & approve";
    case "full_to_scheduled":
      return "Research, rewrite, approve & schedule";
  }
}

/** The plain-English mission title the user sees in the UI and the feed. */
export function defaultMissionTitle(goal: AutopilotGoal, totalItems: number): string {
  const count = Math.max(0, Math.round(totalItems));
  const noun = `${count} email${count === 1 ? "" : "s"}`;
  switch (goal) {
    case "research_only":
      return `Research only — ${noun}`;
    case "research_and_rewrite":
      return `Research, Rewrite & Gatekeeper — ${noun}`;
    case "full_to_approved":
      return `Research, Rewrite, Gatekeeper & Approve — ${noun}`;
    case "full_to_scheduled":
      return `Research, Rewrite, Gatekeeper & Schedule — ${noun}`;
  }
}

/** Exponential-ish backoff: 30s, 60s, then the item is failed. */
export function nextRetryIso(attempts: number, now = Date.now()): string {
  const safeAttempts = Math.max(1, Math.round(attempts));
  return new Date(now + 30_000 * safeAttempts).toISOString();
}

/** The nap window when every free AI provider is cooling down (60s–10m). */
export function coolingDownUntilIso(retryAfterMs: number | null | undefined, now = Date.now()): string {
  const requested = Number(retryAfterMs ?? 0);
  const nap = Math.min(
    AUTOPILOT_MAX_NAP_MS,
    Math.max(AUTOPILOT_MIN_NAP_MS, Number.isFinite(requested) && requested > 0 ? requested : AUTOPILOT_MIN_NAP_MS),
  );
  return new Date(now + nap).toISOString();
}

/** True when the failure is provider capacity, not this email's fault. */
export function isRateLimitFailure(error: unknown): boolean {
  if (gatewayFacts(error).status === 429) return true;
  const text = error instanceof Error ? error.message : String(error ?? "");
  return /quota|rate.?limit|resource_exhausted|429|too many requests|all providers|cooling down/i.test(text);
}

/** Retry delay a provider asked for, when it told us. */
export function retryAfterMsFrom(error: unknown): number | null {
  return gatewayFacts(error).retryAfterMs ?? null;
}

/** Keep the rolling log bounded and newest-first. */
export function pushActivity(
  feed: AutopilotMission["activity_feed"],
  entry: { at: string; text: string; tone?: "ok" | "warn" | "bad" },
): AutopilotMission["activity_feed"] {
  return [entry, ...(Array.isArray(feed) ? feed : [])].slice(0, AUTOPILOT_ACTIVITY_LIMIT);
}

export function missionIsActive(status: AutopilotMissionStatus): boolean {
  return status === "running" || status === "cooling_down";
}

/**
 * True for the failures that will never fix themselves: a runtime TypeError or
 * ReferenceError, or a 5xx crash. Rate limits (429) and provider hiccups are
 * deliberately excluded — those are transient and the mission naps through them.
 */
export function isFatalTickError(error: unknown): boolean {
  if (error instanceof TypeError || error instanceof ReferenceError) return true;
  const status = gatewayFacts(error).status;
  return typeof status === "number" && status >= 500;
}

/**
 * What the Review page should do right now: nudge the mission, show a static
 * countdown, or stop polling entirely. A stopped/finished mission never spins.
 */
export type AutopilotPollingMode = "tick" | "countdown" | "idle";

export function autopilotPollingMode(status: AutopilotMissionStatus): AutopilotPollingMode {
  if (status === "running") return "tick";
  if (status === "cooling_down") return "countdown";
  return "idle";
}

/** "Auto-repaired 3 · Held 1 · 42 of 140 done" */
export function describeMissionProgress(
  mission: Pick<
    AutopilotMission,
    "completed_items" | "total_items" | "auto_repaired_items" | "held_items" | "failed_items"
  >,
): string {
  const parts = [
    `${mission.completed_items} of ${mission.total_items} done`,
    `${mission.auto_repaired_items} auto-repaired`,
  ];
  if (mission.held_items > 0) parts.push(`${mission.held_items} held`);
  if (mission.failed_items > 0) parts.push(`${mission.failed_items} failed`);
  return parts.join(" · ");
}

/** The calm one-line status the checkpoint strip shows. */
export function describeMissionStatus(mission: AutopilotMission, now = Date.now()): string {
  if (mission.status === "completed") {
    return `Finished — ${describeMissionProgress(mission)}`;
  }
  if (mission.status === "stopped") return `Stopped — ${describeMissionProgress(mission)}`;
  if (mission.status === "paused") return `Paused — ${describeMissionProgress(mission)}`;
  if (mission.status === "cooling_down") {
    const until = mission.paused_until ? Date.parse(mission.paused_until) : NaN;
    const minutes = Number.isFinite(until) ? Math.max(1, Math.ceil((until - now) / 60_000)) : 2;
    return `Free AI providers cooling down — auto-resuming in ~${minutes} min`;
  }
  return mission.last_activity_log ?? `Working — ${describeMissionProgress(mission)}`;
}
