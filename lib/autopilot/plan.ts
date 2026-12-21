/** Pure mission rules: labels, retry timing, rate-limit detection, activity. */

import type {
  AutopilotGoal,
  AutopilotItemStatus,
  AutopilotMission,
  AutopilotMissionStatus,
} from "./types";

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

/**
 * Mission counters derived from item rows — the single source of truth.
 *
 * The stored counters on the mission row were incremented from in-memory
 * snapshots by concurrent ticks (browser + cron), so increments were lost
 * and counters regressed (done 4 → 3) while the finish check only looked
 * at queued+processing: a 19-email mission "finished" at 58% with counts
 * summing to 11. Item statuses cannot drift that way: an item is terminal
 * exactly once, so derived terminal counts are monotonic by construction.
 */
export interface MissionCounters {
  total: number;
  completed: number;
  autoRepaired: number;
  held: number;
  failed: number;
  skipped: number;
  /** completed + held + failed + skipped. */
  terminal: number;
  /** Everything not terminal: queued (incl. research_done/cooling), processing, unknown. */
  remaining: number;
  /** True only when at least one item exists and every item is terminal. */
  allTerminal: boolean;
}

export const AUTOPILOT_TERMINAL_ITEM_STATUSES: readonly AutopilotItemStatus[] = [
  "completed",
  "held",
  "failed",
  "skipped",
];

export function isTerminalItemStatus(status: string): boolean {
  return (AUTOPILOT_TERMINAL_ITEM_STATUSES as readonly string[]).includes(status);
}

export function deriveMissionCounters(
  items: readonly { status: string; repair_attempts?: number | null }[],
): MissionCounters {
  const counters: MissionCounters = {
    total: items.length,
    completed: 0,
    autoRepaired: 0,
    held: 0,
    failed: 0,
    skipped: 0,
    terminal: 0,
    remaining: 0,
    allTerminal: false,
  };
  for (const item of items) {
    switch (item.status) {
      case "completed":
        counters.completed += 1;
        // A completed item that went through repair carries repair_attempts
        // > 0; held items may also have repair attempts but were not repaired.
        if ((item.repair_attempts ?? 0) > 0) counters.autoRepaired += 1;
        break;
      case "held":
        counters.held += 1;
        break;
      case "failed":
        counters.failed += 1;
        break;
      case "skipped":
        counters.skipped += 1;
        break;
      default:
        // queued (including current_step=research_done and retry/cooling
        // waits), processing, and any unknown status are still remaining —
        // they must block "All done", never be silently uncounted.
        counters.remaining += 1;
        break;
    }
  }
  counters.terminal =
    counters.completed + counters.held + counters.failed + counters.skipped;
  counters.allTerminal = counters.total > 0 && counters.remaining === 0;
  return counters;
}

/** Progress is terminal/total — a finished mission is always 100%. */
export function missionProgressPercent(
  mission: Pick<
    AutopilotMission,
    "completed_items" | "held_items" | "failed_items" | "skipped_items" | "total_items"
  >,
): number {
  if (mission.total_items <= 0) return 0;
  const terminal =
    mission.completed_items + mission.held_items + mission.failed_items + mission.skipped_items;
  return Math.min(100, Math.round((terminal / mission.total_items) * 100));
}

/** "5 of 10 processed · 4 finished · 2 auto-repaired · 1 held" — parts sum to processed. */
export function describeMissionProgress(
  mission: Pick<
    AutopilotMission,
    | "completed_items"
    | "total_items"
    | "auto_repaired_items"
    | "held_items"
    | "failed_items"
    | "skipped_items"
  >,
): string {
  const terminal =
    mission.completed_items + mission.held_items + mission.failed_items + mission.skipped_items;
  const parts = [
    `${terminal} of ${mission.total_items} processed`,
    `${mission.completed_items} finished`,
    `${mission.auto_repaired_items} auto-repaired`,
  ];
  if (mission.held_items > 0) parts.push(`${mission.held_items} held`);
  if (mission.failed_items > 0) parts.push(`${mission.failed_items} set aside`);
  if (mission.skipped_items > 0) parts.push(`${mission.skipped_items} skipped`);
  return parts.join(" · ");
}

/** Final line from derived counters; parts always sum to the total. */
export function describeMissionFinish(counters: MissionCounters): string {
  const parts = [`${counters.completed} finished`, `${counters.held} held`];
  if (counters.failed > 0) parts.push(`${counters.failed} set aside`);
  if (counters.skipped > 0) parts.push(`${counters.skipped} skipped`);
  return `All done — ${parts.join(", ")}.`;
}

/**
 * Repeated per-lead hiccup lines collapse into one honest summary line.
 * When the status line already reports the hiccup, feed hiccup bullets are
 * dropped. A finished/stopped mission never says "retrying automatically" —
 * nothing is retrying any more, so hiccup lines are dropped entirely.
 *
 * A persisted "All done — …" bullet can also go stale: it was written with
 * the counters known when the mission first finished, and counter
 * reconciliation can later correct those numbers (live: bullet said
 * "3 finished, 3 held, 5 set aside" under a correct
 * "19 of 19 processed · 6 finished · 4 held · 9 set aside" header). On a
 * finished mission the bullet is regenerated from the derived counters
 * (`finishLine`); without one it is dropped, since the status line already
 * carries the derived finish summary. Never show both number sets.
 */
export function collapseMissionFeed(
  feed: { text: string; tone?: "ok" | "warn" | "bad"; at: string }[],
  statusLine: string,
  finished = false,
  finishLine?: string | null,
): { text: string; tone?: "ok" | "warn" | "bad"; at: string }[] {
  const unique = [...new Map(feed.map((e) => [e.text, e])).values()];
  const isHiccup = (text: string) => /hiccup|hit a problem/i.test(text);
  if (finished) {
    const isAllDone = (text: string) => /^all done\b/i.test(text.trim());
    let regenerated = false;
    const kept: typeof unique = [];
    for (const entry of unique) {
      if (isHiccup(entry.text)) continue;
      if (isAllDone(entry.text)) {
        if (finishLine && !regenerated) {
          kept.push({ ...entry, text: finishLine });
          regenerated = true;
        }
        continue;
      }
      kept.push(entry);
    }
    return kept;
  }
  if (isHiccup(statusLine)) return unique.filter((e) => !isHiccup(e.text));
  const hiccups = unique.filter((e) => isHiccup(e.text));
  if (hiccups.length < 2) return unique;
  const rest = unique.filter((e) => !isHiccup(e.text));
  return [
    {
      text: `${hiccups.length} prospects hit a hiccup — retrying automatically.`,
      tone: "warn" as const,
      at: hiccups[0].at,
    },
    ...rest,
  ];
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
