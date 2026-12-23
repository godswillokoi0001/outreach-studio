import { isVerifiedSent, type SendCountLike } from "./send-counts";
import { startOfUtcDayMs } from "./daily-cap";

/**
 * Per-campaign daily send cap — the server-side twin of the Settings field
 * "Most emails per campaign, per day" (`settings.campaign_limit`) and each
 * campaign's own `config.send_limit`.
 *
 * Before this module only the browser pipeline enforced it; the server
 * scheduler (cron / process-due / fix-and-rerun) enforced just the global
 * daily cap, so one campaign could consume the whole day. The effective cap
 * is the lower of the two configured values: Settings is the account-wide
 * ceiling (the AI planner is already told send_limit must never exceed it),
 * and a campaign may set itself lower, never higher.
 */
export const DEFAULT_CAMPAIGN_DAILY_CAP = 200;

export function clampCampaignCap(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.min(500, Math.max(1, Math.round(parsed)));
}

export function campaignDailyCap(input: {
  campaignSendLimit?: unknown;
  settingsCampaignLimit?: unknown;
}): number {
  const campaign = clampCampaignCap(input.campaignSendLimit);
  const settings = clampCampaignCap(input.settingsCampaignLimit);
  if (campaign !== null && settings !== null) return Math.min(campaign, settings);
  return campaign ?? settings ?? DEFAULT_CAMPAIGN_DAILY_CAP;
}

export interface CampaignSentLike extends SendCountLike {
  campaign_id?: string | null;
}

/**
 * Verified sends today (UTC day, same basis as the global daily cap) grouped
 * by campaign. Only Gmail-confirmed sends count — the same definition as
 * `isVerifiedSent` everywhere else.
 */
export function sentTodayByCampaign(
  messages: CampaignSentLike[],
  nowMs: number,
  extra: CampaignSentLike[] = [],
): Map<string, number> {
  const dayStart = startOfUtcDayMs(nowMs);
  const counts = new Map<string, number>();
  for (const row of [...messages, ...extra]) {
    if (!row.campaign_id || !isVerifiedSent(row)) continue;
    const at = Date.parse(String(row.sent_at ?? ""));
    if (!Number.isFinite(at) || at < dayStart) continue;
    counts.set(row.campaign_id, (counts.get(row.campaign_id) ?? 0) + 1);
  }
  return counts;
}

export interface CampaignCapDecision {
  capped: boolean;
  cap: number;
  sentToday: number;
  reason: string | null;
}

export function campaignCapDecision(input: {
  campaignId: string | null | undefined;
  campaignName?: string | null;
  campaignSendLimit?: unknown;
  settingsCampaignLimit?: unknown;
  sentTodayByCampaign: Map<string, number>;
}): CampaignCapDecision {
  const cap = campaignDailyCap({
    campaignSendLimit: input.campaignSendLimit,
    settingsCampaignLimit: input.settingsCampaignLimit,
  });
  if (!input.campaignId) return { capped: false, cap, sentToday: 0, reason: null };
  const sentToday = input.sentTodayByCampaign.get(input.campaignId) ?? 0;
  const capped = sentToday >= cap;
  return {
    capped,
    cap,
    sentToday,
    reason: capped
      ? `Campaign send cap reached — ${sentToday} of ${cap} sent today for ${input.campaignName || "this campaign"} (per-campaign daily limit). Deferred to the next eligible prime window at a fixed time.`
      : null,
  };
}
