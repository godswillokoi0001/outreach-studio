/**
 * 100% Automatic Same-Thread Follow-Up Engine (`public.scheduled_followups`).
 *
 * Strictly isolated from `public.messages` (Initial Emails ONLY):
 *   Initial email (in `public.messages`, step = 1, kind = 'initial', thread_id set)
 *     -> Follow-Up #1 (`followup_step = 1`, +1d) in `public.scheduled_followups`
 *     -> Follow-Up #2 (`followup_step = 2`, +3d) in `public.scheduled_followups`
 *     -> Follow-Up #3 (`followup_step = 3`, +5d) in `public.scheduled_followups`
 *     -> Follow-Up #4 (`followup_step = 4`, +7d) in `public.scheduled_followups`
 *     -> Follow-Up #5 (`followup_step = 5`, +14d) in `public.scheduled_followups`
 *     -> STOP automatically at maxFollowUps (default 5, configurable 1–5)
 *
 * Strict stop safety guards mark active rows `stopped_replied` / `stopped_bounced` / `cancelled`:
 *   - Genuine non-bounce reply (on lead or thread)
 *   - Bounce / failed delivery notice
 *   - Opt-out / unsubscribed / suppressed / do_not_contact
 *   - User manual cancel
 *   - Reaching maxFollowUps
 */

import { randomId } from "../crypto";
import { countFinishedFollowUps } from "./cadence";
import { cleanOrgDisplayName, repairDomainGreeting, safeGreeting } from "../contact-name";
import { isBounceOrDaemonMessage } from "../gmail-bounce";
import { enforceSingleCanonicalSignOff } from "../outreach-rules";
import { snapFollowupToPrimeWindow, staggerGapMinutes } from "../scheduler-plan";
import { isVerifiedSent } from "../send-counts";
import { getSupabaseSettingsServer, supabaseServer } from "../supabase-server";
import {
  googleConnectionStatus,
  openRecord,
  type GoogleConnectionStatus,
  type RefreshRecord,
} from "../google-oauth";
import {
  DEFAULT_SETTINGS,
  isInitialOutreachMessage,
  type Campaign,
  type Lead,
  type Message,
  type Reply,
  type ScheduledFollowUp,
  type ScheduledFollowUpStatus,
  type Settings,
} from "../types";

export interface AutoFollowUpSettings {
  autoFollowUpEnabled: boolean;
  maxFollowUps: number;
  cadenceDays: number[];
  /**
   * True when stored settings could not be read. Auto-send fails closed in
   * that state (disabled, max 0) instead of assuming enabled + max.
   */
  settingsUnavailable?: boolean;
}

/** Fail-closed settings used when the stored settings cannot be read. */
export const FAIL_CLOSED_AUTO_FOLLOWUP_SETTINGS: AutoFollowUpSettings = {
  autoFollowUpEnabled: false,
  maxFollowUps: 0,
  cadenceDays: [1, 3, 5, 7, 14],
  settingsUnavailable: true,
};

export const DEFAULT_AUTO_FOLLOWUP_SETTINGS: AutoFollowUpSettings = {
  autoFollowUpEnabled: true,
  maxFollowUps: 5,
  cadenceDays: [1, 3, 5, 7, 14],
};

/** Gap before step N: cadence is days after the first email (1,3,5,7,14),
 * so step gaps are 1,2,2,2,7 — adding the full cadence value after the
 * latest send stretched the sequence to ~30 days. */
export function followUpGapDays(cadenceDays: number[], step: number): number {
  const at = cadenceDays[step - 1] ?? cadenceDays[cadenceDays.length - 1] ?? 14;
  const prev = step > 1 ? cadenceDays[step - 2] ?? 0 : 0;
  return Math.max(1, at - prev);
}

export const PAUSED_REASON_MARKER = "Paused by user";
export const STOPPED_MANUAL_MARKER = "Stopped manually from Follow-ups";
export const CANCELLED_MANUAL_MARKER = "Cancelled by user";
export const MIGRATED_FOLLOWUP_MARKER = "migrated_to_scheduled_followups";

export const SCHEDULED_FOLLOWUP_COLUMNS = [
  "id",
  "owner_id",
  "lead_id",
  "campaign_id",
  "parent_message_id",
  "followup_step",
  "to_email",
  "subject",
  "body",
  "thread_id",
  "in_reply_to_message_id",
  "status",
  "scheduled_for",
  "schedule_timezone",
  "schedule_reason",
  "processing_started_at",
  "send_attempts",
  "last_send_error",
  "gmail_id",
  "sent_at",
  "created_at",
  "updated_at",
].join(", ");

type Row = Record<string, unknown>;

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function iso(v: unknown): string | null {
  if (!v) return null;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function scheduledFollowUpFromRow(row: Row): ScheduledFollowUp {
  const rawStatus = str(row.status);
  const validStatus: ScheduledFollowUpStatus =
    rawStatus === "sending" ||
    rawStatus === "sent" ||
    rawStatus === "failed" ||
    rawStatus === "stopped_replied" ||
    rawStatus === "stopped_bounced" ||
    rawStatus === "send_unknown" ||
    rawStatus === "blocked_auth" ||
    rawStatus === "held" ||
    rawStatus === "cancelled"
      ? rawStatus
      : "scheduled";
  return {
    id: str(row.id),
    owner_id: row.owner_id ? str(row.owner_id) : undefined,
    lead_id: str(row.lead_id),
    campaign_id: row.campaign_id ? str(row.campaign_id) : null,
    parent_message_id: row.parent_message_id ? str(row.parent_message_id) : null,
    followup_step: Math.max(1, num(row.followup_step, 1)),
    to_email: row.to_email ? str(row.to_email) : null,
    subject: str(row.subject),
    body: str(row.body),
    thread_id: row.thread_id ? str(row.thread_id) : null,
    in_reply_to_message_id: row.in_reply_to_message_id ? str(row.in_reply_to_message_id) : null,
    status: validStatus,
    scheduled_for: iso(row.scheduled_for),
    schedule_timezone: row.schedule_timezone ? str(row.schedule_timezone) : null,
    schedule_reason: row.schedule_reason ? str(row.schedule_reason) : null,
    processing_started_at: iso(row.processing_started_at),
    send_attempts: Math.max(0, num(row.send_attempts, 0)),
    last_send_error: row.last_send_error ? str(row.last_send_error) : null,
    gmail_id: row.gmail_id ? str(row.gmail_id) : null,
    sent_at: iso(row.sent_at),
    created_at: iso(row.created_at) ?? new Date().toISOString(),
    updated_at: iso(row.updated_at) ?? new Date().toISOString(),
  };
}

export function normalizeAutoFollowUpSettings(
  raw?: Partial<AutoFollowUpSettings> | null,
): AutoFollowUpSettings {
  const maxFollowUps = clampInt(
    raw?.maxFollowUps,
    0,
    5,
    DEFAULT_AUTO_FOLLOWUP_SETTINGS.maxFollowUps,
  );
  const rawCadence = Array.isArray(raw?.cadenceDays) ? raw!.cadenceDays : [];
  const defaults = DEFAULT_AUTO_FOLLOWUP_SETTINGS.cadenceDays;
  const cadenceDays: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    cadenceDays.push(clampInt(rawCadence[i], 1, 30, defaults[i] ?? 14));
  }
  return {
    autoFollowUpEnabled:
      raw?.autoFollowUpEnabled === undefined
        ? DEFAULT_AUTO_FOLLOWUP_SETTINGS.autoFollowUpEnabled
        : Boolean(raw.autoFollowUpEnabled),
    maxFollowUps,
    cadenceDays,
  };
}

function settingsDocId(ownerId: string): string {
  return `system_followup_settings_${ownerId}`;
}

export async function getAutoFollowUpSettings(
  ownerId: string,
  clientOverride?: unknown,
): Promise<AutoFollowUpSettings> {
  const client = (clientOverride ?? supabaseServer) as typeof supabaseServer;
  // No database / no owner: we cannot know the user's toggle, so auto-send
  // fails closed rather than assuming enabled at max follow-ups.
  if (!client || !ownerId) return { ...FAIL_CLOSED_AUTO_FOLLOWUP_SETTINGS };
  try {
    const { data, error } = await client
      .from("knowledge")
      .select("content")
      .eq("id", settingsDocId(ownerId))
      .eq("owner_id", ownerId)
      .maybeSingle();
    if (error) return { ...FAIL_CLOSED_AUTO_FOLLOWUP_SETTINGS };
    const raw = (data as { content?: string } | null)?.content;
    // No stored row yet is a genuine first run: documented defaults apply.
    if (!raw) return { ...DEFAULT_AUTO_FOLLOWUP_SETTINGS };
    return normalizeAutoFollowUpSettings(JSON.parse(raw) as Partial<AutoFollowUpSettings>);
  } catch {
    return { ...FAIL_CLOSED_AUTO_FOLLOWUP_SETTINGS };
  }
}

export async function saveAutoFollowUpSettings(
  ownerId: string,
  patch: Partial<AutoFollowUpSettings>,
  clientOverride?: unknown,
): Promise<AutoFollowUpSettings> {
  const client = (clientOverride ?? supabaseServer) as typeof supabaseServer;
  if (!client || !ownerId) {
    throw new Error("Follow-up settings could not be saved: server database unavailable.");
  }
  const current = await getAutoFollowUpSettings(ownerId, client);
  if (current.settingsUnavailable) {
    throw new Error(
      "Follow-up settings could not be saved because the current settings could not be read. Nothing was changed; try again.",
    );
  }
  const merged = normalizeAutoFollowUpSettings({ ...current, ...patch });
  const { error } = await client.from("knowledge").upsert(
    {
      id: settingsDocId(ownerId),
      owner_id: ownerId,
      category: "system_followup_settings",
      title: "Automatic Follow-Up Settings",
      content: JSON.stringify(merged),
      sort: 996,
      is_master: false,
      updated_at: new Date().toISOString(),
    } as never,
    { onConflict: "id" },
  );
  if (error) {
    throw new Error(`Follow-up settings could not be saved: ${error.message}`);
  }
  return merged;
}

export function isFollowUpPausedMessage(
  msg: Pick<Message, "status" | "schedule_reason" | "gatekeeper_report">,
): boolean {
  if (msg.status !== "approved") return false;
  if (msg.schedule_reason === PAUSED_REASON_MARKER) return true;
  const rep = msg.gatekeeper_report as Record<string, unknown> | null | undefined;
  return Boolean(rep && rep.autoFollowUpPaused === true);
}

function isNonBounceReplyRow(
  reply: Pick<Reply, "classification" | "from_email" | "subject" | "snippet" | "body">,
): boolean {
  if (String(reply.classification ?? "").toLowerCase() === "bounce") return false;
  return !isBounceOrDaemonMessage({
    from: reply.from_email,
    subject: reply.subject,
    snippet: reply.snippet,
    body: reply.body,
  });
}

function cleanOrgName(
  raw: string | null | undefined,
  context: { website?: string | null; email?: string | null } = {},
): string {
  return cleanOrgDisplayName(raw, context) ?? "your team";
}

function inferredRoleForGreeting(lead: Pick<Lead, "role" | "contact_name">): string | null {
  if (lead.role?.trim()) return lead.role.trim();
  if (/^pastor\b/i.test(lead.contact_name ?? "")) return "Pastor";
  if (/^rev\.?\b/i.test(lead.contact_name ?? "")) return "Rev.";
  if (/^dr\.?\b/i.test(lead.contact_name ?? "")) return "Dr.";
  return null;
}

export function buildSameThreadSubject(originalSubject: string | null | undefined): string {
  const base = String(originalSubject ?? "")
    .replace(/^(?:\s*re:\s*)+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const cleanBase = base || "Quick question";
  const candidate = `Re: ${cleanBase}`;
  if (candidate.length <= 120) return candidate;
  return `${candidate.slice(0, 117).trimEnd()}...`;
}

export function buildAutoFollowUpCopy(input: {
  lead: Pick<Lead, "business" | "contact_name" | "role" | "contact_name_verified" | "website" | "email">;
  initialMessage: Pick<Message, "subject" | "body"> | null;
  followupNumber: number;
  maxFollowUps: number;
  settings: Pick<Settings, "sender_name" | "sender_company" | "sender_role">;
}): { subject: string; body: string } {
  const greeting = safeGreeting({
    contactName: input.lead.contact_name,
    companyName: input.lead.business,
    role: inferredRoleForGreeting(input.lead),
    verified: input.lead.contact_name_verified === true,
    website: input.lead.website,
    email: input.lead.email,
  });
  const org = cleanOrgName(input.lead.business, { website: input.lead.website, email: input.lead.email });
  const isFinal =
    input.followupNumber >= 5 || (input.followupNumber >= input.maxFollowUps && input.followupNumber > 1);

  let middle: string;
  if (input.followupNumber === 1) {
    middle =
      "Just wanted to make sure my note below didn't get buried. Happy to send over that quick homepage idea if helpful.";
  } else if (isFinal) {
    middle =
      org === "your team"
        ? "I won't keep crowding your inbox—just leaving this thread here in case a cleaner site ever comes up down the road. Wishing you and your community a great month."
        : `I won't keep crowding your inbox—just leaving this thread here in case a cleaner site for ${org} ever comes up down the road. Wishing you and your community a great month.`;
  } else if (input.followupNumber === 2) {
    middle =
      org === "your team"
        ? "Wanted to gently check back in in case your week got busy. Even a quick 'not right now' helps me know where things stand—no pressure at all."
        : `Wanted to gently check back in in case the week got busy at ${org}. Even a quick 'not right now' helps me know where things stand—no pressure at all.`;
  } else if (input.followupNumber === 3) {
    middle =
      org === "your team"
        ? "Just circling back briefly. If giving visitors an easier, calmer experience on your website is on your mind this season, I'd still be glad to share a quick, no-obligation preview."
        : `Just circling back briefly for ${org}. If making first-time visitors feel welcome online on ${org}'s website is on your mind this season, I'd still be glad to share a quick, no-obligation preview.`;
  } else {
    middle =
      org === "your team"
        ? "Is refreshing your website something on your radar this season, or better to leave for later?"
        : `Is refreshing ${org}'s website something on your radar this season, or better to leave for later?`;
  }

  const rawBody = `${greeting}\n\n${middle}`;
  const body = enforceSingleCanonicalSignOff(rawBody, input.settings.sender_name || "", {
    company: input.settings.sender_company,
    role: input.settings.sender_role,
  });
  const subject = buildSameThreadSubject(input.initialMessage?.subject);
  return { subject, body };
}

export type AutoSequenceStopReason =
  | "Replied"
  | "Bounced"
  | "Opted out"
  | "Manually stopped"
  | "Cancelled"
  | "Do not contact";

export function detectLeadAutoStopReason(input: {
  lead: Pick<Lead, "id" | "email" | "email_norm" | "status" | "do_not_contact">;
  leadMessages: Pick<Message, "id" | "kind" | "status" | "thread_id" | "error" | "last_send_error">[];
  leadFollowUps?: Pick<ScheduledFollowUp, "id" | "status" | "thread_id" | "last_send_error">[];
  replies?: Pick<Reply, "lead_id" | "thread_id" | "classification" | "from_email" | "subject" | "snippet" | "body">[];
  suppressions?: Set<string>;
}): AutoSequenceStopReason | null {
  const { lead, leadMessages, leadFollowUps = [] } = input;
  const email = (lead.email_norm || lead.email || "").trim().toLowerCase();

  const realReplies = (input.replies ?? []).filter(isNonBounceReplyRow);
  const threadIds = new Set<string>([
    ...(leadMessages.map((m) => m.thread_id).filter(Boolean) as string[]),
    ...(leadFollowUps.map((f) => f.thread_id).filter(Boolean) as string[]),
  ]);
  const hasReply =
    lead.status === "replied" ||
    leadFollowUps.some((f) => f.status === "stopped_replied") ||
    realReplies.some((r) => r.lead_id === lead.id || (r.thread_id && threadIds.has(r.thread_id)));
  if (hasReply) return "Replied";

  const hasBouncedMsg =
    leadMessages.some(
      (m) =>
        m.status === "bounced" ||
        (m.status === "failed" &&
          /bounce|address not found|undeliverable|550\s+5\.1\.1/i.test(`${m.last_send_error ?? ""} ${m.error ?? ""}`)),
    ) || leadFollowUps.some((f) => f.status === "stopped_bounced");
  if (lead.status === "bounced" || hasBouncedMsg) return "Bounced";

  if (lead.status === "unsubscribed" || lead.status === "suppressed" || (email && input.suppressions?.has(email))) {
    const manualStop =
      leadMessages.some((m) => (m.error ?? "").includes(STOPPED_MANUAL_MARKER)) ||
      leadFollowUps.some((f) => (f.last_send_error ?? "").includes(STOPPED_MANUAL_MARKER));
    return manualStop ? "Manually stopped" : "Opted out";
  }

  if (lead.do_not_contact) return "Do not contact";

  if (lead.status === "converted" || lead.status === "disqualified") {
    return "Manually stopped";
  }

  if (
    leadMessages.some(
      (m) => m.kind === "followup" && m.status === "cancelled" && (m.error ?? "").includes(STOPPED_MANUAL_MARKER),
    ) ||
    leadFollowUps.some(
      (f) => f.status === "cancelled" && (f.last_send_error ?? "").includes(STOPPED_MANUAL_MARKER),
    )
  ) {
    return "Manually stopped";
  }

  return null;
}

export function stopStatusForReason(reason: AutoSequenceStopReason): ScheduledFollowUpStatus {
  if (reason === "Replied") return "stopped_replied";
  if (reason === "Bounced") return "stopped_bounced";
  return "cancelled";
}

function avoidSlotCollision(isoStr: string, bookedSlots: string[]): string {
  if (bookedSlots.length === 0) return isoStr;
  const booked = new Set(
    bookedSlots
      .map((s) => {
        const ms = Date.parse(s);
        return Number.isFinite(ms) ? Math.floor(ms / 60_000) : NaN;
      })
      .filter(Number.isFinite),
  );
  let atMs = Date.parse(isoStr);
  if (!Number.isFinite(atMs)) return isoStr;
  for (let i = 0; i < 600; i += 1) {
    const bucket = Math.floor(atMs / 60_000);
    if (!booked.has(bucket)) {
      const chosen = new Date(atMs).toISOString();
      bookedSlots.push(chosen);
      return chosen;
    }
    atMs += staggerGapMinutes(i) * 60_000;
  }
  return new Date(atMs).toISOString();
}

export function scheduledFollowUpPayloadFromLegacyMessage(
  ownerId: string,
  message: Pick<
    Message,
    | "id"
    | "lead_id"
    | "campaign_id"
    | "step"
    | "to_email"
    | "subject"
    | "body"
    | "thread_id"
    | "status"
    | "scheduled_for"
    | "schedule_timezone"
    | "schedule_reason"
    | "error"
    | "last_send_error"
    | "gmail_id"
    | "sent_at"
    | "created_at"
    | "updated_at"
  >,
  parentInitial?: Pick<Message, "id" | "rfc_message_id" | "thread_id" | "subject"> | null,
): ScheduledFollowUp {
  const nowIso = new Date().toISOString();
  const followupStep = Math.max(1, Math.min(5, num(message.step, 2) - 1));
  return {
    id: message.id.startsWith("fu_") ? message.id : randomId("fu"),
    owner_id: ownerId,
    lead_id: message.lead_id,
    campaign_id: message.campaign_id ?? null,
    parent_message_id: parentInitial?.id ?? null,
    followup_step: followupStep,
    to_email: message.to_email ?? null,
    subject: message.subject?.trim() || buildSameThreadSubject(parentInitial?.subject),
    body: message.body ?? "",
    thread_id: message.thread_id ?? parentInitial?.thread_id ?? null,
    in_reply_to_message_id: parentInitial?.rfc_message_id ?? null,
    status: "scheduled",
    scheduled_for: message.scheduled_for ?? nowIso,
    schedule_timezone: message.schedule_timezone ?? null,
    schedule_reason: message.schedule_reason ?? null,
    processing_started_at: null,
    send_attempts: 0,
    last_send_error: null,
    gmail_id: null,
    sent_at: null,
    created_at: message.created_at || nowIso,
    updated_at: nowIso,
  };
}

/**
 * Safely moves any legacy unsent follow-up rows from `public.messages` into
 * `public.scheduled_followups` and marks the legacy `messages` row `cancelled`
 * with reason `'migrated_to_scheduled_followups'` so nothing double-sends.
 */
export async function migrateLegacyFollowUpsForOwner(
  ownerId: string,
  clientOverride?: unknown,
): Promise<{ migrated: number; cancelledLegacy: number }> {
  const client = (clientOverride ?? supabaseServer) as NonNullable<typeof supabaseServer> | null;
  if (!client || !ownerId) return { migrated: 0, cancelledLegacy: 0 };

  const { data: legacyRows, error: legacyErr } = await client
    .from("messages")
    .select(
      "id, owner_id, lead_id, campaign_id, step, kind, subject, body, status, gmail_id, thread_id, rfc_message_id, sent_at, error, scheduled_for, schedule_timezone, schedule_reason, to_email, created_at, updated_at",
    )
    .eq("owner_id", ownerId)
    .or("kind.eq.followup,step.gte.2")
    .in("status", ["scheduled", "approved", "pending_approval", "draft", "sending"])
    .is("gmail_id", null)
    .limit(1000);

  if (legacyErr || !Array.isArray(legacyRows) || legacyRows.length === 0) {
    return { migrated: 0, cancelledLegacy: 0 };
  }

  const typedLegacy = legacyRows as Row[];
  const leadIds = Array.from(new Set(typedLegacy.map((r) => str(r.lead_id)).filter(Boolean)));
  const [existingFuRes, initialsRes] = await Promise.all([
    client
      .from("scheduled_followups")
      .select("id, lead_id, followup_step, status")
      .eq("owner_id", ownerId)
      .in("lead_id", leadIds)
      .limit(2000),
    client
      .from("messages")
      .select("id, lead_id, thread_id, rfc_message_id, subject, sent_at, gmail_id, status")
      .eq("owner_id", ownerId)
      .eq("kind", "initial")
      .eq("status", "sent")
      .not("gmail_id", "is", null)
      .in("lead_id", leadIds)
      .limit(1000),
  ]);

  const occupiedSteps = new Set<string>();
  for (const row of ((existingFuRes.data ?? []) as Row[])) {
    const st = str(row.status);
    if (st === "scheduled" || st === "sending" || st === "sent") {
      occupiedSteps.add(`${str(row.lead_id)}:${Math.max(1, num(row.followup_step, 1))}`);
    }
  }

  const initialByLead = new Map<string, { id: string; thread_id: string | null; rfc_message_id: string | null; subject: string | null }>();
  for (const row of ((initialsRes.data ?? []) as Row[])) {
    const lid = str(row.lead_id);
    if (!lid || initialByLead.has(lid)) continue;
    initialByLead.set(lid, {
      id: str(row.id),
      thread_id: row.thread_id ? str(row.thread_id) : null,
      rfc_message_id: row.rfc_message_id ? str(row.rfc_message_id) : null,
      subject: row.subject ? str(row.subject) : null,
    });
  }

  const nowIso = new Date().toISOString();
  const toInsert: Record<string, unknown>[] = [];
  const legacyIdsToCancel: string[] = [];

  for (const raw of typedLegacy) {
    const legacyId = str(raw.id);
    const leadId = str(raw.lead_id);
    if (!legacyId || !leadId) continue;
    legacyIdsToCancel.push(legacyId);

    // Only promote legacy queued/scheduled follow-ups directly to scheduled_followups;
    // unscheduled drafts/pending rows will be cleanly generated by auto-backfill when eligible.
    if (str(raw.status) !== "scheduled") continue;

    const followupStep = Math.max(1, Math.min(5, num(raw.step, 2) - 1));
    const dedupKey = `${leadId}:${followupStep}`;
    if (occupiedSteps.has(dedupKey)) continue;
    occupiedSteps.add(dedupKey);

    const parent = initialByLead.get(leadId) ?? null;
    const fu = scheduledFollowUpPayloadFromLegacyMessage(
      ownerId,
      {
        id: legacyId,
        lead_id: leadId,
        campaign_id: raw.campaign_id ? str(raw.campaign_id) : null,
        step: num(raw.step, 2),
        to_email: raw.to_email ? str(raw.to_email) : null,
        subject: raw.subject ? str(raw.subject) : null,
        body: raw.body ? str(raw.body) : null,
        thread_id: raw.thread_id ? str(raw.thread_id) : null,
        status: "scheduled",
        scheduled_for: iso(raw.scheduled_for),
        schedule_timezone: raw.schedule_timezone ? str(raw.schedule_timezone) : null,
        schedule_reason: raw.schedule_reason ? str(raw.schedule_reason) : null,
        error: null,
        last_send_error: null,
        gmail_id: null,
        sent_at: null,
        created_at: iso(raw.created_at) ?? nowIso,
        updated_at: nowIso,
      },
      parent,
    );
    toInsert.push({ ...fu, owner_id: ownerId });
  }

  let migrated = 0;
  if (toInsert.length > 0) {
    const { error: insErr } = await client
      .from("scheduled_followups")
      .insert(toInsert as never);
    if (!insErr) migrated = toInsert.length;
  }

  if (legacyIdsToCancel.length > 0) {
    await client
      .from("messages")
      .update({
        status: "cancelled",
        scheduled_for: null,
        processing_started_at: null,
        error: MIGRATED_FOLLOWUP_MARKER,
        last_send_error: MIGRATED_FOLLOWUP_MARKER,
        updated_at: nowIso,
      } as never)
      .eq("owner_id", ownerId)
      .in("id", legacyIdsToCancel);
  }

  return { migrated, cancelledLegacy: legacyIdsToCancel.length };
}

export interface EnsureAutoFollowUpDeps {
  upsertMessage: (ownerId: string, message: Message) => Promise<void>;
  cancelMessages: (ownerId: string, messageIds: string[], reason: string, nowIso: string) => Promise<void>;
  updateLeadStatus: (ownerId: string, leadId: string, status: string, nowIso: string) => Promise<void>;
  upsertScheduledFollowUp?: (ownerId: string, followUp: ScheduledFollowUp) => Promise<void>;
  cancelScheduledFollowUps?: (
    ownerId: string,
    followUpIds: string[],
    status: ScheduledFollowUpStatus,
    reason: string,
    nowIso: string,
  ) => Promise<void>;
}

export interface EnsureAutoFollowUpInput {
  ownerId: string;
  lead: Lead;
  parentMessage: Message;
  campaign?: Campaign | null;
  settings: Settings;
  autoSettings?: AutoFollowUpSettings;
  allLeadMessages: Message[];
  leadFollowUps?: ScheduledFollowUp[];
  replies?: Pick<Reply, "lead_id" | "thread_id" | "classification" | "from_email" | "subject" | "snippet" | "body">[];
  suppressions?: Set<string>;
  bookedSlots?: string[];
  now?: Date;
  deps?: EnsureAutoFollowUpDeps;
}

export interface EnsureAutoFollowUpResult {
  action:
    | "scheduled"
    | "already_scheduled"
    | "completed"
    | "stopped"
    | "paused"
    | "disabled"
    | "no_sent_initial";
  followUpsSent: number;
  maxFollowUps: number;
  scheduledMessage?: Message;
  scheduledFollowUp?: ScheduledFollowUp;
  cancelledIds: string[];
  stopReason?: string;
}

function defaultEnsureDeps(): EnsureAutoFollowUpDeps {
  const upsertScheduledFollowUp = async (ownerId: string, followUp: ScheduledFollowUp) => {
    if (!supabaseServer) return;
    await supabaseServer.from("scheduled_followups").upsert(
      {
        id: followUp.id,
        owner_id: ownerId,
        lead_id: followUp.lead_id,
        campaign_id: followUp.campaign_id,
        parent_message_id: followUp.parent_message_id,
        followup_step: followUp.followup_step,
        to_email: followUp.to_email,
        subject: followUp.subject,
        body: followUp.body,
        thread_id: followUp.thread_id,
        in_reply_to_message_id: followUp.in_reply_to_message_id,
        status: followUp.status,
        scheduled_for: followUp.scheduled_for,
        schedule_timezone: followUp.schedule_timezone,
        schedule_reason: followUp.schedule_reason,
        processing_started_at: followUp.processing_started_at,
        send_attempts: followUp.send_attempts,
        last_send_error: followUp.last_send_error,
        gmail_id: followUp.gmail_id,
        sent_at: followUp.sent_at,
        created_at: followUp.created_at,
        updated_at: followUp.updated_at,
      } as never,
      { onConflict: "id" },
    );
  };

  const cancelScheduledFollowUps = async (
    ownerId: string,
    followUpIds: string[],
    status: ScheduledFollowUpStatus,
    reason: string,
    nowIso: string,
  ) => {
    if (!supabaseServer || followUpIds.length === 0) return;
    await supabaseServer
      .from("scheduled_followups")
      .update({
        status,
        scheduled_for: null,
        processing_started_at: null,
        last_send_error: reason,
        updated_at: nowIso,
      } as never)
      .eq("owner_id", ownerId)
      .in("id", followUpIds);
  };

  return {
    // Production ALWAYS stores follow-ups strictly inside `public.scheduled_followups` (never `public.messages`).
    upsertMessage: async (ownerId, message) => {
      const fu = scheduledFollowUpPayloadFromLegacyMessage(ownerId, message);
      await upsertScheduledFollowUp(ownerId, fu);
    },
    cancelMessages: async (ownerId, messageIds, reason, nowIso) => {
      await cancelScheduledFollowUps(ownerId, messageIds, "cancelled", reason, nowIso);
    },
    upsertScheduledFollowUp,
    cancelScheduledFollowUps,
    updateLeadStatus: async (ownerId, leadId, status, nowIso) => {
      if (!supabaseServer) return;
      await supabaseServer
        .from("leads")
        .update({ status, updated_at: nowIso } as never)
        .eq("owner_id", ownerId)
        .eq("id", leadId);
    },
  };
}

/**
 * Core automatic follow-up chainer (cleanly writes into `public.scheduled_followups`).
 * Supports chaining from an Initial send (`followup_step = 1`) as well as
 * Follow-Up #1..#4 -> Follow-Up #2..#5, and stops automatically after maxFollowUps.
 */
export async function ensureNextAutoFollowUp(
  input: EnsureAutoFollowUpInput,
): Promise<EnsureAutoFollowUpResult> {
  const deps = input.deps ?? defaultEnsureDeps();
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const autoSettings = normalizeAutoFollowUpSettings(input.autoSettings);
  const maxFollowUps = autoSettings.maxFollowUps;

  const leadMessages = input.allLeadMessages.filter((m) => m.lead_id === input.lead.id);
  const leadFollowUps = (input.leadFollowUps ?? []).filter((f) => f.lead_id === input.lead.id);

  const sentInitials = leadMessages
    .filter((m) => isInitialOutreachMessage(m) && isVerifiedSent(m))
    .sort((a, b) => (a.sent_at ?? "").localeCompare(b.sent_at ?? ""));

  // Sent follow-ups are read from `scheduled_followups` first; legacy test callers
  // may still pass Message[] history via `allLeadMessages`.
  const sentFollowUpsFromTable = leadFollowUps
    .filter((f) => isVerifiedSent(f))
    .sort((a, b) => a.followup_step - b.followup_step);
  const legacySentFollowUps = leadMessages
    .filter((m) => m.kind === "followup" && isVerifiedSent(m))
    .sort((a, b) => (a.step ?? 0) - (b.step ?? 0));
  const useTableFollowUps = Boolean(deps.upsertScheduledFollowUp);

  const followUpsSent = Math.max(sentFollowUpsFromTable.length, legacySentFollowUps.length);
  const activeUnsentTableFollowUps = leadFollowUps.filter(
    (f) => f.status === "scheduled" || f.status === "sending",
  );
  const activeUnsentLegacy = leadMessages.filter(
    (m) =>
      m.kind === "followup" &&
      (m.status === "scheduled" ||
        m.status === "sending" ||
        m.status === "approved" ||
        m.status === "pending_approval" ||
        m.status === "draft"),
  );

  // 1. Strict stop guards (replied, bounced, opted out, do_not_contact, manual stop)
  const stopReason = detectLeadAutoStopReason({
    lead: input.lead,
    leadMessages,
    leadFollowUps,
    replies: input.replies,
    suppressions: input.suppressions,
  });
  if (stopReason) {
    const cancelReason = `Stopped automatically — ${stopReason.toLowerCase()}`;
    const stopStatus = stopStatusForReason(stopReason);
    const toCancelTable = activeUnsentTableFollowUps.map((f) => f.id);
    const toCancelLegacy = activeUnsentLegacy.map((m) => m.id);
    if (toCancelTable.length > 0 && deps.cancelScheduledFollowUps) {
      await deps.cancelScheduledFollowUps(input.ownerId, toCancelTable, stopStatus, cancelReason, nowIso);
    }
    if (toCancelLegacy.length > 0) {
      await deps.cancelMessages(input.ownerId, toCancelLegacy, cancelReason, nowIso);
    }
    return {
      action: "stopped",
      followUpsSent,
      maxFollowUps,
      cancelledIds: [...toCancelTable, ...toCancelLegacy],
      stopReason,
    };
  }

  // 2. Check max limit -> STOP AUTOMATICALLY
  if (followUpsSent >= maxFollowUps) {
    const excessTable = activeUnsentTableFollowUps.filter((f) => f.status !== "sending").map((f) => f.id);
    const excessLegacy = activeUnsentLegacy.filter((m) => m.status !== "sending").map((m) => m.id);
    const completeReason = `Sequence complete (${followUpsSent}/${maxFollowUps} follow-ups sent)`;
    if (excessTable.length > 0 && deps.cancelScheduledFollowUps) {
      await deps.cancelScheduledFollowUps(input.ownerId, excessTable, "cancelled", completeReason, nowIso);
    }
    if (excessLegacy.length > 0) {
      await deps.cancelMessages(input.ownerId, excessLegacy, completeReason, nowIso);
    }
    return {
      action: "completed",
      followUpsSent,
      maxFollowUps,
      cancelledIds: [...excessTable, ...excessLegacy],
    };
  }

  // 3. Respect global auto-follow-up toggle
  if (!autoSettings.autoFollowUpEnabled) {
    return {
      action: "disabled",
      followUpsSent,
      maxFollowUps,
      cancelledIds: [],
    };
  }

  // 4. Must have a confirmed sent initial email (with real gmail_id)
  const initialMessage =
    sentInitials[0] ??
    (isInitialOutreachMessage(input.parentMessage) && isVerifiedSent(input.parentMessage)
      ? input.parentMessage
      : null);
  if (!initialMessage) {
    return {
      action: "no_sent_initial",
      followUpsSent,
      maxFollowUps,
      cancelledIds: [],
    };
  }

  // 5. Respect manually paused legacy row (if caller provided one)
  const pausedRow = activeUnsentLegacy.find((m) => isFollowUpPausedMessage(m));
  if (pausedRow) {
    return {
      action: "paused",
      followUpsSent,
      maxFollowUps,
      scheduledMessage: pausedRow,
      cancelledIds: [],
    };
  }

  // 6. Check if the next follow-up is already scheduled or sending
  const nextFollowUpNumber = followUpsSent + 1; // 1..maxFollowUps
  const nextLegacyStep = nextFollowUpNumber + 1; // 2..6 (for compatibility Message field)

  const existingTableRow = activeUnsentTableFollowUps.find(
    (f) => f.followup_step === nextFollowUpNumber || f.status === "sending",
  );
  if (existingTableRow) {
    return {
      action: "already_scheduled",
      followUpsSent,
      maxFollowUps,
      scheduledFollowUp: existingTableRow,
      cancelledIds: [],
    };
  }
  const existingLegacyScheduled = activeUnsentLegacy.find(
    (m) =>
      (m.status === "scheduled" && Boolean(m.scheduled_for) && m.step === nextLegacyStep) ||
      m.status === "sending",
  );
  if (existingLegacyScheduled) {
    return {
      action: "already_scheduled",
      followUpsSent,
      maxFollowUps,
      scheduledMessage: existingLegacyScheduled,
      cancelledIds: [],
    };
  }

  // 7. Compute next prime window from latest confirmed send
  const sentTimestamps = [
    ...sentInitials.map((m) => ({ sentAt: m.sent_at, threadId: m.thread_id, rfcId: m.rfc_message_id })),
    ...sentFollowUpsFromTable.map((f) => ({ sentAt: f.sent_at, threadId: f.thread_id, rfcId: f.in_reply_to_message_id })),
    ...legacySentFollowUps.map((m) => ({ sentAt: m.sent_at, threadId: m.thread_id, rfcId: m.rfc_message_id })),
  ].sort((a, b) => (b.sentAt ?? "").localeCompare(a.sentAt ?? ""));
  const latestSent = sentTimestamps[0];

  const gapDays = followUpGapDays(autoSettings.cadenceDays, nextFollowUpNumber);
  const baseMs = Date.parse(latestSent?.sentAt ?? input.parentMessage.sent_at ?? input.lead.last_contacted_at ?? "");
  const earliestDueMs = (Number.isFinite(baseMs) ? baseMs : now.getTime()) + gapDays * 86_400_000;
  const snap = snapFollowupToPrimeWindow({
    lead: input.lead,
    campaign: input.campaign ?? null,
    earliestDueMs,
    now,
    fallbackTimeZone: initialMessage.schedule_timezone ?? input.parentMessage.schedule_timezone ?? null,
  });
  const scheduledFor = avoidSlotCollision(snap.scheduledFor, input.bookedSlots ?? []);

  const copy = buildAutoFollowUpCopy({
    lead: input.lead,
    initialMessage,
    followupNumber: nextFollowUpNumber,
    maxFollowUps,
    settings: input.settings,
  });
  const threadId = initialMessage.thread_id || latestSent?.threadId || input.parentMessage.thread_id || null;
  const inReplyTo = initialMessage.rfc_message_id || latestSent?.rfcId || input.parentMessage.rfc_message_id || null;
  const recipientEmail = (input.lead.email_norm || input.lead.email || "").trim().toLowerCase() || null;

  const nextFollowUp: ScheduledFollowUp = {
    id: randomId("fu"),
    owner_id: input.ownerId,
    lead_id: input.lead.id,
    campaign_id: input.lead.campaign_id ?? initialMessage.campaign_id ?? null,
    parent_message_id: initialMessage.id,
    followup_step: nextFollowUpNumber,
    to_email: recipientEmail,
    subject: copy.subject,
    body: copy.body,
    thread_id: threadId,
    in_reply_to_message_id: inReplyTo,
    status: "scheduled",
    scheduled_for: scheduledFor,
    schedule_timezone: snap.timeZone,
    schedule_reason: snap.reason,
    processing_started_at: null,
    send_attempts: 0,
    last_send_error: null,
    gmail_id: null,
    sent_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  };

  const nextMessage: Message = {
    id: nextFollowUp.id,
    lead_id: input.lead.id,
    campaign_id: nextFollowUp.campaign_id,
    step: nextLegacyStep,
    kind: "followup",
    subject: copy.subject,
    body: copy.body,
    angle: `Auto Follow-Up #${nextFollowUpNumber}`,
    rationale: `Same-thread automatic follow-up (+${gapDays}d)`,
    service: initialMessage.service ?? null,
    status: "scheduled",
    gmail_id: null,
    thread_id: threadId,
    rfc_message_id: inReplyTo,
    sent_at: null,
    error: null,
    approved_at: nowIso,
    scheduled_for: scheduledFor,
    schedule_timezone: snap.timeZone,
    schedule_reason: snap.reason,
    processing_started_at: null,
    send_attempts: 0,
    last_send_error: null,
    to_email: recipientEmail,
    created_at: nowIso,
    updated_at: nowIso,
  };

  if (useTableFollowUps && deps.upsertScheduledFollowUp) {
    await deps.upsertScheduledFollowUp(input.ownerId, nextFollowUp);
  } else {
    await deps.upsertMessage(input.ownerId, nextMessage);
  }

  if (input.lead.status === "sent" || input.lead.status === "approved" || input.lead.status === "email_generated") {
    await deps.updateLeadStatus(input.ownerId, input.lead.id, "followup_pending", nowIso);
  }

  return {
    action: "scheduled",
    followUpsSent,
    maxFollowUps,
    scheduledMessage: nextMessage,
    scheduledFollowUp: nextFollowUp,
    cancelledIds: [],
  };
}

/**
 * Convenience server wrapper triggered right after a confirmed send (manual or cron),
 * supporting either an Initial email (`sentMessageId` in `public.messages`) OR a
 * Follow-Up (`sentFollowUpId` in `public.scheduled_followups`).
 */
export async function triggerAutoFollowUpAfterSend(input: {
  ownerId: string;
  sentMessageId?: string;
  sentFollowUpId?: string;
}): Promise<EnsureAutoFollowUpResult | null> {
  if (!supabaseServer || !input.ownerId || (!input.sentMessageId && !input.sentFollowUpId)) return null;
  try {
    const { loadOwnerContext } = await import("../scheduler-server");
    const [context, autoSettings, fuRes] = await Promise.all([
      loadOwnerContext(input.ownerId),
      getAutoFollowUpSettings(input.ownerId),
      supabaseServer
        .from("scheduled_followups")
        .select(SCHEDULED_FOLLOWUP_COLUMNS)
        .eq("owner_id", input.ownerId)
        .limit(2000),
    ]);

    const allFollowUps = ((fuRes.data ?? []) as Row[]).map(scheduledFollowUpFromRow);

    let leadId = "";
    let initialMsg: Message | undefined;
    if (input.sentFollowUpId) {
      const sentFu = allFollowUps.find((f) => f.id === input.sentFollowUpId);
      if (!sentFu || !isVerifiedSent(sentFu)) return null;
      leadId = sentFu.lead_id;
      initialMsg = context.messages.find(
        (m) =>
          (sentFu.parent_message_id && m.id === sentFu.parent_message_id) ||
          (m.lead_id === leadId && isInitialOutreachMessage(m) && isVerifiedSent(m)),
      );
    } else if (input.sentMessageId) {
      const sentMsg = context.messages.find((m) => m.id === input.sentMessageId);
      if (!sentMsg || sentMsg.kind === "reply" || !isVerifiedSent(sentMsg)) return null;
      if (!isInitialOutreachMessage(sentMsg)) return null;
      if (!sentMsg.thread_id) return null;
      leadId = sentMsg.lead_id;
      initialMsg = sentMsg;
    }

    if (!leadId || !initialMsg) return null;
    const lead = context.leads.find((l) => l.id === leadId);
    if (!lead) return null;

    const campaign = lead.campaign_id
      ? context.campaigns.find((c) => c.id === lead.campaign_id) ?? null
      : null;

    const bookedSlots = [
      ...context.messages
        .filter((m) => (m.status === "scheduled" || m.status === "sending") && m.scheduled_for)
        .map((m) => m.scheduled_for as string),
      ...allFollowUps
        .filter((f) => (f.status === "scheduled" || f.status === "sending") && f.scheduled_for)
        .map((f) => f.scheduled_for as string),
    ];

    const { data: fullReplies } = await supabaseServer
      .from("replies")
      .select("lead_id, thread_id, classification, from_email, subject, snippet, body")
      .eq("owner_id", input.ownerId)
      .limit(2000);

    return await ensureNextAutoFollowUp({
      ownerId: input.ownerId,
      lead,
      parentMessage: initialMsg,
      campaign,
      settings: context.settings,
      autoSettings,
      allLeadMessages: context.messages.filter((m) => m.lead_id === lead.id && isInitialOutreachMessage(m)),
      leadFollowUps: allFollowUps.filter((f) => f.lead_id === lead.id),
      replies: (fullReplies ?? []) as unknown as Reply[],
      suppressions: context.suppressions,
      bookedSlots,
    });
  } catch (err) {
    console.warn("[auto-followup] trigger after send failed:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Automatic backfill for already-sent initial emails + cleanup for stopped/maxed leads.
 * Always writes exclusively to `public.scheduled_followups` (never `public.messages`).
 */
export async function backfillAutoFollowUpsForOwner(ownerId: string): Promise<{
  scheduled: number;
  cancelled: number;
}> {
  if (!supabaseServer || !ownerId) return { scheduled: 0, cancelled: 0 };

  await migrateLegacyFollowUpsForOwner(ownerId).catch(() => undefined);

  const [leadsRes, initialsRes, followUpsRes, campaignsRes, repliesRes, suppressionsRes, settingsResult, autoSettings] =
    await Promise.all([
      supabaseServer
        .from("leads")
        .select(
          "id, campaign_id, business, contact_name, contact_name_verified, contact_name_evidence, role, email, email_norm, website, location, status, do_not_contact, updated_at, last_contacted_at",
        )
        .eq("owner_id", ownerId)
        .limit(5000),
      supabaseServer
        .from("messages")
        .select(
          "id, lead_id, campaign_id, step, kind, subject, body, service, status, gmail_id, thread_id, rfc_message_id, sent_at, error, last_send_error, to_email, opened_at, open_count, created_at, updated_at",
        )
        .eq("owner_id", ownerId)
        .eq("kind", "initial")
        .eq("status", "sent")
        .not("gmail_id", "is", null)
        .limit(5000),
      supabaseServer
        .from("scheduled_followups")
        .select(SCHEDULED_FOLLOWUP_COLUMNS)
        .eq("owner_id", ownerId)
        .limit(5000),
      supabaseServer
        .from("campaigns")
        .select("id, name, config, status, instruction, sheet_source, approved_at, updated_at")
        .eq("owner_id", ownerId)
        .limit(500),
      supabaseServer
        .from("replies")
        .select("lead_id, thread_id, classification, from_email, subject, snippet, body, received_at")
        .eq("owner_id", ownerId)
        .limit(2000),
      supabaseServer.from("suppressions").select("email").eq("owner_id", ownerId).limit(5000),
      getSupabaseSettingsServer(ownerId).catch(() => ({ ...DEFAULT_SETTINGS })),
      getAutoFollowUpSettings(ownerId),
    ]);

  const settings: Settings = settingsResult ?? { ...DEFAULT_SETTINGS };
  const replies = (repliesRes.data ?? []) as unknown as Reply[];
  const leads = (leadsRes.data ?? []) as unknown as Lead[];
  const initialMessages = (initialsRes.data ?? []) as unknown as Message[];
  const existingFollowUps = ((followUpsRes.data ?? []) as Row[]).map(scheduledFollowUpFromRow);
  const campaigns = (campaignsRes.data ?? []) as unknown as Campaign[];
  const campaignMap = new Map(campaigns.map((c) => [c.id, c]));
  const suppressions = new Set(
    ((suppressionsRes.data ?? []) as Row[]).map((r) => str(r.email).toLowerCase()).filter(Boolean),
  );

  const initialsByLead = new Map<string, Message[]>();
  for (const m of initialMessages) {
    if (!isInitialOutreachMessage(m)) continue;
    const list = initialsByLead.get(m.lead_id) ?? [];
    list.push(m);
    initialsByLead.set(m.lead_id, list);
  }

  const followUpsByLead = new Map<string, ScheduledFollowUp[]>();
  const bookedSlots: string[] = [];
  for (const f of existingFollowUps) {
    const list = followUpsByLead.get(f.lead_id) ?? [];
    list.push(f);
    followUpsByLead.set(f.lead_id, list);
    if ((f.status === "scheduled" || f.status === "sending") && f.scheduled_for) {
      bookedSlots.push(f.scheduled_for);
    }
  }

  let scheduled = 0;
  let cancelled = 0;
  const pendingUpserts: ScheduledFollowUp[] = [];
  const pendingStops: { ids: string[]; status: ScheduledFollowUpStatus; reason: string }[] = [];

  for (const lead of leads) {
    if (scheduled >= 25) break;
    const leadInitials = (initialsByLead.get(lead.id) ?? []).filter(isVerifiedSent);
    const initialMsg = leadInitials.sort((a, b) => (b.sent_at ?? "").localeCompare(a.sent_at ?? ""))[0];
    if (!initialMsg || !initialMsg.thread_id) continue;

    const leadFollowUps = followUpsByLead.get(lead.id) ?? [];
    const res = await ensureNextAutoFollowUp({
      ownerId,
      lead,
      parentMessage: initialMsg,
      campaign: lead.campaign_id ? campaignMap.get(lead.campaign_id) ?? null : null,
      settings,
      autoSettings,
      allLeadMessages: leadInitials,
      leadFollowUps,
      replies,
      suppressions,
      bookedSlots,
      deps: {
        upsertMessage: async () => undefined,
        cancelMessages: async () => undefined,
        upsertScheduledFollowUp: async (_ownerId, fu) => {
          pendingUpserts.push(fu);
        },
        cancelScheduledFollowUps: async (_ownerId, ids, status, reason) => {
          if (ids.length > 0) pendingStops.push({ ids, status, reason });
        },
        updateLeadStatus: async () => undefined,
      },
    });
    if (res.action === "scheduled") scheduled += 1;
    cancelled += res.cancelledIds.length;
  }

  if (pendingUpserts.length > 0) {
    await supabaseServer
      .from("scheduled_followups")
      .upsert(pendingUpserts.map((f) => ({ ...f, owner_id: ownerId })) as never, { onConflict: "id" });
  }
  const nowIso = new Date().toISOString();
  for (const stop of pendingStops) {
    await supabaseServer
      .from("scheduled_followups")
      .update({
        status: stop.status,
        scheduled_for: null,
        processing_started_at: null,
        last_send_error: stop.reason,
        updated_at: nowIso,
      } as never)
      .eq("owner_id", ownerId)
      .in("id", stop.ids);
  }

  return { scheduled, cancelled };
}

export interface AutoFollowUpActiveRow {
  leadId: string;
  business: string | null;
  contactName: string | null;
  email: string | null;
  location: string | null;
  leadTimeZone: string | null;
  opened: boolean;
  openCount: number;
  followUpsSent: number;
  maxFollowUps: number;
  nextFollowUpNumber: number;
  nextMessageId: string;
  scheduledFor: string | null;
  /** When the parent/initial email was sent — the anchor for the delay. */
  parentSentAt: string | null;
  /** Configured delay for this step, in days after the previous send. */
  delayDays: number | null;
  /** Human anchor, e.g. "3 days after the initial email was sent". */
  delayAnchorLabel: string;
  scheduleReason: string | null;
  paused: boolean;
  subject: string;
  body: string;
  previewLine: string;
  threadHistory: {
    id: string;
    kind: "initial" | "followup" | "reply";
    step: number;
    subject: string | null;
    body: string | null;
    sentAt: string | null;
  }[];
}

export interface AutoFollowUpCompletedRow {
  leadId: string;
  business: string | null;
  email: string | null;
  followUpsSent: number;
  maxFollowUps: number;
  completedAll: boolean;
  lastSentAt: string | null;
  opened: boolean;
  sentItems: {
    id: string;
    followupStep: number;
    subject: string;
    sentAt: string | null;
    gmailId: string | null;
  }[];
}

export interface AutoFollowUpStoppedRow {
  leadId: string;
  business: string | null;
  email: string | null;
  followUpsSent: number;
  maxFollowUps: number;
  reason: AutoSequenceStopReason;
  stoppedAt: string | null;
}

export interface AutoFollowUpFailedRow {
  followUpId: string;
  leadId: string;
  business: string | null;
  email: string | null;
  followupStep: number;
  maxFollowUps: number;
  subject: string;
  body: string;
  lastSendError: string;
  sendAttempts: number;
  failedAt: string | null;
}

export interface FollowUpAutomationState {
  state:
    | "live"
    | "paused_disabled"
    | "blocked_gmail_scope"
    | "blocked_gmail_disconnected"
    | "settings_unavailable"
    | "unknown";
  canSend: boolean;
  reason: string | null;
  reconnectPath: string;
  gmail: GoogleConnectionStatus | null;
}

export interface AutoFollowUpsViewPayload {
  settings: AutoFollowUpSettings;
  /** Truthful automation state: never "live" when Gmail cannot send. */
  automation: FollowUpAutomationState;
  stats: {
    activeCount: number;
    completedCount: number;
    stoppedCount: number;
    failedCount: number;
  };
  active: AutoFollowUpActiveRow[];
  completed: AutoFollowUpCompletedRow[];
  stopped: AutoFollowUpStoppedRow[];
  failed: AutoFollowUpFailedRow[];
}

export function followUpAutomationState(input: {
  settings: AutoFollowUpSettings;
  gmail: GoogleConnectionStatus | null;
}): FollowUpAutomationState {
  const { settings, gmail } = input;
  if (settings.settingsUnavailable) {
    return {
      state: "settings_unavailable",
      canSend: false,
      reason: "Follow-up settings could not be read, so automatic follow-ups are paused.",
      reconnectPath: "/integrations",
      gmail,
    };
  }
  if (!settings.autoFollowUpEnabled) {
    return {
      state: "paused_disabled",
      canSend: false,
      reason: "Automatic follow-ups are turned off.",
      reconnectPath: "/integrations",
      gmail,
    };
  }
  if (!gmail || !gmail.connected) {
    return {
      state: "blocked_gmail_disconnected",
      canSend: false,
      reason: "Gmail is not connected, so follow-ups cannot send. Reconnect Gmail and Sheets from Settings -> Integrations.",
      reconnectPath: "/integrations",
      gmail,
    };
  }
  if (!gmail.canSendGmail) {
    return {
      state: "blocked_gmail_scope",
      canSend: false,
      reason:
        gmail.reason ??
        "Gmail cannot send because this Google connection was granted without send permission. Reconnect Gmail and Sheets from Settings -> Integrations.",
      reconnectPath: "/integrations",
      gmail,
    };
  }
  return { state: "live", canSend: true, reason: null, reconnectPath: "/integrations", gmail };
}

async function loadGmailConnectionStatus(ownerId: string): Promise<GoogleConnectionStatus | null> {
  if (!supabaseServer) return null;
  try {
    const { data, error } = await supabaseServer
      .from("google_connections")
      .select("email, sealed_token")
      .eq("owner_id", ownerId)
      .maybeSingle();
    if (error || !data) {
      return googleConnectionStatus({ configured: true, connected: false, scopes: null });
    }
    const row = data as { email?: string | null; sealed_token?: string | null };
    const record = row.sealed_token ? await openRecord<RefreshRecord>(row.sealed_token) : null;
    if (!record?.refreshToken) {
      return googleConnectionStatus({ configured: true, connected: false, scopes: null });
    }
    return googleConnectionStatus({
      configured: true,
      connected: true,
      email: record.email || row.email || null,
      scopes: Array.isArray(record.scopes) ? record.scopes : null,
    });
  } catch {
    return null;
  }
}

export function followUpDelayAnchorLabel(input: {
  step: number;
  delayDays: number | null;
  parentSentAt: string | null;
}): string {
  const days = input.delayDays;
  const dayText = days === null ? "Scheduled" : `${days} day${days === 1 ? "" : "s"}`;
  const anchor =
    input.step <= 1
      ? "after the initial email was sent"
      : "after the previous follow-up was sent";
  const date = input.parentSentAt ? new Date(input.parentSentAt) : null;
  const dateText =
    date && !Number.isNaN(date.getTime())
      ? ` (${date.toISOString().slice(0, 10)})`
      : "";
  return `${dayText} ${anchor}${dateText}`;
}

export async function buildAutoFollowUpsView(ownerId: string): Promise<AutoFollowUpsViewPayload> {
  if (!supabaseServer) {
    return {
      settings: { ...FAIL_CLOSED_AUTO_FOLLOWUP_SETTINGS },
      automation: followUpAutomationState({
        settings: FAIL_CLOSED_AUTO_FOLLOWUP_SETTINGS,
        gmail: null,
      }),
      stats: { activeCount: 0, completedCount: 0, stoppedCount: 0, failedCount: 0 },
      active: [],
      completed: [],
      stopped: [],
      failed: [],
    };
  }

  // Safely migrate any legacy follow-ups still lingering in `public.messages`
  // into `public.scheduled_followups` before building the view.
  await migrateLegacyFollowUpsForOwner(ownerId).catch(() => undefined);

  const [leadsRes, initialsRes, followUpsRes, repliesRes, autoSettings, settingsResult] = await Promise.all([
    supabaseServer
      .from("leads")
      .select(
        "id, campaign_id, business, contact_name, contact_name_verified, contact_name_evidence, role, email, email_norm, website, location, status, do_not_contact, updated_at, last_contacted_at",
      )
      .eq("owner_id", ownerId)
      .limit(5000),
    supabaseServer
      .from("messages")
      .select(
        "id, lead_id, campaign_id, step, kind, subject, body, service, status, gmail_id, thread_id, rfc_message_id, sent_at, opened_at, open_count, to_email, schedule_timezone, created_at, updated_at",
      )
      .eq("owner_id", ownerId)
      .eq("kind", "initial")
      .eq("status", "sent")
      .not("gmail_id", "is", null)
      .limit(5000),
    supabaseServer
      .from("scheduled_followups")
      .select(SCHEDULED_FOLLOWUP_COLUMNS)
      .eq("owner_id", ownerId)
      .order("followup_step", { ascending: true })
      .limit(5000),
    supabaseServer
      .from("replies")
      .select("lead_id, thread_id, classification, received_at")
      .eq("owner_id", ownerId)
      .limit(2000),
    getAutoFollowUpSettings(ownerId),
    getSupabaseSettingsServer(ownerId).catch(() => ({ ...DEFAULT_SETTINGS })),
  ]);

  const leads = ((leadsRes as { data?: unknown[] })?.data ?? []) as Lead[];
  const initialMessages = ((initialsRes as { data?: unknown[] })?.data ?? []) as Message[];
  const followUps = (((followUpsRes as { data?: Row[] })?.data ?? []) as Row[]).map(scheduledFollowUpFromRow);
  const replies = ((repliesRes as { data?: unknown[] })?.data ?? []) as Reply[];
  const settings: Settings = settingsResult ?? { ...DEFAULT_SETTINGS };

  const initialsByLead = new Map<string, Message[]>();
  for (const m of initialMessages) {
    if (!isInitialOutreachMessage(m)) continue;
    const list = initialsByLead.get(m.lead_id) ?? [];
    list.push(m);
    initialsByLead.set(m.lead_id, list);
  }

  const followUpsByLead = new Map<string, ScheduledFollowUp[]>();
  const bookedSlots: string[] = [];
  for (const f of followUps) {
    const list = followUpsByLead.get(f.lead_id) ?? [];
    list.push(f);
    followUpsByLead.set(f.lead_id, list);
    if ((f.status === "scheduled" || f.status === "sending") && f.scheduled_for) {
      bookedSlots.push(f.scheduled_for);
    }
  }

  // Deterministic backfill ONLY into `public.scheduled_followups` for confirmed sent initial emails
  // that don't yet have their next scheduled follow-up row.
  const now = new Date();
  const inserts: ScheduledFollowUp[] = [];
  if (autoSettings.autoFollowUpEnabled) {
    for (const lead of leads) {
      if (inserts.length >= 25) break;
      if (
        lead.status === "replied" ||
        lead.status === "bounced" ||
        lead.status === "unsubscribed" ||
        lead.status === "suppressed" ||
        lead.do_not_contact
      ) {
        continue;
      }
      const initial = (initialsByLead.get(lead.id) ?? [])
        .filter((m) => isVerifiedSent(m) && Boolean(m.thread_id))
        .sort((a, b) => (b.sent_at ?? "").localeCompare(a.sent_at ?? ""))[0];
      if (!initial) continue;

      const leadFollowUps = followUpsByLead.get(lead.id) ?? [];
      const hasStoppedOrFailed = leadFollowUps.some(
        (f) => f.status === "stopped_replied" || f.status === "stopped_bounced" || f.status === "failed",
      );
      if (hasStoppedOrFailed) continue;

      const activeScheduled = leadFollowUps.some((f) => f.status === "scheduled" || f.status === "sending");
      if (activeScheduled) continue;

      const sentList = leadFollowUps
        .filter((f) => isVerifiedSent(f))
        .sort((a, b) => a.followup_step - b.followup_step);
      const nextStep = sentList.length + 1;
      if (nextStep > autoSettings.maxFollowUps) continue;
      if (leadFollowUps.some((f) => f.followup_step === nextStep && f.status === "cancelled")) continue;

      const latestSent = sentList[sentList.length - 1];
      const baseMs = Date.parse(latestSent?.sent_at ?? initial.sent_at ?? "");
      const gapDays = followUpGapDays(autoSettings.cadenceDays, nextStep);
      const snap = snapFollowupToPrimeWindow({
        lead,
        campaign: null,
        earliestDueMs: (Number.isFinite(baseMs) ? baseMs : now.getTime()) + gapDays * 86_400_000,
        now,
        fallbackTimeZone: initial.schedule_timezone ?? null,
      });
      const scheduledFor = avoidSlotCollision(snap.scheduledFor, bookedSlots);
      const copy = buildAutoFollowUpCopy({
        lead,
        initialMessage: initial,
        followupNumber: nextStep,
        maxFollowUps: autoSettings.maxFollowUps,
        settings,
      });
      const nowIso = now.toISOString();
      const fu: ScheduledFollowUp = {
        id: randomId("fu"),
        owner_id: ownerId,
        lead_id: lead.id,
        campaign_id: initial.campaign_id,
        parent_message_id: initial.id,
        followup_step: nextStep,
        to_email: (lead.email_norm || lead.email || "").toLowerCase() || null,
        subject: copy.subject,
        body: copy.body,
        thread_id: initial.thread_id,
        in_reply_to_message_id: initial.rfc_message_id ?? null,
        status: "scheduled",
        scheduled_for: scheduledFor,
        schedule_timezone: snap.timeZone,
        schedule_reason: snap.reason,
        processing_started_at: null,
        send_attempts: 0,
        last_send_error: null,
        gmail_id: null,
        sent_at: null,
        created_at: nowIso,
        updated_at: nowIso,
      };
      inserts.push(fu);
      leadFollowUps.push(fu);
      followUpsByLead.set(lead.id, leadFollowUps);
    }
    if (inserts.length > 0) {
      const { error: insErr } = await supabaseServer
        .from("scheduled_followups")
        .insert(inserts.map((f) => ({ ...f, owner_id: ownerId })) as never);
      if (!insErr) followUps.push(...inserts);
    }
  }

  // Repair domain-as-name greetings in already-scheduled follow-ups
  // ("Hello calvaryccm.com team,"). Only the greeting line changes; the
  // exact-row guard means a concurrent edit/claim always wins, and the
  // send lane Gatekeeper-rechecks the repaired copy before dispatch.
  {
    const leadById = new Map(leads.map((l) => [l.id, l]));
    let greetingRepairs = 0;
    for (const f of followUps) {
      if (greetingRepairs >= 8) break;
      if (f.status !== "scheduled" || !f.body) continue;
      const lead = leadById.get(f.lead_id);
      if (!lead) continue;
      const repairedBody = repairDomainGreeting(f.body, {
        contactName: lead.contact_name,
        companyName: lead.business,
        role: lead.role,
        verified: Boolean(lead.contact_name_verified && lead.contact_name_evidence?.quote?.trim()),
        website: lead.website,
        email: lead.email,
      });
      if (repairedBody === f.body) continue;
      greetingRepairs += 1;
      const { data: updated, error: repairError } = await supabaseServer
        .from("scheduled_followups")
        .update({ body: repairedBody, updated_at: now.toISOString() } as never)
        .eq("owner_id", ownerId)
        .eq("id", f.id)
        .eq("status", "scheduled")
        .eq("body", f.body)
        .select("id");
      if (!repairError && Array.isArray(updated) && updated.length > 0) {
        f.body = repairedBody;
      }
    }
  }

  // Repair off-prime scheduled follow-ups (e.g. created at 4 AM Lagos by
  // inheriting an early initial send). Later only, exact-row guarded, so a
  // concurrent claim/reschedule always wins and nothing moves earlier.
  if (autoSettings.autoFollowUpEnabled) {
    const leadById = new Map(leads.map((l) => [l.id, l]));
    let snapRepairs = 0;
    for (const f of followUps) {
      if (snapRepairs >= 8) break;
      if (f.status !== "scheduled" || !f.scheduled_for) continue;
      const dueMs = Date.parse(f.scheduled_for);
      // Never move an imminent promise: a follow-up due within 24h keeps
      // its slot even if it sits outside the prime window (e.g. the
      // Christmas-held Mon 28 Dec 15:00 batch, Monday not being a church
      // prime day, was being snapped to Tuesday before it could send).
      if (!Number.isFinite(dueMs) || dueMs <= now.getTime() + 24 * 60 * 60 * 1000) continue;
      const lead = leadById.get(f.lead_id);
      if (!lead) continue;
      const initial = (initialsByLead.get(lead.id) ?? [])[0];
      const snap = snapFollowupToPrimeWindow({
        lead,
        campaign: null,
        earliestDueMs: dueMs,
        now,
        fallbackTimeZone: f.schedule_timezone ?? initial?.schedule_timezone ?? null,
      });
      const snapMs = Date.parse(snap.scheduledFor);
      if (!Number.isFinite(snapMs) || snapMs <= dueMs) continue;
      const others = bookedSlots.filter((slot) => slot !== f.scheduled_for);
      const repairedFor = avoidSlotCollision(snap.scheduledFor, others);
      snapRepairs += 1;
      const { data: updated, error: repairError } = await supabaseServer
        .from("scheduled_followups")
        .update({
          scheduled_for: repairedFor,
          schedule_timezone: snap.timeZone,
          schedule_reason: snap.reason,
          updated_at: now.toISOString(),
        } as never)
        .eq("owner_id", ownerId)
        .eq("id", f.id)
        .eq("status", "scheduled")
        .eq("scheduled_for", f.scheduled_for)
        .select("id");
      if (!repairError && Array.isArray(updated) && updated.length > 0) {
        const idx = bookedSlots.indexOf(f.scheduled_for);
        if (idx >= 0) bookedSlots[idx] = repairedFor;
        f.scheduled_for = repairedFor;
        f.schedule_timezone = snap.timeZone;
        f.schedule_reason = snap.reason;
      }
    }
  }

  const active: AutoFollowUpActiveRow[] = [];
  const completed: AutoFollowUpCompletedRow[] = [];
  const stopped: AutoFollowUpStoppedRow[] = [];
  const failed: AutoFollowUpFailedRow[] = [];

  for (const lead of leads) {
    const leadInitials = (initialsByLead.get(lead.id) ?? []).filter(isVerifiedSent);
    const leadFollowUps = followUpsByLead.get(lead.id) ?? [];
    if (leadInitials.length === 0 && leadFollowUps.length === 0) continue;

    const sentFollowUps = leadFollowUps
      .filter((f) => isVerifiedSent(f))
      .sort((a, b) => a.followup_step - b.followup_step);
    const followUpsSent = sentFollowUps.length;
    const openCount = leadInitials.reduce(
      (sum, m) => sum + Math.max(0, Number(m.open_count ?? 0) || (m.opened_at ? 1 : 0)),
      0,
    );
    const opened = openCount > 0 || leadInitials.some((m) => Boolean(m.opened_at));

    // Failed follow-ups appear in the dedicated Failed tab with Retry
    for (const f of leadFollowUps.filter((row) => row.status === "failed")) {
      failed.push({
        followUpId: f.id,
        leadId: lead.id,
        business: lead.business,
        email: f.to_email ?? lead.email,
        followupStep: f.followup_step,
        maxFollowUps: autoSettings.maxFollowUps,
        subject: f.subject,
        body: f.body,
        lastSendError: f.last_send_error || "Follow-up send failed.",
        sendAttempts: f.send_attempts,
        failedAt: f.updated_at,
      });
    }

    // Stopped sequences (replied, bounced, opted out, cancelled)
    const stoppedRow = leadFollowUps.find(
      (f) => f.status === "stopped_replied" || f.status === "stopped_bounced" || f.status === "cancelled",
    );
    const leadStopReason = detectLeadAutoStopReason({
      lead,
      leadMessages: leadInitials,
      leadFollowUps,
      replies,
      suppressions: new Set<string>(),
    });
    if (leadStopReason || stoppedRow) {
      const reason: AutoSequenceStopReason =
        leadStopReason ??
        (stoppedRow?.status === "stopped_replied"
          ? "Replied"
          : stoppedRow?.status === "stopped_bounced"
            ? "Bounced"
            : "Cancelled");
      const latestReply = replies.find((r) => r.lead_id === lead.id);
      stopped.push({
        leadId: lead.id,
        business: lead.business,
        email: lead.email,
        followUpsSent,
        maxFollowUps: autoSettings.maxFollowUps,
        reason,
        stoppedAt: latestReply?.received_at ?? stoppedRow?.updated_at ?? lead.updated_at,
      });
    }

    // Sent / Completed rows (includes all leads with sent follow-ups or completed maxFollowUps)
    if (sentFollowUps.length > 0) {
      const last = sentFollowUps[sentFollowUps.length - 1];
      completed.push({
        leadId: lead.id,
        business: lead.business,
        email: lead.email,
        followUpsSent,
        maxFollowUps: autoSettings.maxFollowUps,
        completedAll: followUpsSent >= autoSettings.maxFollowUps,
        lastSentAt: last?.sent_at ?? null,
        opened,
        sentItems: sentFollowUps.map((f) => ({
          id: f.id,
          followupStep: f.followup_step,
          subject: f.subject,
          sentAt: f.sent_at,
          gmailId: f.gmail_id,
        })),
      });
    }

    if (leadStopReason) continue;
    if (followUpsSent >= autoSettings.maxFollowUps) continue;

    // Active / Scheduled Follow-Up
    const nextFu = leadFollowUps
      .filter((f) => f.status === "scheduled" || f.status === "sending")
      .sort((a, b) => a.followup_step - b.followup_step)[0];
    if (!nextFu) continue;

    const bodyText = nextFu.body ?? "";
    const previewSource = bodyText
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !/^(hi|hello|hey|dear)\b/i.test(l))
      .join(" ");

    const threadHistory: AutoFollowUpActiveRow["threadHistory"] = [
      ...leadInitials.map((m) => ({
        id: m.id,
        kind: "initial" as const,
        step: 1,
        subject: m.subject,
        body: m.body,
        sentAt: m.sent_at,
      })),
      ...sentFollowUps.map((f) => ({
        id: f.id,
        kind: "followup" as const,
        step: f.followup_step + 1,
        subject: f.subject,
        body: f.body,
        sentAt: f.sent_at,
      })),
    ].sort((a, b) => (a.sentAt ?? "").localeCompare(b.sentAt ?? ""));

    active.push({
      leadId: lead.id,
      business: lead.business,
      contactName: lead.contact_name,
      email: nextFu.to_email ?? lead.email,
      location: lead.location,
      leadTimeZone: nextFu.schedule_timezone ?? null,
      opened,
      openCount,
      followUpsSent,
      maxFollowUps: autoSettings.maxFollowUps,
      nextFollowUpNumber: nextFu.followup_step,
      nextMessageId: nextFu.id,
      scheduledFor: nextFu.scheduled_for ?? null,
      parentSentAt:
        (nextFu.followup_step <= 1
          ? leadInitials.find((m) => m.status === "sent")?.sent_at
          : sentFollowUps[sentFollowUps.length - 1]?.sent_at) ?? null,
      delayDays: autoSettings.cadenceDays[nextFu.followup_step - 1] ?? null,
      delayAnchorLabel: followUpDelayAnchorLabel({
        step: nextFu.followup_step,
        delayDays: autoSettings.cadenceDays[nextFu.followup_step - 1] ?? null,
        parentSentAt:
          (nextFu.followup_step <= 1
            ? leadInitials.find((m) => m.status === "sent")?.sent_at
            : sentFollowUps[sentFollowUps.length - 1]?.sent_at) ?? null,
      }),
      scheduleReason: nextFu.schedule_reason ?? null,
      paused: false,
      subject: nextFu.subject || buildSameThreadSubject(leadInitials[0]?.subject),
      body: bodyText,
      previewLine: previewSource.slice(0, 140) || bodyText.slice(0, 140),
      threadHistory,
    });
  }

  active.sort((a, b) => (a.scheduledFor ?? "9999").localeCompare(b.scheduledFor ?? "9999"));
  completed.sort((a, b) => {
    if (a.completedAll !== b.completedAll) return a.completedAll ? -1 : 1;
    return (b.lastSentAt ?? "").localeCompare(a.lastSentAt ?? "");
  });
  stopped.sort((a, b) => (b.stoppedAt ?? "").localeCompare(a.stoppedAt ?? ""));
  failed.sort((a, b) => (b.failedAt ?? "").localeCompare(a.failedAt ?? ""));

  const gmail = await loadGmailConnectionStatus(ownerId);
  return {
    settings: autoSettings,
    automation: followUpAutomationState({ settings: autoSettings, gmail }),
    stats: {
      activeCount: active.length,
      completedCount: countFinishedFollowUps(completed),
      stoppedCount: stopped.length,
      failedCount: failed.length,
    },
    active,
    completed,
    stopped,
    failed,
  };
}
