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
export const DEFAULT_DAILY_SEND_CAP = 200;

/** Fixed 1-minute (60s) spacing between consecutive scheduled emails. */
export function staggerGapMinutes(sequence: number): number {
  void sequence;
  return 1;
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

/**
 * Standard prime slot when no recipient timezone is known: next weekday
 * 14:00 UTC (09:00 US Eastern / 15:00 Lagos). Unknown location must never
 * mean "now + 5 minutes" — that sent follow-ups at 4 AM Lagos because the
 * initial email had itself gone out early.
 */
export function nextStandardPrimeMs(fromMs: number): number {
  const d = new Date(fromMs);
  d.setUTCHours(14, 0, 0, 0);
  if (d.getTime() < fromMs) d.setUTCDate(d.getUTCDate() + 1);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
  return d.getTime();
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
  // Both bounds: a slot that staggers past midnight into 00:xx of the next
  // prime day is BEFORE that day's window opens, not inside it.
  const fitsWindow =
    Boolean(window) &&
    localMinutes(parts) >= window!.startMin &&
    localMinutes(parts) < window!.endMin;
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
      reason: "No location on file, so it goes at the next standard prime slot (14:00 UTC weekday).",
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
  /** Instants already promised to another queued email (`scheduled_for`). */
  bookedSlots?: (string | null | undefined)[];
}): SchedulePlan {
  const nowMs = (input.now ?? new Date()).getTime();
  // Every minute already booked by this owner is unavailable, so two batches
  // can never land on the same timestamp.
  const booked = new Set<string>();
  const bookedMinutes = new Set<number>();
  for (const slot of input.bookedSlots ?? []) {
    if (!slot) continue;
    const ms = Date.parse(String(slot));
    if (Number.isFinite(ms)) {
      booked.add(new Date(ms).toISOString());
      bookedMinutes.add(Math.floor(ms / MINUTE_MS));
    }
  }
  const dailyCap = Math.max(1, Math.round(input.capacity.dailyCap || DEFAULT_DAILY_SEND_CAP));
  const respectCap = input.respectDailyCap !== false;

  const usedPerDay = new Map<string, number>();
  const todayUtc = dayKey(new Date(nowMs));
  if (respectCap && input.capacity.usedToday > 0) {
    usedPerDay.set(todayUtc, input.capacity.usedToday);
  }
  // Already-scheduled mail counts against the cap on ITS day. Seeding only
  // "sent today" let separate batches stack 41 emails on a 25/day cap.
  if (respectCap) {
    for (const minute of bookedMinutes) {
      const key = dayKey(new Date(minute * MINUTE_MS));
      if (key === todayUtc && input.capacity.usedToday > 0) continue;
      usedPerDay.set(key, (usedPerDay.get(key) ?? 0) + 1);
    }
  }
  const takenPerWindow = new Map<string, number>();
  const entries: SchedulePlanEntry[] = [];
  let rolledToNextDay = 0;

  for (const candidate of input.candidates) {
    const resolved = resolveLeadTimezoneDetail(candidate.lead, candidate.campaign);
    const profile = classifyAudienceSchedule(candidate.lead, candidate.campaign);
    const timeZone = resolved?.timeZone ?? null;

    if (!timeZone) {
      // No invented timezone: next standard prime slot, stepping past any
      // minute the queue already holds. Never "now + 5" at night.
      let atMs = applyChristmasHoldMs(nextStandardPrimeMs(nowMs), null);
      for (
        let guard = 0;
        guard < 600 &&
        (booked.has(new Date(atMs).toISOString()) || bookedMinutes.has(Math.floor(atMs / MINUTE_MS)));
        guard += 1
      ) {
        atMs += MINUTE_MS;
      }
      booked.add(new Date(atMs).toISOString());
      bookedMinutes.add(Math.floor(atMs / MINUTE_MS));
      entries.push({
        id: candidate.id,
        scheduledFor: new Date(atMs).toISOString(),
        timeZone: null,
        reason: "No location on file, so it goes at the next standard prime slot (14:00 UTC weekday), held over Christmas to Mon 28 Dec when due 24-26 Dec.",
        localLabel: null,
      });
      continue;
    }

    let baseMs = applyChristmasHoldMs(baseInstant(profile, timeZone, nowMs), timeZone);
    let sequence = 0;
    let chosen: number | null = null;
    let rolled = false;

    for (let attempt = 0; attempt < MAX_LOOKAHEAD_DAYS; attempt += 1) {
      const windowKey = `${timeZone}|${dayKey(new Date(baseMs))}|${baseMs}`;
      const startSequence = takenPerWindow.get(windowKey) ?? sequence;

      for (let probe = startSequence; probe < startSequence + 600; probe += 1) {
        const slot = slotInsideWindow(baseMs, probe, profile, timeZone);
        if (!slot.fitsWindow) break;
        const key = dayKey(new Date(slot.atMs));
        const used = usedPerDay.get(key) ?? 0;
        if (respectCap && used >= dailyCap) break;
        const slotIso = new Date(slot.atMs).toISOString();
        const slotMinute = Math.floor(slot.atMs / MINUTE_MS);
        if (booked.has(slotIso) || bookedMinutes.has(slotMinute)) continue;
        if (entries.some((entry) => entry.scheduledFor === slotIso)) continue;
        chosen = slot.atMs;
        sequence = probe + 1;
        takenPerWindow.set(windowKey, sequence);
        usedPerDay.set(key, used + 1);
        booked.add(slotIso);
        bookedMinutes.add(slotMinute);
        break;
      }

      if (chosen !== null) break;

      const nextBase = nextWindowAfter(profile, timeZone, baseMs);
      if (nextBase === null) break;
      if (dayKey(new Date(nextBase)) !== dayKey(new Date(baseMs))) rolled = true;
      baseMs = applyChristmasHoldMs(nextBase, timeZone);
      sequence = 0;
    }

    // A window that could not be found in two weeks still must not vanish —
    // but it also must not land outside a prime window ("now + 2h" sent
    // mail at 4 AM recipient time). Take the next prime window after the
    // lookahead instead, stepping past any minute already booked.
    let atMs = applyChristmasHoldMs(
      chosen ??
        nextWindowAfter(profile, timeZone, nowMs + MAX_LOOKAHEAD_DAYS * 24 * 60 * MINUTE_MS) ??
        nowMs + 2 * 60 * MINUTE_MS,
      timeZone,
    );
    if (chosen === null) {
      for (
        let guard = 0;
        guard < 600 &&
        (booked.has(new Date(atMs).toISOString()) || bookedMinutes.has(Math.floor(atMs / MINUTE_MS)));
        guard += 1
      ) {
        atMs += MINUTE_MS;
      }
      booked.add(new Date(atMs).toISOString());
      bookedMinutes.add(Math.floor(atMs / MINUTE_MS));
    }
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
/** Owner-chosen Christmas hold: initial AND follow-up emails due 24–26 Dec
 * 2026 (prospect-local) move to Monday 28 Dec 2026, same local time, then
 * prime-window snap applies (15:00 Lagos = 09:00 US Eastern morning). */
export function applyChristmasHoldMs(fromMs: number, timeZone?: string | null): number {
  const parts = zonedParts(new Date(fromMs), timeZone || "UTC");
  if (parts.year === 2026 && parts.month === 12 && parts.day >= 24 && parts.day <= 26) {
    return fromMs + (28 - parts.day) * 86_400_000;
  }
  return fromMs;
}

export const applyChristmasFollowUpHoldMs = applyChristmasHoldMs;

export function snapFollowupToPrimeWindow(input: {
  lead: LeadLike | null;
  campaign?: CampaignLike | null;
  earliestDueMs: number;
  now?: Date;
  /** Timezone the initial email was scheduled in, when lead/campaign lack one. */
  fallbackTimeZone?: string | null;
}): FollowupSnap {
  const nowMs = (input.now ?? new Date()).getTime();
  const resolved =
    resolveLeadTimezoneDetail(input.lead, input.campaign) ??
    (input.fallbackTimeZone ? { timeZone: input.fallbackTimeZone } : null);
  const fromMs = applyChristmasFollowUpHoldMs(
    Math.max(input.earliestDueMs, nowMs),
    resolved?.timeZone ?? null,
  );
  const profile = classifyAudienceSchedule(input.lead, input.campaign);

  if (!resolved) {
    return {
      scheduledFor: new Date(nextStandardPrimeMs(fromMs)).toISOString(),
      timeZone: null,
      reason: "Follow-up due — no location on file, so it goes at the next standard prime slot (14:00 UTC weekday).",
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

/**
 * Prospect-local time only, for sublines under a primary date already shown
 * in the user's timezone: "Tue 9:00 AM US" — never repeats "your time".
 * Returns null when there is no prospect timezone or it matches the user's.
 */
export function prospectScheduleLabel(
  iso: string,
  userTimeZone: string,
  leadTimeZone: string | null,
  place?: string | null,
): string | null {
  if (!leadTimeZone || leadTimeZone === userTimeZone) return null;
  const theirs = formatWallClock(zonedParts(new Date(iso), leadTimeZone));
  return `${theirs}${place ? ` ${place}` : " local"}`;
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

/**
 * The one due rule every lane shares: a scheduled email may leave only at
 * or after its stored `scheduled_for` instant. Missing/unparseable times
 * are never due — a corrupt row waits for a human instead of sending early.
 */
export function isScheduledDue(
  scheduledFor: string | null | undefined,
  nowMs: number,
): boolean {
  if (!scheduledFor) return false;
  const ms = Date.parse(scheduledFor);
  return Number.isFinite(ms) && ms <= nowMs;
}

export interface RepackSlotEntry {
  id: string;
  /** The instant already promised on the row, exactly as stored. */
  originalFor: string;
  /** The instant after tightening — never earlier than `originalFor`. */
  scheduledFor: string;
  changed: boolean;
}

/**
 * Tighten a scheduled queue WITHOUT ever moving an email earlier.
 *
 * `scheduled_for` is the prime-window promise made when the email was
 * approved (e.g. Tue 9:00 AM recipient time = 3:00 PM Lagos). The old
 * repack re-anchored the whole queue at "now + 1 minute", so tightening
 * at 4:37 AM Lagos sent 22 emails at 4:38–5:04 AM, hours before their
 * window. Tightening may only remove same-minute collisions by pushing
 * a row later in 1-minute steps; sparse future slots stay exactly where
 * the planner put them, and overdue rows stay due.
 */
export function planRepackSlots(
  rows: { id: string; scheduledFor: string | null | undefined }[],
): RepackSlotEntry[] {
  const usable = rows
    .map((row) => ({ id: row.id, originalFor: row.scheduledFor ?? "", ms: Date.parse(row.scheduledFor ?? "") }))
    .filter((row) => row.id && Number.isFinite(row.ms))
    .sort((a, b) => a.ms - b.ms);
  const entries: RepackSlotEntry[] = [];
  let previousMs = Number.NEGATIVE_INFINITY;
  for (const row of usable) {
    const atMs = Math.max(row.ms, previousMs + MINUTE_MS);
    previousMs = atMs;
    entries.push({
      id: row.id,
      originalFor: row.originalFor,
      scheduledFor: new Date(atMs).toISOString(),
      changed: atMs !== row.ms,
    });
  }
  return entries;
}

/* ------------------------------------------------------------------ */
/* Batch scheduling on the Approved tab                                */
/* ------------------------------------------------------------------ */

export type ScheduleBatchMode = "next10" | "next25" | "selected" | "all";

/** "Schedule Batch (Next 10)" / "(Next 25)"; selected and all are unbounded. */
export const SCHEDULE_BATCH_LIMITS: Record<ScheduleBatchMode, number | null> = {
  next10: 10,
  next25: 25,
  selected: null,
  all: null,
};

const BLOCKED_LEAD_STATUSES = new Set([
  "disqualified",
  "unsubscribed",
  "suppressed",
  "bounced",
  "replied",
  "stopped",
  "do_not_contact",
]);

function leadStatusOf(
  leads: Map<string, { status?: string | null }> | Record<string, { status?: string | null }>,
  leadId: string | null,
): string | null {
  if (!leadId) return null;
  const lead =
    leads instanceof Map
      ? leads.get(leadId)
      : Object.prototype.hasOwnProperty.call(leads, leadId)
        ? leads[leadId]
        : undefined;
  return lead?.status ? String(lead.status) : null;
}

/**
 * Pick the exact approved emails a batch schedule covers.
 *
 * Bounced, replied, stopped and suppressed contacts are excluded before the
 * planner ever sees them, and "selected" can only ever name approved rows.
 */
export function selectApprovedForScheduling(input: {
  approved: { id: string; leadId: string | null }[];
  leads: Map<string, { status?: string | null }> | Record<string, { status?: string | null }>;
  mode: ScheduleBatchMode;
  selectedIds?: string[];
  limit?: number;
}): { ids: string[]; excluded: { id: string; reason: string }[] } {
  const selected = new Set((input.selectedIds ?? []).filter(Boolean));
  const excluded: { id: string; reason: string }[] = [];
  const usable: string[] = [];

  for (const message of input.approved) {
    if (input.mode === "selected" && !selected.has(message.id)) continue;
    const status = leadStatusOf(input.leads, message.leadId);
    if (status && BLOCKED_LEAD_STATUSES.has(status)) {
      excluded.push({ id: message.id, reason: `Contact is ${status.replace(/_/g, " ")}.` });
      continue;
    }
    usable.push(message.id);
  }

  const modeLimit = input.limit ?? SCHEDULE_BATCH_LIMITS[input.mode];
  return {
    ids: modeLimit === null ? usable : usable.slice(0, Math.max(1, Math.round(modeLimit))),
    excluded,
  };
}

/** How many plans land on each local weekday, e.g. { Tue: 15, Wed: 15 }. */
export function scheduledWeekdays(entries: SchedulePlanEntry[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const day = entry.localLabel?.slice(0, 3)?.trim() || "That day";
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  return counts;
}

/**
 * The confirmation sentence: how many emails, across which prime days, at what
 * cap, and how far apart. Never a raw timestamp dump.
 */
export function describeScheduleBatch(input: {
  plan: SchedulePlan;
  dailyCap: number;
  requested: number;
  excludedCount?: number;
}): string {
  const count = input.plan.entries.length;
  const days = Array.from(scheduledWeekdays(input.plan.entries).keys());
  const dayLabel =
    days.length === 0
      ? "the next prime windows"
      : days.length === 1
        ? days[0]
        : `${days[0]}–${days[days.length - 1]}`;
  const cap = Math.max(1, Math.round(input.dailyCap));
  const skipped = input.excludedCount ?? 0;
  const skippedCopy = skipped > 0 ? ` · ${skipped} contact${skipped === 1 ? "" : "s"} skipped` : "";
  const asked = input.requested > 0 && input.requested !== count ? ` of ${input.requested}` : "";
  return `Scheduling ${count}${asked} email${count === 1 ? "" : "s"} across ${dayLabel} (${cap}/day cap) · staggered 1 min apart in each prospect's local time${skippedCopy}`;
}
