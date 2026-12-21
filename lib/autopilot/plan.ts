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

import {
  classifyProcessFailure,
  describeProcessFailure,
  isAiBillingOrAuthFailure,
  MAX_PROCESS_ATTEMPTS,
} from "../resilience/policy";
import { prospectDisplayName } from "../review-queue";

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
/** Consecutive provider naps before the mission pauses honestly instead of looping. */
export const AUTOPILOT_MAX_COOLDOWN_CYCLES = MAX_PROCESS_ATTEMPTS;
/** No worker heartbeat for this long means the scheduler/driver is not running. */
export const AUTOPILOT_STALE_DRIVER_MS = 3 * 60_000;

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
  if (isAiBillingOrAuthFailure(error)) return false;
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


export type AutopilotFailureKind =
  | "billing_auth"
  | "rate_limited"
  | "human_blocker"
  | "transient"
  | "fatal";

/**
 * One classification for every mission failure. Billing/auth is checked
 * before rate-limit wording: a quota/billing wall must pause the mission
 * with the real reason, never nap-and-retry forever as a generic hiccup.
 */
export function classifyAutopilotFailure(error: unknown): {
  kind: AutopilotFailureKind;
  reason: string;
} {
  const reason = describeProcessFailure(error);
  if (isAiBillingOrAuthFailure(error)) return { kind: "billing_auth", reason };
  if (isRateLimitFailure(error)) return { kind: "rate_limited", reason };
  if (/took longer than|timed? ?out|timeout/i.test(reason)) {
    return { kind: "transient", reason };
  }
  const classified = classifyProcessFailure(error);
  if (classified.kind === "human_blocker") return { kind: "human_blocker", reason };
  if (classified.kind === "retryable") return { kind: "transient", reason };
  return { kind: "fatal", reason };
}

/**
 * Bounded retry decision for one item. `attempts` is the count AFTER this
 * failure. At the cap the item is terminal (failed/set aside) and the rest
 * of the mission continues without it — one bad lead never blocks the queue.
 */
export function autopilotRetryDecision(
  attempts: number,
  kind: AutopilotFailureKind,
  now = Date.now(),
): { terminal: boolean; nextRetryAt: string | null } {
  if (kind === "human_blocker" || kind === "fatal") {
    return { terminal: true, nextRetryAt: null };
  }
  if (attempts >= AUTOPILOT_MAX_ATTEMPTS) {
    return { terminal: true, nextRetryAt: null };
  }
  return { terminal: false, nextRetryAt: nextRetryIso(Math.max(1, attempts), now) };
}

/** Provider naps are bounded too: pause after the cap instead of looping. */
export function autopilotCooldownDecision(consecutiveNaps: number): {
  pause: boolean;
} {
  return { pause: consecutiveNaps >= AUTOPILOT_MAX_COOLDOWN_CYCLES };
}

/** Real prospect label for activity lines — never a source placeholder. */
export function autopilotLeadLabel(
  lead: {
    business?: string | null;
    contact_name?: string | null;
    email?: string | null;
    website?: string | null;
  } | null,
  fallbackId?: string | null,
): string {
  if (!lead) return fallbackId ? "this email" : "this email";
  return prospectDisplayName({
    business: lead.business,
    contactName: lead.contact_name,
    email: lead.email,
    website: lead.website,
  });
}

/** Supportability line shown in the mission card. */
export function describeMissionSupport(mission: AutopilotMission): string {
  const started = mission.started_at ? Date.parse(mission.started_at) : NaN;
  const startedText = Number.isFinite(started)
    ? new Date(started).toLocaleString("en-GB", {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "unknown start";
  const parts = [`Mission ${mission.id}`, `started ${startedText}`];
  if (mission.last_error?.trim()) parts.push(`last error: ${mission.last_error.trim()}`);
  return parts.join(" · ");
}

/** True when no driver (browser tab or cron) has heartbeated recently. */
export function missionDriverIsStale(
  mission: Pick<AutopilotMission, "status" | "updated_at" | "paused_until">,
  now = Date.now(),
): boolean {
  if (!missionIsActive(mission.status)) return false;
  if (mission.status === "cooling_down") {
    const until = mission.paused_until ? Date.parse(mission.paused_until) : NaN;
    if (Number.isFinite(until) && until > now) return false;
  }
  const updated = mission.updated_at ? Date.parse(mission.updated_at) : NaN;
  return Number.isFinite(updated) && now - updated > AUTOPILOT_STALE_DRIVER_MS;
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
  if (missionDriverIsStale(mission, now)) {
    const updated = Date.parse(mission.updated_at);
    const minutes = Math.max(1, Math.round((now - updated) / 60_000));
    return `Waiting for the scheduler — no worker has checked in for ${minutes} min. Keep Email Review open, or run the autopilot cron every 2 minutes. ${describeMissionProgress(mission)}`;
  }
  if (mission.status === "cooling_down") {
    const until = mission.paused_until ? Date.parse(mission.paused_until) : NaN;
    const minutes = Number.isFinite(until) ? Math.max(1, Math.ceil((until - now) / 60_000)) : 2;
    return `Free AI providers cooling down — auto-resuming in ~${minutes} min`;
  }
  return mission.last_activity_log ?? `Working — ${describeMissionProgress(mission)}`;
}
