/**
 * 100% Automatic Same-Thread Follow-Up Engine.
 *
 * Every confirmed sent initial email automatically enters the sequence:
 *   Initial (step 1) -> Follow-Up #1 (step 2, +1d after initial)
 *                    -> Follow-Up #2 (step 3, +3d after FU1)
 *                    -> Follow-Up #3 (step 4, +5d after FU2)
 *                    -> Follow-Up #4 (step 5, +7d after FU3)
 *                    -> Follow-Up #5 (step 6, +14d after FU4)
 *                    -> STOP automatically at maxFollowUps (default 5, configurable 1–5)
 *
 * Strict stop safety guards abort/cancel immediately on:
 *   - Genuine non-bounce reply (on lead or thread)
 *   - Bounce / failed delivery notice
 *   - Opt-out / unsubscribed / suppressed / do_not_contact
 *   - User manual pause or permanent stop
 *   - Reaching maxFollowUps
 */

import { randomId } from "../crypto";
import { safeGreeting } from "../contact-name";
import { isBounceOrDaemonMessage } from "../gmail-bounce";
import { enforceSingleCanonicalSignOff } from "../outreach-rules";
import { snapFollowupToPrimeWindow, staggerGapMinutes } from "../scheduler-plan";
import { isVerifiedSent } from "../send-counts";
import { getSupabaseSettingsServer, supabaseServer } from "../supabase-server";
import { DEFAULT_SETTINGS, type Campaign, type Lead, type Message, type Reply, type Settings } from "../types";

export interface AutoFollowUpSettings {
  autoFollowUpEnabled: boolean;
  maxFollowUps: number;
  cadenceDays: number[];
}

export const DEFAULT_AUTO_FOLLOWUP_SETTINGS: AutoFollowUpSettings = {
  autoFollowUpEnabled: true,
  maxFollowUps: 5,
  cadenceDays: [1, 3, 5, 7, 14],
};

export const PAUSED_REASON_MARKER = "Paused by user";
export const STOPPED_MANUAL_MARKER = "Stopped manually from Follow-ups";

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function normalizeAutoFollowUpSettings(
  raw?: Partial<AutoFollowUpSettings> | null,
): AutoFollowUpSettings {
  const maxFollowUps = clampInt(
    raw?.maxFollowUps,
    1,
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

export async function getAutoFollowUpSettings(ownerId: string): Promise<AutoFollowUpSettings> {
  if (!supabaseServer || !ownerId) return { ...DEFAULT_AUTO_FOLLOWUP_SETTINGS };
  try {
    const { data } = await supabaseServer
      .from("knowledge")
      .select("content")
      .eq("id", settingsDocId(ownerId))
      .eq("owner_id", ownerId)
      .maybeSingle();
    const raw = (data as { content?: string } | null)?.content;
    if (!raw) return { ...DEFAULT_AUTO_FOLLOWUP_SETTINGS };
    return normalizeAutoFollowUpSettings(JSON.parse(raw) as Partial<AutoFollowUpSettings>);
  } catch {
    return { ...DEFAULT_AUTO_FOLLOWUP_SETTINGS };
  }
}

export async function saveAutoFollowUpSettings(
  ownerId: string,
  patch: Partial<AutoFollowUpSettings>,
): Promise<AutoFollowUpSettings> {
  const current = await getAutoFollowUpSettings(ownerId);
  const merged = normalizeAutoFollowUpSettings({ ...current, ...patch });
  if (supabaseServer && ownerId) {
    try {
      await supabaseServer.from("knowledge").upsert(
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
    } catch {
      /* non-blocking */
    }
  }
  return merged;
}

export function isFollowUpPausedMessage(msg: Pick<Message, "status" | "schedule_reason" | "gatekeeper_report">): boolean {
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

function cleanOrgName(raw: string | null | undefined): string {
  const cleaned = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || /\.[a-z]{2,}$/i.test(cleaned)) return "your team";
  return cleaned;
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
  lead: Pick<Lead, "business" | "contact_name" | "role" | "contact_name_verified">;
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
  });
  const org = cleanOrgName(input.lead.business);
  const isFinal = input.followupNumber >= 5 || (input.followupNumber >= input.maxFollowUps && input.followupNumber > 1);

  let middle: string;
  if (input.followupNumber === 1) {
    // +1d ultra-short bump
    middle =
      "Just wanted to make sure my note below didn't get buried. Happy to send over that quick homepage idea if helpful.";
  } else if (isFinal) {
    // +14d (or final step) warm close-the-loop goodbye
    middle =
      org === "your team"
        ? "I won't keep crowding your inbox—just leaving this thread here in case a cleaner site ever comes up down the road. Wishing you and your community a great month."
        : `I won't keep crowding your inbox—just leaving this thread here in case a cleaner site for ${org} ever comes up down the road. Wishing you and your community a great month.`;
  } else if (input.followupNumber === 2) {
    // +3d friendly check-in with easy out
    middle =
      org === "your team"
        ? "Wanted to gently check back in in case your week got busy. Even a quick 'not right now' helps me know where things stand—no pressure at all."
        : `Wanted to gently check back in in case the week got busy at ${org}. Even a quick 'not right now' helps me know where things stand—no pressure at all.`;
  } else if (input.followupNumber === 3) {
    // +5d brief value reminder referencing org name naturally
    middle =
      org === "your team"
        ? "Just circling back briefly. If giving visitors an easier, calmer experience on your website is on your mind this season, I'd still be glad to share a quick, no-obligation preview."
        : `Just circling back briefly for ${org}. If making first-time visitors feel welcome online on ${org}'s website is on your mind this season, I'd still be glad to share a quick, no-obligation preview.`;
  } else {
    // +7d calm one-line question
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
  | "Do not contact";

export function detectLeadAutoStopReason(input: {
  lead: Pick<Lead, "id" | "email" | "email_norm" | "status" | "do_not_contact">;
  leadMessages: Pick<Message, "id" | "kind" | "status" | "thread_id" | "error" | "last_send_error">[];
  replies?: Pick<Reply, "lead_id" | "thread_id" | "classification" | "from_email" | "subject" | "snippet" | "body">[];
  suppressions?: Set<string>;
}): AutoSequenceStopReason | null {
  const { lead, leadMessages } = input;
  const email = (lead.email_norm || lead.email || "").trim().toLowerCase();

  const realReplies = (input.replies ?? []).filter(isNonBounceReplyRow);
  const threadIds = new Set(leadMessages.map((m) => m.thread_id).filter(Boolean) as string[]);
  const hasReply =
    lead.status === "replied" ||
    realReplies.some(
      (r) => r.lead_id === lead.id || (r.thread_id && threadIds.has(r.thread_id)),
    );
  if (hasReply) return "Replied";

  const hasBouncedMsg = leadMessages.some(
    (m) =>
      m.status === "bounced" ||
      (m.status === "failed" && /bounce|address not found|undeliverable|550\s+5\.1\.1/i.test(`${m.last_send_error ?? ""} ${m.error ?? ""}`)),
  );
  if (lead.status === "bounced" || hasBouncedMsg) return "Bounced";

  if (lead.status === "unsubscribed" || lead.status === "suppressed" || (email && input.suppressions?.has(email))) {
    const manualStop = leadMessages.some((m) => (m.error ?? "").includes(STOPPED_MANUAL_MARKER));
    return manualStop ? "Manually stopped" : "Opted out";
  }

  if (lead.do_not_contact) return "Do not contact";

  if (lead.status === "converted" || lead.status === "disqualified") {
    return "Manually stopped";
  }

  if (leadMessages.some((m) => m.kind === "followup" && m.status === "cancelled" && (m.error ?? "").includes(STOPPED_MANUAL_MARKER))) {
    return "Manually stopped";
  }

  return null;
}

export interface EnsureAutoFollowUpDeps {
  upsertMessage: (ownerId: string, message: Message) => Promise<void>;
  cancelMessages: (ownerId: string, messageIds: string[], reason: string, nowIso: string) => Promise<void>;
  updateLeadStatus: (ownerId: string, leadId: string, status: string, nowIso: string) => Promise<void>;
}

export interface EnsureAutoFollowUpInput {
  ownerId: string;
  lead: Lead;
  parentMessage: Message;
  campaign?: Campaign | null;
  settings: Settings;
  autoSettings?: AutoFollowUpSettings;
  allLeadMessages: Message[];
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
  cancelledIds: string[];
  stopReason?: string;
}

function defaultEnsureDeps(): EnsureAutoFollowUpDeps {
  return {
    upsertMessage: async (ownerId, message) => {
      if (!supabaseServer) return;
      await supabaseServer.from("messages").upsert(
        {
          id: message.id,
          owner_id: ownerId,
          lead_id: message.lead_id,
          campaign_id: message.campaign_id,
          step: message.step,
          kind: message.kind,
          subject: message.subject,
          body: message.body,
          angle: message.angle,
          rationale: message.rationale,
          service: message.service,
          status: message.status,
          gmail_id: message.gmail_id,
          thread_id: message.thread_id,
          rfc_message_id: message.rfc_message_id,
          sent_at: message.sent_at,
          error: message.error,
          approved_at: message.approved_at,
          scheduled_for: message.scheduled_for,
          schedule_timezone: message.schedule_timezone,
          schedule_reason: message.schedule_reason,
          processing_started_at: null,
          send_attempts: 0,
          last_send_error: null,
          to_email: message.to_email,
          created_at: message.created_at,
          updated_at: message.updated_at,
        } as never,
        { onConflict: "id" },
      );
    },
    cancelMessages: async (ownerId, messageIds, reason, nowIso) => {
      if (!supabaseServer || messageIds.length === 0) return;
      await supabaseServer
        .from("messages")
        .update({
          status: "cancelled",
          scheduled_for: null,
          schedule_timezone: null,
          schedule_reason: null,
          processing_started_at: null,
          error: reason,
          last_send_error: reason,
          updated_at: nowIso,
        } as never)
        .eq("owner_id", ownerId)
        .in("id", messageIds);
    },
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

function avoidSlotCollision(iso: string, bookedSlots: string[]): string {
  if (bookedSlots.length === 0) return iso;
  const booked = new Set(
    bookedSlots
      .map((s) => {
        const ms = Date.parse(s);
        return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
      })
      .filter(Boolean),
  );
  let atMs = Date.parse(iso);
  if (!Number.isFinite(atMs)) return iso;
  for (let i = 0; i < 60; i += 1) {
    const candidate = new Date(atMs).toISOString();
    if (!booked.has(candidate)) {
      bookedSlots.push(candidate);
      return candidate;
    }
    atMs += staggerGapMinutes(i) * 60_000;
  }
  return new Date(atMs).toISOString();
}

/**
 * Core automatic follow-up chainer.
 *
 * Idempotent: safe to call right after any initial or follow-up email sends,
 * during backfill on `/followups` load, or on cron sweeps.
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
  const sentInitials = leadMessages
    .filter((m) => m.kind === "initial" && isVerifiedSent(m))
    .sort((a, b) => (a.sent_at ?? "").localeCompare(b.sent_at ?? ""));
  const sentFollowUps = leadMessages
    .filter((m) => m.kind === "followup" && isVerifiedSent(m))
    .sort((a, b) => (a.step ?? 0) - (b.step ?? 0));

  const followUpsSent = sentFollowUps.length;
  const activeUnsentFollowUps = leadMessages.filter(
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
    replies: input.replies,
    suppressions: input.suppressions,
  });
  if (stopReason) {
    const toCancel = activeUnsentFollowUps.map((m) => m.id);
    if (toCancel.length > 0) {
      await deps.cancelMessages(
        input.ownerId,
        toCancel,
        `Stopped automatically — ${stopReason.toLowerCase()}`,
        nowIso,
      );
    }
    return {
      action: "stopped",
      followUpsSent,
      maxFollowUps,
      cancelledIds: toCancel,
      stopReason,
    };
  }

  // 2. Check max limit -> STOP AUTOMATICALLY
  if (followUpsSent >= maxFollowUps) {
    const excessIds = activeUnsentFollowUps
      .filter((m) => m.status !== "sending")
      .map((m) => m.id);
    if (excessIds.length > 0) {
      await deps.cancelMessages(
        input.ownerId,
        excessIds,
        `Sequence complete (${followUpsSent}/${maxFollowUps} follow-ups sent)`,
        nowIso,
      );
    }
    return {
      action: "completed",
      followUpsSent,
      maxFollowUps,
      cancelledIds: excessIds,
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
  const initialMessage = sentInitials[0] ?? (input.parentMessage.kind === "initial" && isVerifiedSent(input.parentMessage) ? input.parentMessage : null);
  if (!initialMessage) {
    return {
      action: "no_sent_initial",
      followUpsSent,
      maxFollowUps,
      cancelledIds: [],
    };
  }

  // 5. Respect manually paused follow-up row
  const pausedRow = activeUnsentFollowUps.find((m) => isFollowUpPausedMessage(m));
  if (pausedRow) {
    return {
      action: "paused",
      followUpsSent,
      maxFollowUps,
      scheduledMessage: pausedRow,
      cancelledIds: [],
    };
  }

  // 6. Check if the next follow-up is already scheduled
  const nextFollowUpNumber = followUpsSent + 1;
  const nextStep = nextFollowUpNumber + 1; // step 1 = initial, step 2 = FU#1, step 3 = FU#2, ...
  const existingScheduled = activeUnsentFollowUps.find(
    (m) => m.status === "scheduled" && Boolean(m.scheduled_for) && m.step === nextStep,
  );
  if (existingScheduled) {
    return {
      action: "already_scheduled",
      followUpsSent,
      maxFollowUps,
      scheduledMessage: existingScheduled,
      cancelledIds: [],
    };
  }
  const existingInFlight = activeUnsentFollowUps.find((m) => m.status === "sending");
  if (existingInFlight) {
    return {
      action: "already_scheduled",
      followUpsSent,
      maxFollowUps,
      scheduledMessage: existingInFlight,
      cancelledIds: [],
    };
  }

  // 7. Compute next prime window from latest confirmed send
  const allConfirmedSent = [...sentInitials, ...sentFollowUps].sort((a, b) =>
    (b.sent_at ?? "").localeCompare(a.sent_at ?? ""),
  );
  const latestSent = allConfirmedSent[0] ?? input.parentMessage;
  const gapDays =
    autoSettings.cadenceDays[nextFollowUpNumber - 1] ??
    autoSettings.cadenceDays[autoSettings.cadenceDays.length - 1] ??
    3;
  const baseMs = Date.parse(latestSent.sent_at ?? input.lead.last_contacted_at ?? "");
  const earliestDueMs = (Number.isFinite(baseMs) ? baseMs : now.getTime()) + gapDays * 86_400_000;
  const snap = snapFollowupToPrimeWindow({
    lead: input.lead,
    campaign: input.campaign ?? null,
    earliestDueMs,
    now,
  });
  const scheduledFor = avoidSlotCollision(snap.scheduledFor, input.bookedSlots ?? []);

  // 8. Reuse an unscheduled draft/pending/approved row at this step, or create a fresh one
  const reusable = activeUnsentFollowUps.find(
    (m) => m.step === nextStep && m.status !== "scheduled" && m.status !== "sending",
  );
  const copy = buildAutoFollowUpCopy({
    lead: input.lead,
    initialMessage,
    followupNumber: nextFollowUpNumber,
    maxFollowUps,
    settings: input.settings,
  });
  const threadId = latestSent.thread_id || initialMessage.thread_id || input.parentMessage.thread_id || null;
  const recipientEmail = (input.lead.email_norm || input.lead.email || "").trim().toLowerCase() || null;

  const nextMessage: Message = reusable
    ? {
        ...reusable,
        subject: reusable.subject?.trim() ? buildSameThreadSubject(reusable.subject) : copy.subject,
        body: reusable.body?.trim() ? reusable.body : copy.body,
        status: "scheduled",
        thread_id: threadId,
        to_email: reusable.to_email ?? recipientEmail,
        approved_at: reusable.approved_at ?? nowIso,
        scheduled_for: scheduledFor,
        schedule_timezone: snap.timeZone,
        schedule_reason: snap.reason,
        error: null,
        last_send_error: null,
        processing_started_at: null,
        updated_at: nowIso,
      }
    : {
        id: randomId("msg"),
        lead_id: input.lead.id,
        campaign_id: input.lead.campaign_id ?? initialMessage.campaign_id ?? null,
        step: nextStep,
        kind: "followup",
        subject: copy.subject,
        body: copy.body,
        angle: `Auto Follow-Up #${nextFollowUpNumber}`,
        rationale: `Same-thread automatic follow-up (+${gapDays}d)`,
        service: initialMessage.service ?? null,
        status: "scheduled",
        gmail_id: null,
        thread_id: threadId,
        rfc_message_id: null,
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

  await deps.upsertMessage(input.ownerId, nextMessage);
  if (input.lead.status === "sent" || input.lead.status === "approved" || input.lead.status === "email_generated") {
    await deps.updateLeadStatus(input.ownerId, input.lead.id, "followup_pending", nowIso);
  }

  return {
    action: "scheduled",
    followUpsSent,
    maxFollowUps,
    scheduledMessage: nextMessage,
    cancelledIds: [],
  };
}

/**
 * Convenience server wrapper triggered right after a confirmed send (manual or cron).
 */
export async function triggerAutoFollowUpAfterSend(input: {
  ownerId: string;
  sentMessageId: string;
}): Promise<EnsureAutoFollowUpResult | null> {
  if (!supabaseServer || !input.ownerId || !input.sentMessageId) return null;
  try {
    const { loadOwnerContext } = await import("../scheduler-server");
    const [context, autoSettings] = await Promise.all([
      loadOwnerContext(input.ownerId),
      getAutoFollowUpSettings(input.ownerId),
    ]);
    const sentMessage = context.messages.find((m) => m.id === input.sentMessageId);
    if (!sentMessage || sentMessage.kind === "reply" || !isVerifiedSent(sentMessage)) return null;
    const lead = context.leads.find((l) => l.id === sentMessage.lead_id);
    if (!lead) return null;
    const campaign = lead.campaign_id
      ? context.campaigns.find((c) => c.id === lead.campaign_id) ?? null
      : null;
    const bookedSlots = context.messages
      .filter((m) => (m.status === "scheduled" || m.status === "sending") && m.scheduled_for)
      .map((m) => m.scheduled_for as string);

    const { data: fullReplies } = await supabaseServer
      .from("replies")
      .select("lead_id, thread_id, classification, from_email, subject, snippet, body")
      .eq("owner_id", input.ownerId)
      .limit(2000);

    return await ensureNextAutoFollowUp({
      ownerId: input.ownerId,
      lead,
      parentMessage: sentMessage,
      campaign,
      settings: context.settings,
      autoSettings,
      allLeadMessages: context.messages.filter((m) => m.lead_id === lead.id),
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
 * Runs on `/followups` load and on cron ticks so existing sent prospects enter
 * the automatic sequence seamlessly with exact date/time + message preview.
 */
export async function backfillAutoFollowUpsForOwner(ownerId: string): Promise<{
  scheduled: number;
  cancelled: number;
}> {
  if (!supabaseServer || !ownerId) return { scheduled: 0, cancelled: 0 };
  const [leadsRes, messagesRes, campaignsRes, repliesRes, settingsResult, autoSettings] = await Promise.all([
    supabaseServer.from("leads").select("id, campaign_id, business, contact_name, contact_name_verified, role, email, email_norm, location, status, do_not_contact, updated_at, last_contacted_at").eq("owner_id", ownerId).limit(5000),
    supabaseServer.from("messages").select("id, lead_id, campaign_id, step, kind, subject, body, angle, rationale, service, status, gmail_id, thread_id, rfc_message_id, sent_at, error, approved_at, scheduled_for, schedule_timezone, schedule_reason, processing_started_at, send_attempts, last_send_error, to_email, opened_at, last_opened_at, open_count, gatekeeper_report, created_at, updated_at").eq("owner_id", ownerId).limit(5000),
    supabaseServer.from("campaigns").select("id, name, config, status, instruction, sheet_source, approved_at, updated_at").eq("owner_id", ownerId).limit(500),
    supabaseServer.from("replies").select("lead_id, thread_id, classification, from_email, subject, snippet, body, received_at").eq("owner_id", ownerId).limit(2000),
    getSupabaseSettingsServer(ownerId).catch(() => ({ ...DEFAULT_SETTINGS })),
    getAutoFollowUpSettings(ownerId),
  ]);
  const settings: Settings = settingsResult ?? { ...DEFAULT_SETTINGS };

  const replies = (repliesRes.data ?? []) as unknown as Reply[];
  const leads = (leadsRes.data ?? []) as unknown as Lead[];
  const messages = (messagesRes.data ?? []) as unknown as Message[];
  const campaigns = (campaignsRes.data ?? []) as unknown as Campaign[];
  const campaignMap = new Map(campaigns.map((c) => [c.id, c]));
  const msgsByLead = new Map<string, Message[]>();
  const bookedSlots: string[] = [];

  for (const m of messages) {
    const list = msgsByLead.get(m.lead_id) ?? [];
    list.push(m);
    msgsByLead.set(m.lead_id, list);
    if ((m.status === "scheduled" || m.status === "sending") && m.scheduled_for) {
      bookedSlots.push(m.scheduled_for);
    }
  }

  let scheduled = 0;
  let cancelled = 0;
  const pendingUpserts: Message[] = [];
  const pendingCancels: string[] = [];

  for (const lead of leads) {
    if (scheduled >= 25) break;
    const leadMessages = msgsByLead.get(lead.id) ?? [];
    const confirmedSentInitials = leadMessages
      .filter((m) => m.kind === "initial" && isVerifiedSent(m))
      .sort((a, b) => (b.sent_at ?? "").localeCompare(a.sent_at ?? ""));
    if (confirmedSentInitials.length === 0) continue;

    const latestSent =
      leadMessages
        .filter((m) => m.kind !== "reply" && isVerifiedSent(m))
        .sort((a, b) => (b.sent_at ?? "").localeCompare(a.sent_at ?? ""))[0] ??
      confirmedSentInitials[0];

    const res = await ensureNextAutoFollowUp({
      ownerId,
      lead,
      parentMessage: latestSent,
      campaign: lead.campaign_id ? campaignMap.get(lead.campaign_id) ?? null : null,
      settings,
      autoSettings,
      allLeadMessages: leadMessages,
      replies,
      suppressions: new Set<string>(),
      bookedSlots,
      deps: {
        upsertMessage: async (_ownerId, message) => { pendingUpserts.push(message); },
        cancelMessages: async (_ownerId, ids) => { pendingCancels.push(...ids); },
        updateLeadStatus: async () => { /* batch path intentionally defers lead status */ },
      },
    });
    if (res.action === "scheduled") scheduled += 1;
    cancelled += res.cancelledIds.length;
  }

  if (pendingUpserts.length > 0) {
    await supabaseServer.from("messages").upsert(
      pendingUpserts.map((message) => ({ ...message, owner_id: ownerId, processing_started_at: null })) as never,
      { onConflict: "id" },
    );
  }
  if (pendingCancels.length > 0) {
    await supabaseServer.from("messages").update({ status: "cancelled", scheduled_for: null, processing_started_at: null, updated_at: new Date().toISOString() } as never).eq("owner_id", ownerId).in("id", pendingCancels);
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
  lastSentAt: string | null;
  opened: boolean;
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

export interface AutoFollowUpsViewPayload {
  settings: AutoFollowUpSettings;
  stats: {
    activeCount: number;
    completedCount: number;
    stoppedCount: number;
  };
  active: AutoFollowUpActiveRow[];
  completed: AutoFollowUpCompletedRow[];
  stopped: AutoFollowUpStoppedRow[];
}

export async function buildAutoFollowUpsView(ownerId: string): Promise<AutoFollowUpsViewPayload> {
  const autoSettings = { ...DEFAULT_AUTO_FOLLOWUP_SETTINGS };
  const [leadsRes, messagesRes] = await Promise.all([
    supabaseServer?.from("leads").select("id, campaign_id, business, contact_name, contact_name_verified, role, email, email_norm, location, status, do_not_contact, updated_at, last_contacted_at").eq("owner_id", ownerId).limit(5000),
    supabaseServer?.from("messages").select("id, lead_id, campaign_id, step, kind, subject, body, status, gmail_id, thread_id, sent_at, error, last_send_error, scheduled_for, schedule_timezone, schedule_reason, gatekeeper_report, opened_at, open_count, updated_at, created_at, to_email").eq("owner_id", ownerId).limit(5000),
  ]);

  const leads = ((leadsRes as { data?: unknown[] })?.data ?? []) as Lead[];
  const messages = ((messagesRes as { data?: unknown[] })?.data ?? []) as Message[];
  const msgsByLead = new Map<string, Message[]>();
  for (const message of messages) {
    const list = msgsByLead.get(message.lead_id) ?? [];
    list.push(message);
    msgsByLead.set(message.lead_id, list);
  }

  // Fast deterministic backfill: no LLM, Gmail, replies query, or per-row write.
  // The lead status/message history is sufficient for the GET view; the normal
  // send-time reply/bounce guards remain authoritative before dispatch.
  const now = new Date();
  const inserts: Message[] = [];
  const bookedSlots = messages
    .filter((m) => (m.status === "scheduled" || m.status === "sending") && m.scheduled_for)
    .map((m) => m.scheduled_for as string);
  for (const lead of leads) {
    if (inserts.length >= 25 || lead.status === "replied" || lead.status === "bounced" || lead.do_not_contact) continue;
    const leadMessages = msgsByLead.get(lead.id) ?? [];
    const initial = leadMessages
      .filter((m) => m.kind === "initial" && isVerifiedSent(m))
      .sort((a, b) => (b.sent_at ?? "").localeCompare(a.sent_at ?? ""))[0];
    if (!initial) continue;
    const followups = leadMessages.filter((m) => m.kind === "followup");
    const nextNumber = followups.filter(isVerifiedSent).length + 1;
    if (nextNumber > autoSettings.maxFollowUps || followups.some((m) => m.status === "scheduled" || m.status === "sending" || isFollowUpPausedMessage(m))) continue;
    const copy = buildAutoFollowUpCopy({ lead, initialMessage: initial, followupNumber: nextNumber, maxFollowUps: autoSettings.maxFollowUps, settings: DEFAULT_SETTINGS });
    const baseMs = Date.parse(initial.sent_at ?? "");
    const snap = snapFollowupToPrimeWindow({ lead, campaign: null, earliestDueMs: (Number.isFinite(baseMs) ? baseMs : now.getTime()) + autoSettings.cadenceDays[nextNumber - 1] * 86_400_000, now });
    const scheduledFor = avoidSlotCollision(snap.scheduledFor, bookedSlots);
    const message: Message = {
      id: randomId("msg"), ownerId, lead_id: lead.id, campaign_id: initial.campaign_id, step: nextNumber + 1, kind: "followup",
      subject: copy.subject, body: copy.body, angle: `Auto Follow-Up #${nextNumber}`, rationale: `Same-thread automatic follow-up (+${autoSettings.cadenceDays[nextNumber - 1]}d)`, service: initial.service,
      status: "scheduled", gmail_id: null, thread_id: initial.thread_id, rfc_message_id: null, sent_at: null, error: null, approved_at: now.toISOString(), scheduled_for: scheduledFor,
      schedule_timezone: snap.timeZone, schedule_reason: snap.reason, processing_started_at: null, send_attempts: 0, last_send_error: null, to_email: (lead.email_norm || lead.email || "").toLowerCase() || null,
      created_at: now.toISOString(), updated_at: now.toISOString(),
    };
    inserts.push(message);
    leadMessages.push(message);
    msgsByLead.set(lead.id, leadMessages);
  }
  if (inserts.length && supabaseServer) {
    const { error } = await supabaseServer.from("messages").insert(inserts.map((m) => ({ ...m, owner_id: ownerId })) as never);
    if (error) throw new Error(error.message);
    messages.push(...inserts);
  }

  const replies: Reply[] = [];
  const context = { leads, messages, suppressions: new Set<string>() };

  const active: AutoFollowUpActiveRow[] = [];
  const completed: AutoFollowUpCompletedRow[] = [];
  const stopped: AutoFollowUpStoppedRow[] = [];

  for (const lead of context.leads) {
    const leadMessages = msgsByLead.get(lead.id) ?? [];
    const confirmedSent = leadMessages
      .filter((m) => m.kind !== "reply" && isVerifiedSent(m))
      .sort((a, b) => (a.sent_at ?? "").localeCompare(b.sent_at ?? ""));
    if (confirmedSent.length === 0) continue;

    const sentFollowUps = confirmedSent.filter((m) => m.kind === "followup");
    const followUpsSent = sentFollowUps.length;
    const openCount = confirmedSent.reduce(
      (sum, m) => sum + Math.max(0, Number(m.open_count ?? 0) || (m.opened_at ? 1 : 0)),
      0,
    );
    const opened = openCount > 0 || confirmedSent.some((m) => Boolean(m.opened_at));

    const stopReason = detectLeadAutoStopReason({
      lead,
      leadMessages,
      replies,
      suppressions: context.suppressions,
    });
    if (stopReason) {
      const latestReply = replies.find((r) => r.lead_id === lead.id);
      stopped.push({
        leadId: lead.id,
        business: lead.business,
        email: lead.email,
        followUpsSent,
        maxFollowUps: autoSettings.maxFollowUps,
        reason: stopReason,
        stoppedAt: latestReply?.received_at ?? lead.updated_at,
      });
      continue;
    }

    if (followUpsSent >= autoSettings.maxFollowUps) {
      const last = confirmedSent[confirmedSent.length - 1];
      completed.push({
        leadId: lead.id,
        business: lead.business,
        email: lead.email,
        followUpsSent,
        maxFollowUps: autoSettings.maxFollowUps,
        lastSentAt: last?.sent_at ?? null,
        opened,
      });
      continue;
    }

    const nextMsg = leadMessages
      .filter(
        (m) =>
          m.kind === "followup" &&
          (m.status === "scheduled" || m.status === "sending" || isFollowUpPausedMessage(m)),
      )
      .sort((a, b) => (a.step ?? 0) - (b.step ?? 0))[0];

    if (!nextMsg) continue;

    const paused = isFollowUpPausedMessage(nextMsg);
    const bodyText = nextMsg.body ?? "";
    const previewSource = bodyText
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !/^(hi|hello|hey|dear)\b/i.test(l))
      .join(" ");

    active.push({
      leadId: lead.id,
      business: lead.business,
      contactName: lead.contact_name,
      email: nextMsg.to_email ?? lead.email,
      location: lead.location,
      leadTimeZone: nextMsg.schedule_timezone ?? null,
      opened,
      openCount,
      followUpsSent,
      maxFollowUps: autoSettings.maxFollowUps,
      nextFollowUpNumber: followUpsSent + 1,
      nextMessageId: nextMsg.id,
      scheduledFor: nextMsg.scheduled_for ?? null,
      scheduleReason: nextMsg.schedule_reason ?? null,
      paused,
      subject: nextMsg.subject ?? buildSameThreadSubject(confirmedSent[0]?.subject),
      body: bodyText,
      previewLine: previewSource.slice(0, 140) || bodyText.slice(0, 140),
      threadHistory: confirmedSent.map((m) => ({
        id: m.id,
        kind: m.kind,
        step: m.step,
        subject: m.subject,
        body: m.body,
        sentAt: m.sent_at,
      })),
    });
  }

  active.sort((a, b) => {
    if (a.paused !== b.paused) return a.paused ? 1 : -1;
    return (a.scheduledFor ?? "9999").localeCompare(b.scheduledFor ?? "9999");
  });
  completed.sort((a, b) => (b.lastSentAt ?? "").localeCompare(a.lastSentAt ?? ""));
  stopped.sort((a, b) => (b.stoppedAt ?? "").localeCompare(a.stoppedAt ?? ""));

  return {
    settings: autoSettings,
    stats: {
      activeCount: active.length,
      completedCount: completed.length,
      stoppedCount: stopped.length,
    },
    active,
    completed,
    stopped,
  };
}
