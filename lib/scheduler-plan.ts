/**
 * Pure scheduling planner.
 *
 * Everything here is deterministic and dependency-free so the rules that decide
 * *when* an email leaves can be tested without a database, a network or a clock.
 * The server worker (`lib/scheduler-server.ts`) persists what this module
 * computes; the UI uses the same functions to label its buttons.
 */

import {
  classifyAudienceSchedule,
  formatWallClock,
  localMinutes,
  nextWindowStartMs,
  resolveLeadTimezoneDetail,
  statusForMoment,
  zonedParts,
  type AudienceProfile,
  type CampaignLike,
  type LeadLike,
  type SendTimingStatus,
  type TimingEvaluation,
} from "./send-timing";

/** Today's sends already counted against the daily cap. */
export interface ScheduleCapacity {
  /** Sends already recorded for the current local day. */
  usedToday: number;
  /** The account's configured daily cap. */
  dailyCap: number;
}

export interface ScheduleCandidate {
  id: string;
  lead: LeadLike | null;
  campaign?: CampaignLike | null;
  kind?: "initial" | "followup" | "reply";
  step?: number;
}

export interface SchedulePlanEntry {
  id: string;
  /** UTC instant this email should leave. */
  scheduledFor: string;
  timeZone: string | null;
  /** Human sentence stored with the queue row, e.g. "Tue 9:15 AM local (Church prime window)". */
  reason: string;
  /** "Tue 9:15 AM" in the prospect's local clock, or null when unknown. */
  localLabel: string | null;
}

export interface SchedulePlan {
  entries: SchedulePlanEntry[];
  /** Earliest scheduled instant, for the toast. */
  nextAt: string | null;
  /** How many leads rolled past the daily cap into a later day. */
  rolledToNextDay: number;
}

const MINUTE_MS = 60_000;
const MAX_LOOKAHEAD_DAYS = 14;

/** 3–8 minute micro-slots, deterministic so the same batch always lands the same way. */
export function staggerGapMinutes(sequence: number): number {
  return 3 + ((sequence * 7) % 6);
}

/** Cumulative offset from the start of a window for slot `sequence`. */
export function staggerOffsetMinutes(sequence: number): number {
  let total = 0;
  for (let i = 0; i < sequence; i += 1) total += staggerGapMinutes(i);
  return total;
}

function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function windowFor(profile: AudienceProfile, weekday: number) {
  return profile.windows.find((window) => window.days.includes(weekday)) ?? null;
}

/**
 * The starting instant we stack a prospect's slot onto: right now when their
 * clock is already inside a prime window, otherwise the next window start.
 */
function baseInstant(profile: AudienceProfile, timeZone: string, fromMs: number): number {
  const parts = zonedParts(new Date(fromMs), timeZone);
  if (statusForMoment(profile, parts.weekday, localMinutes(parts)) === "optimal") {
    return fromMs;
  }
  return nextWindowStartMs(profile, fromMs, timeZone) ?? fromMs + 2 * 60 * MINUTE_MS;
}

function slotInsideWindow(
  baseMs: number,
  sequence: number,
  profile: AudienceProfile,
  timeZone: string,
): { atMs: number; fitsWindow: boolean } {
  const atMs = baseMs + staggerOffsetMinutes(sequence) * MINUTE_MS;
  const parts = zonedParts(new Date(atMs), timeZone);
  const window = windowFor(profile, parts.weekday);
  const fitsWindow = Boolean(window) && localMinutes(parts) < window!.endMin;
  return { atMs, fitsWindow };
}

/** Advance one window: the next prime start strictly after `afterMs`. */
function nextWindowAfter(
  profile: AudienceProfile,
  timeZone: string,
  afterMs: number,
): number | null {
  return nextWindowStartMs(profile, afterMs + MINUTE_MS, timeZone);
}

function reasonFor(entry: {
  atMs: number;
  timeZone: string | null;
  profile: AudienceProfile;
  sequence: number;
}): { reason: string; localLabel: string | null } {
  if (!entry.timeZone) {
    return {
      reason: "No location on file, so it goes out at the next safe moment.",
      localLabel: null,
    };
  }
  const date = new Date(entry.atMs);
  const label = formatWallClock(zonedParts(date, entry.timeZone));
  return {
    localLabel: label,
    reason: `${label} local (${entry.profile.label} prime window)`,
  };
}

/**
 * Plan a whole approved batch: per-lead timezone, next prime window, natural
 * staggering and the daily cap. Overflow rolls into the next prime day instead
 * of failing, so a 60-email batch never pile-drives one 9:00 AM timestamp.
 */
export function planEmailSchedule(input: {
  candidates: ScheduleCandidate[];
  now?: Date;
  capacity: ScheduleCapacity;
  /** Ignore the cap (used by the "send without cap" escape hatch in tests). */
  respectDailyCap?: boolean;
}): SchedulePlan {
  const nowMs = (input.now ?? new Date()).getTime();
  const dailyCap = Math.max(1, Math.round(input.capacity.dailyCap || 1));
  const respectCap = input.respectDailyCap !== false;

  const usedPerDay = new Map<string, number>();
  const todayUtc = dayKey(new Date(nowMs));
  if (respectCap && input.capacity.usedToday > 0) {
    usedPerDay.set(todayUtc, input.capacity.usedToday);
  }
  const takenPerWindow = new Map<string, number>();
  const entries: SchedulePlanEntry[] = [];
  let rolledToNextDay = 0;

  for (const candidate of input.candidates) {
    const resolved = resolveLeadTimezoneDetail(candidate.lead, candidate.campaign);
    const profile = classifyAudienceSchedule(candidate.lead, candidate.campaign);
    const timeZone = resolved?.timeZone ?? null;

    if (!timeZone) {
      // No invented timezone: use the sender's next sensible slot (now + 5 min).
      const atMs = nowMs + 5 * MINUTE_MS;
      entries.push({
        id: candidate.id,
        scheduledFor: new Date(atMs).toISOString(),
        timeZone: null,
        reason: "No location on file, so it goes out at the next safe moment.",
        localLabel: null,
      });
      continue;
    }

    let baseMs = baseInstant(profile, timeZone, nowMs);
    let sequence = 0;
    let chosen: number | null = null;
    let rolled = false;

    for (let attempt = 0; attempt < MAX_LOOKAHEAD_DAYS; attempt += 1) {
      const windowKey = `${timeZone}|${dayKey(new Date(baseMs))}|${baseMs}`;
      const startSequence = takenPerWindow.get(windowKey) ?? sequence;

      for (let probe = startSequence; probe < startSequence + 40; probe += 1) {
        const slot = slotInsideWindow(baseMs, probe, profile, timeZone);
        if (!slot.fitsWindow) break;
        const key = dayKey(new Date(slot.atMs));
        const used = usedPerDay.get(key) ?? 0;
        if (respectCap && used >= dailyCap) break;
        if (entries.some((entry) => entry.scheduledFor === new Date(slot.atMs).toISOString())) {
          continue;
        }
        chosen = slot.atMs;
        sequence = probe + 1;
        takenPerWindow.set(windowKey, sequence);
        usedPerDay.set(key, used + 1);
        break;
      }

      if (chosen !== null) break;

      const nextBase = nextWindowAfter(profile, timeZone, baseMs);
      if (nextBase === null) break;
      if (dayKey(new Date(nextBase)) !== dayKey(new Date(baseMs))) rolled = true;
      baseMs = nextBase;
      sequence = 0;
    }

    // A window that could not be found in two weeks still must not vanish.
    const atMs = chosen ?? nowMs + 2 * 60 * MINUTE_MS;
    if (rolled) rolledToNextDay += 1;
    const copy = reasonFor({ atMs, timeZone, profile, sequence });
    entries.push({
      id: candidate.id,
      scheduledFor: new Date(atMs).toISOString(),
      timeZone,
      reason: copy.reason,
      localLabel: copy.localLabel,
    });
  }

  const nextAt = entries.map((entry) => entry.scheduledFor).sort()[0] ?? null;
  return { entries, nextAt, rolledToNextDay };
}

export interface FollowupSnap {
  scheduledFor: string;
  timeZone: string | null;
  reason: string;
}

/**
 * Snap a due follow-up forward into the prospect's next prime window. A due
 * date alone would land at 2 AM or on a church's Sunday; this never does.
 */
export function snapFollowupToPrimeWindow(input: {
  lead: LeadLike | null;
  campaign?: CampaignLike | null;
  earliestDueMs: number;
  now?: Date;
}): FollowupSnap {
  const nowMs = (input.now ?? new Date()).getTime();
  const fromMs = Math.max(input.earliestDueMs, nowMs);
  const resolved = resolveLeadTimezoneDetail(input.lead, input.campaign);
  const profile = classifyAudienceSchedule(input.lead, input.campaign);

  if (!resolved) {
    return {
      scheduledFor: new Date(fromMs + 5 * MINUTE_MS).toISOString(),
      timeZone: null,
      reason: "Follow-up due — no location on file, so it goes at the next safe moment.",
    };
  }

  const parts = zonedParts(new Date(fromMs), resolved.timeZone);
  const inside = statusForMoment(profile, parts.weekday, localMinutes(parts)) === "optimal";
  const atMs = inside
    ? fromMs
    : nextWindowStartMs(profile, fromMs, resolved.timeZone) ?? fromMs + 2 * 60 * MINUTE_MS;
  const label = formatWallClock(zonedParts(new Date(atMs), resolved.timeZone));
  return {
    scheduledFor: new Date(atMs).toISOString(),
    timeZone: resolved.timeZone,
    reason: `Follow-up due — ${label} local (${profile.label} prime window)`,
  };
}

/* ------------------------------------------------------------------ */
/* Button state + batch split                                          */
/* ------------------------------------------------------------------ */

export type SendCtaMode = "ready" | "avoid" | "mixed";

export interface SendCtaState {
  mode: SendCtaMode;
  primaryLabel: string;
  secondaryLabel: string;
  /** Primary action key for the page to wire up. */
  primaryAction: "send" | "schedule";
  secondaryAction: "schedule" | "force_send";
  /** Counts across the messages in the batch. */
  ready: number;
  offWindow: number;
  unknown: number;
  total: number;
}

interface TimedMessage {
  id: string;
  lead_id: string;
}

/**
 * Split the actual messages in a batch by their lead's timing. A message whose
 * lead is off-window right now is a "schedule it" message; the rest are ready.
 */
export function splitMessagesByTiming(
  messages: TimedMessage[],
  timing: TimingEvaluation,
): { readyIds: string[]; offWindowIds: string[]; unknownIds: string[] } {
  const statusByLead = new Map<string, SendTimingStatus | "unknown">();
  for (const item of timing.perLead) {
    if (!item.leadId) continue;
    statusByLead.set(item.leadId, item.timeZone ? item.status : "unknown");
  }
  const readyIds: string[] = [];
  const offWindowIds: string[] = [];
  const unknownIds: string[] = [];
  for (const message of messages) {
    const status = statusByLead.get(message.lead_id);
    if (status === "avoid") offWindowIds.push(message.id);
    else if (status === "unknown" || status === undefined) unknownIds.push(message.id);
    else readyIds.push(message.id);
  }
  return { readyIds, offWindowIds, unknownIds };
}

/**
 * The dynamic Send / Schedule / Force Send hierarchy.
 *
 * - everyone in a good window → Send (primary) + Schedule
 * - everyone off-window → Schedule (primary) + Force Send (cautious)
 * - a split batch → "Send N, schedule M" + "Force send all"
 */
export function decideSendCta(counts: {
  ready: number;
  offWindow: number;
  unknown?: number;
}): SendCtaState {
  const ready = Math.max(0, counts.ready);
  const offWindow = Math.max(0, counts.offWindow);
  const unknown = Math.max(0, counts.unknown ?? 0);
  const total = ready + offWindow + unknown;

  if (offWindow > 0 && ready + unknown > 0) {
    return {
      mode: "mixed",
      primaryLabel: `Send ${ready + unknown}, schedule ${offWindow}`,
      secondaryLabel: `Force send all ${total}`,
      primaryAction: "send",
      secondaryAction: "force_send",
      ready: ready + unknown,
      offWindow,
      unknown,
      total,
    };
  }
  if (offWindow > 0 && ready + unknown === 0) {
    return {
      mode: "avoid",
      primaryLabel: "Schedule",
      secondaryLabel: "Force send",
      primaryAction: "schedule",
      secondaryAction: "force_send",
      ready,
      offWindow,
      unknown,
      total,
    };
  }
  return {
    mode: "ready",
    primaryLabel: "Send",
    secondaryLabel: "Schedule",
    primaryAction: "send",
    secondaryAction: "schedule",
    ready: ready + unknown,
    offWindow,
    unknown,
    total,
  };
}

/** One plain-English sentence for the split dialog. */
export function describeBatchSplit(counts: {
  ready: number;
  offWindow: number;
  unknown?: number;
  place?: string | null;
}): string {
  const ready = counts.ready + (counts.unknown ?? 0);
  const where = counts.place ? ` in ${counts.place}` : "";
  return `${ready} lead${ready === 1 ? " is" : "s are"} in a great window right now. ${counts.offWindow} ${
    counts.offWindow === 1 ? "is" : "are"
  } outside theirs (like Sunday morning${where}).`;
}

/** "Tue 3:15 PM your time · 9:15 AM Houston" */
export function scheduleLabel(
  iso: string,
  userTimeZone: string,
  leadTimeZone: string | null,
  place?: string | null,
): string {
  const yours = formatWallClock(zonedParts(new Date(iso), userTimeZone));
  if (!leadTimeZone) return `${yours} your time`;
  const theirs = formatWallClock(zonedParts(new Date(iso), leadTimeZone));
  return `${yours} your time · ${theirs}${place ? ` ${place}` : " local"}`;
}

/* ------------------------------------------------------------------ */
/* Atomic claim (pure model of the SQL `FOR UPDATE SKIP LOCKED` claim)  */
/* ------------------------------------------------------------------ */

export interface ClaimableRow {
  id: string;
  status: string;
  scheduled_for?: string | null;
  processing_started_at?: string | null;
}

/**
 * Claim due rows the same way the Postgres claim function does. Two workers
 * calling this on the same rows can never receive the same row: the first call
 * flips the status, the second sees it gone. Used by the tests to prove the
 * double-send invariant.
 */
export function claimScheduledRows<T extends ClaimableRow>(
  rows: T[],
  options: { now: Date | string; limit?: number },
): T[] {
  const nowIso = typeof options.now === "string" ? options.now : options.now.toISOString();
  const nowMs = new Date(nowIso).getTime();
  const limit = Math.max(1, Math.min(options.limit ?? 6, 25));
  const claimed: T[] = [];
  for (const row of rows) {
    if (claimed.length >= limit) break;
    if (row.status !== "scheduled") continue;
    if (!row.scheduled_for || new Date(row.scheduled_for).getTime() > nowMs) continue;
    row.status = "sending";
    row.processing_started_at = nowIso;
    claimed.push(row);
  }
  return claimed;
}
