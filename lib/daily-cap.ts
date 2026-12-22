import { countVerifiedSentSince, type SendCountLike } from "./send-counts";
import { nextStandardPrimeMs } from "./scheduler-plan";

/** Settings is the one daily-cap source of truth (Settings UI allows 1–500). */
export const DEFAULT_SETTINGS_DAILY_CAP = 200;

export function settingsDailyCap(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_SETTINGS_DAILY_CAP;
  return Math.min(500, Math.max(1, Math.round(parsed)));
}

export function startOfUtcDayMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export function sentTodayUtcCount(messages: SendCountLike[], nowMs: number): number {
  return countVerifiedSentSince(messages, startOfUtcDayMs(nowMs));
}

export interface DailyCapScheduledLike {
  status?: string | null;
  scheduled_for?: string | null;
  schedule_reason?: string | null;
}

export interface DailyCapState {
  dailyCap: number;
  sentToday: number;
  remainingToday: number;
  reached: boolean;
  dueCount: number;
  deferredCount: number;
  nextEligibleAt: string | null;
  banner: string;
}

function formatDayTime(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  }).format(new Date(iso)) + " UTC";
}

/**
 * Honest cap state for Review/Dashboard. When the Settings cap is reached,
 * due mail is deferred — it is not "due now", Send due must not run, and the
 * next fixed scheduled instant is named instead of silently rolling times.
 */
export function dailyCapState(input: {
  sentToday: number;
  dailyCap: unknown;
  scheduled: DailyCapScheduledLike[];
  nowMs: number;
}): DailyCapState {
  const dailyCap = settingsDailyCap(input.dailyCap);
  const sentToday = Math.max(0, Math.floor(input.sentToday || 0));
  const reached = sentToday >= dailyCap;
  const dayStart = startOfUtcDayMs(input.nowMs);
  const tomorrowStart = dayStart + 86_400_000;
  const scheduled = input.scheduled.filter(
    (row) => row.status === "scheduled" && row.scheduled_for && Number.isFinite(Date.parse(row.scheduled_for)),
  );
  const dueCount = scheduled.filter((row) => Date.parse(row.scheduled_for as string) <= input.nowMs).length;
  const future = scheduled
    .map((row) => row.scheduled_for as string)
    .filter((iso) => Date.parse(iso) > input.nowMs)
    .sort();
  const capDeferred = scheduled.filter((row) =>
    /daily send cap|daily send limit/i.test(String(row.schedule_reason ?? "")),
  ).length;
  const deferredCount = reached ? Math.max(dueCount, capDeferred) : capDeferred;
  const nextEligibleAt = reached
    ? future.find((iso) => Date.parse(iso) >= tomorrowStart) ??
      future[0] ??
      new Date(nextStandardPrimeMs(tomorrowStart)).toISOString()
    : future[0] ?? null;

  const banner = reached
    ? `Daily cap reached — ${sentToday} of ${dailyCap} sent today (Settings limit). ` +
      `${deferredCount > 0 ? `${deferredCount} email${deferredCount === 1 ? " is" : "s are"} deferred. ` : ""}` +
      `Next eligible send: ${nextEligibleAt ? formatDayTime(nextEligibleAt) : "next prime window"} at its fixed scheduled time. Send due is disabled until then.`
    : `${sentToday} of ${dailyCap} sent today (Settings limit) · ${Math.max(0, dailyCap - sentToday)} left today.`;

  return {
    dailyCap,
    sentToday,
    remainingToday: Math.max(0, dailyCap - sentToday),
    reached,
    dueCount,
    deferredCount,
    nextEligibleAt,
    banner,
  };
}

/** Earliest instant a cap-deferred row may be re-planned: next UTC day. */
export function capDeferralEarliestMs(nowMs: number): number {
  return Math.max(nowMs + 20 * 60 * 60_000, startOfUtcDayMs(nowMs) + 86_400_000);
}

/**
 * Give each cap-deferred row a fixed, unique minute. Re-running the worker
 * must not stack rows on the same prime minute or keep rolling them forward.
 */
export function fixedDeferredSlot(baseIso: string, bookedSlots: Set<string>): string {
  let ms = Date.parse(baseIso);
  if (!Number.isFinite(ms)) ms = nextStandardPrimeMs(Date.now());
  ms = Math.ceil(ms / 60_000) * 60_000;
  while (bookedSlots.has(new Date(ms).toISOString())) ms += 60_000;
  const iso = new Date(ms).toISOString();
  bookedSlots.add(iso);
  return iso;
}

export function dailyCapBlockedReason(input: {
  sentToday: number;
  dailyCap: unknown;
  deferred: number;
  nextEligibleAt?: string | null;
}): string {
  const cap = settingsDailyCap(input.dailyCap);
  const next = input.nextEligibleAt ? ` Next eligible send: ${formatDayTime(input.nextEligibleAt)}.` : "";
  return `Daily send cap reached — ${input.sentToday} of ${cap} sent today (Settings limit). ${input.deferred} due email${input.deferred === 1 ? " was" : "s were"} deferred to the next eligible prime window at a fixed time.${next}`;
}
