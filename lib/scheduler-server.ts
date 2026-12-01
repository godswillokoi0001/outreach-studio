/**
 * Server-side scheduled-send engine.
 *
 * The browser still sends when the user is present; this module is what runs
 * while nobody is: it plans each prospect's prime window, claims due rows
 * atomically, re-checks the live thread before every follow-up, and sends in a
 * small batch that always finishes well inside a serverless timeout.
 */

import { randomId } from "./crypto";
import { buildOutgoingEmailHtml, buildOutgoingEmailText, normalizeEmailTemplate } from "./email-template";
import { openRecord, refreshAccessToken, type RefreshRecord } from "./google-oauth";
import { enforceSingleCanonicalSignOff } from "./outreach-rules";
import { receiptReasons, runProtocol, type ProtocolLead } from "./protocol/pipeline";
import {
  checkSendingTierDeliverability,
  evaluateLeadSendEligibility,
  resolveUserSendingTier,
} from "./guardrails";
import {
  buildOpenPixelUrl,
  buildRawEmail,
  createRfcMessageId,
  defaultCampaignConfig,
  encodeBase64Url,
  getLocalSendParts,
} from "./outreach-utils";
import { getSupabaseSettingsServer, supabaseServer } from "./supabase-server";
import {
  planEmailSchedule,
  snapFollowupToPrimeWindow,
  type ScheduleCandidate,
} from "./scheduler-plan";
import { DEFAULT_SETTINGS, type Campaign, type Lead, type Message, type Settings } from "./types";
import { gateScheduledSend } from "./gatekeeper/inspect";

const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";
const STALE_LOCK_MS = 5 * 60_000;
const WORKER_BATCH_SIZE = 6;
const SEND_PAUSE_MS = 1_200;
const MAX_ATTEMPTS = 3;

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requireClient() {
  if (!supabaseServer) {
    throw new Error("Supabase is not configured on this deployment.");
  }
  return supabaseServer;
}

/* ------------------------------------------------------------------ */
/* Google connection records (server-side, encrypted)                  */
/* ------------------------------------------------------------------ */

export async function saveGoogleConnection(input: {
  ownerId: string;
  supabaseUserId?: string | null;
  email?: string | null;
  sealedToken: string;
}): Promise<void> {
  const client = requireClient();
  const { error } = await client.from("google_connections").upsert(
    {
      owner_id: input.ownerId,
      supabase_user_id: input.supabaseUserId ?? null,
      email: input.email ?? null,
      sealed_token: input.sealedToken,
      updated_at: new Date().toISOString(),
    } as never,
    { onConflict: "owner_id" },
  );
  if (error) console.warn("[scheduler] could not save Google connection:", error.message);
}

export async function deleteGoogleConnection(ownerId: string): Promise<void> {
  const client = requireClient();
  const { error } = await client.from("google_connections").delete().eq("owner_id", ownerId);
  if (error) console.warn("[scheduler] could not delete Google connection:", error.message);
}

async function loadGoogleAccessToken(ownerId: string): Promise<string | null> {
  const client = requireClient();
  const { data } = await client
    .from("google_connections")
    .select("sealed_token")
    .eq("owner_id", ownerId)
    .maybeSingle();
  const sealed = str((data as Row | null)?.sealed_token);
  if (!sealed) return null;
  const record = await openRecord<RefreshRecord>(sealed);
  if (!record?.refreshToken) return null;
  const { accessToken } = await refreshAccessToken(record.refreshToken);
  return accessToken;
}

/* ------------------------------------------------------------------ */
/* Row mapping                                                         */
/* ------------------------------------------------------------------ */

function leadFromRow(row: Row): Lead {
  return {
    id: str(row.id),
    campaign_id: row.campaign_id ? str(row.campaign_id) : null,
    business: row.business ? str(row.business) : null,
    contact_name: row.contact_name ? str(row.contact_name) : null,
    role: row.role ? str(row.role) : null,
    email: row.email ? str(row.email) : null,
    email_norm: row.email_norm ? str(row.email_norm) : null,
    website: row.website ? str(row.website) : null,
    phone: row.phone ? str(row.phone) : null,
    location: row.location ? str(row.location) : null,
    industry: row.industry ? str(row.industry) : null,
    notes: row.notes ? str(row.notes) : null,
    extra: row.extra ? str(row.extra) : null,
    source: row.source ? str(row.source) : null,
    source_ref: row.source_ref ? str(row.source_ref) : null,
    sheet_row: row.sheet_row === null || row.sheet_row === undefined ? null : num(row.sheet_row),
    status: (str(row.status) || "new") as Lead["status"],
    score: row.score === null || row.score === undefined ? null : num(row.score),
    priority: (row.priority as Lead["priority"]) ?? null,
    score_reason: (row.score_reason as Lead["score_reason"]) ?? null,
    research: (row.research as Lead["research"]) ?? null,
    research_at: iso(row.research_at),
    research_ok: Boolean(row.research_ok),
    manual_research: row.manual_research ? str(row.manual_research) : null,
    last_contacted_at: iso(row.last_contacted_at),
    created_at: iso(row.created_at) ?? new Date().toISOString(),
    updated_at: iso(row.updated_at) ?? new Date().toISOString(),
  };
}

function campaignFromRow(row: Row): Campaign {
  return {
    id: str(row.id),
    name: str(row.name),
    instruction: row.instruction ? str(row.instruction) : null,
    config: (row.config as Campaign["config"]) ?? defaultCampaignConfig(DEFAULT_SETTINGS),
    status: (str(row.status) || "draft") as Campaign["status"],
    sheet_source: row.sheet_source ? str(row.sheet_source) : null,
    created_at: iso(row.created_at) ?? new Date().toISOString(),
    approved_at: iso(row.approved_at),
    updated_at: iso(row.updated_at) ?? new Date().toISOString(),
  };
}

function messageFromRow(row: Row): Message {
  return {
    id: str(row.id),
    lead_id: str(row.lead_id),
    campaign_id: row.campaign_id ? str(row.campaign_id) : null,
    step: num(row.step, 1),
    kind: str(row.kind) === "followup" ? "followup" : str(row.kind) === "reply" ? "reply" : "initial",
    subject: row.subject ? str(row.subject) : null,
    body: row.body ? str(row.body) : null,
    angle: row.angle ? str(row.angle) : null,
    rationale: row.rationale ? str(row.rationale) : null,
    service: row.service ? str(row.service) : null,
    status: (str(row.status) || "draft") as Message["status"],
    gmail_id: row.gmail_id ? str(row.gmail_id) : null,
    thread_id: row.thread_id ? str(row.thread_id) : null,
    rfc_message_id: row.rfc_message_id ? str(row.rfc_message_id) : null,
    sent_at: iso(row.sent_at),
    error: row.error ? str(row.error) : null,
    approved_at: iso(row.approved_at),
    scheduled_for: iso(row.scheduled_for),
    schedule_timezone: row.schedule_timezone ? str(row.schedule_timezone) : null,
    schedule_reason: row.schedule_reason ? str(row.schedule_reason) : null,
    processing_started_at: iso(row.processing_started_at),
    send_attempts: num(row.send_attempts, 0),
    last_send_error: row.last_send_error ? str(row.last_send_error) : null,
    created_at: iso(row.created_at) ?? new Date().toISOString(),
    updated_at: iso(row.updated_at) ?? new Date().toISOString(),
  };
}

interface OwnerContext {
  ownerId: string;
  settings: Settings;
  leads: Lead[];
  campaigns: Campaign[];
  messages: Message[];
  suppressions: Set<string>;
  replies: { lead_id: string | null; thread_id: string | null; received_at: string | null }[];
  sentToday: number;
}

async function loadOwnerContext(ownerId: string): Promise<OwnerContext> {
  const client = requireClient();
  const [leadsRes, campaignsRes, messagesRes, suppressionsRes, repliesRes, logsRes, remoteSettings] =
    await Promise.all([
      client.from("leads").select("*").eq("owner_id", ownerId).limit(5000),
      client.from("campaigns").select("*").eq("owner_id", ownerId).limit(500),
      client.from("messages").select("*").eq("owner_id", ownerId).limit(5000),
      client.from("suppressions").select("email").eq("owner_id", ownerId).limit(5000),
      client.from("replies").select("lead_id, thread_id, received_at").eq("owner_id", ownerId).limit(5000),
      client.from("send_logs").select("at, status").eq("owner_id", ownerId).limit(5000),
      getSupabaseSettingsServer(ownerId).catch(() => null),
    ]);

  const settings = remoteSettings ?? { ...DEFAULT_SETTINGS };
  const { startOfLocalDayUtc } = getLocalSendParts(settings);
  const sentToday = ((logsRes.data ?? []) as Row[]).filter((row) => {
    if (str(row.status) !== "sent") return false;
    const at = new Date(str(row.at)).getTime();
    return Number.isFinite(at) && at >= startOfLocalDayUtc;
  }).length;

  return {
    ownerId,
    settings,
    leads: ((leadsRes.data ?? []) as Row[]).map(leadFromRow),
    campaigns: ((campaignsRes.data ?? []) as Row[]).map(campaignFromRow),
    messages: ((messagesRes.data ?? []) as Row[]).map(messageFromRow),
    suppressions: new Set(
      ((suppressionsRes.data ?? []) as Row[]).map((row) => str(row.email).toLowerCase()).filter(Boolean),
    ),
    replies: ((repliesRes.data ?? []) as Row[]).map((row) => ({
      lead_id: row.lead_id ? str(row.lead_id) : null,
      thread_id: row.thread_id ? str(row.thread_id) : null,
      received_at: iso(row.received_at),
    })),
    sentToday,
  };
}

/* ------------------------------------------------------------------ */
/* Planning + persistence                                              */
/* ------------------------------------------------------------------ */

export interface ScheduleResult {
  scheduled: number;
  nextAt: string | null;
  rolledToNextDay: number;
  info: string;
}

export async function scheduleEmailsForBestWindows(
  ownerId: string,
  options: {
    messageIds?: string[];
    campaignId?: string;
    limit?: number;
    now?: Date;
    statuses?: Message["status"][];
  } = {},
): Promise<ScheduleResult> {
  const context = await loadOwnerContext(ownerId);
  const statuses = new Set(options.statuses ?? ["approved"]);
  const wantedIds = options.messageIds && options.messageIds.length ? new Set(options.messageIds) : null;
  const leadMap = new Map(context.leads.map((lead) => [lead.id, lead]));
  const campaignMap = new Map(context.campaigns.map((campaign) => [campaign.id, campaign]));

  const targets = context.messages
    .filter((message) => statuses.has(message.status))
    .filter((message) => !options.campaignId || message.campaign_id === options.campaignId)
    .filter((message) => !wantedIds || wantedIds.has(message.id))
    .slice(0, options.limit ?? 500);

  if (targets.length === 0) {
    return { scheduled: 0, nextAt: null, rolledToNextDay: 0, info: "Nothing waiting to schedule." };
  }

  const candidates: ScheduleCandidate[] = targets.map((message) => ({
    id: message.id,
    lead: leadMap.get(message.lead_id) ?? null,
    campaign: message.campaign_id ? campaignMap.get(message.campaign_id) ?? null : null,
    kind: message.kind,
    step: message.step,
  }));

  const plan = planEmailSchedule({
    candidates,
    now: options.now,
    capacity: { usedToday: context.sentToday, dailyCap: context.settings.daily_limit },
  });

  const client = requireClient();
  let scheduled = 0;
  for (const entry of plan.entries) {
    const { error } = await client
      .from("messages")
      .update({
        status: "scheduled",
        scheduled_for: entry.scheduledFor,
        schedule_timezone: entry.timeZone,
        schedule_reason: entry.reason,
        error: null,
        processing_started_at: null,
        send_attempts: 0,
        updated_at: new Date().toISOString(),
      } as never)
      .eq("owner_id", ownerId)
      .eq("id", entry.id);
    if (!error) scheduled += 1;
    else console.warn("[scheduler] could not schedule", entry.id, error.message);
  }

  await client.from("audit_logs").insert({
    id: randomId("aud"),
    owner_id: ownerId,
    action: "messages_scheduled",
    entity: "campaign",
    entity_id: options.campaignId ?? "all",
    detail: { count: scheduled, next_at: plan.nextAt, rolled_to_next_day: plan.rolledToNextDay },
  } as never);

  return {
    scheduled,
    nextAt: plan.nextAt,
    rolledToNextDay: plan.rolledToNextDay,
    info:
      scheduled === 1
        ? "1 email queued for its local prime window."
        : `${scheduled} emails queued for their local prime windows.`,
  };
}

/** Snap one follow-up into its prospect's next prime window and queue it. */
export async function scheduleFollowupForBestWindow(
  ownerId: string,
  messageId: string,
  options: { lastSentAt?: string | null; cadenceDays?: number; now?: Date } = {},
): Promise<{ scheduled: boolean; scheduledFor: string | null; reason: string | null }> {
  const context = await loadOwnerContext(ownerId);
  const message = context.messages.find((row) => row.id === messageId);
  if (!message) return { scheduled: false, scheduledFor: null, reason: null };
  const lead = context.leads.find((row) => row.id === message.lead_id) ?? null;
  const campaign = message.campaign_id
    ? context.campaigns.find((row) => row.id === message.campaign_id) ?? null
    : null;
  const now = options.now ?? new Date();
  const cadenceDays = Math.max(1, options.cadenceDays ?? campaign?.config.followup_days?.[0] ?? 4);
  const lastSentMs = Date.parse(options.lastSentAt ?? lead?.last_contacted_at ?? "");
  const earliestDueMs = (Number.isFinite(lastSentMs) ? lastSentMs : now.getTime()) + cadenceDays * 86_400_000;
  const snap = snapFollowupToPrimeWindow({ lead, campaign, earliestDueMs, now });

  const client = requireClient();
  const { error } = await client
    .from("messages")
    .update({
      status: "scheduled",
      scheduled_for: snap.scheduledFor,
      schedule_timezone: snap.timeZone,
      schedule_reason: snap.reason,
      error: null,
      processing_started_at: null,
      updated_at: new Date().toISOString(),
    } as never)
    .eq("owner_id", ownerId)
    .eq("id", messageId);
  if (error) {
    console.warn("[scheduler] could not schedule follow-up", messageId, error.message);
    return { scheduled: false, scheduledFor: null, reason: null };
  }
  return { scheduled: true, scheduledFor: snap.scheduledFor, reason: snap.reason };
}

/* ------------------------------------------------------------------ */
/* Atomic locking                                                      */
/* ------------------------------------------------------------------ */

/** Put rows abandoned by a dead worker back in the queue. */
export async function releaseStaleLocks(now: Date = new Date()): Promise<number> {
  const client = requireClient();
  const cutoff = new Date(now.getTime() - STALE_LOCK_MS).toISOString();
  const { data, error } = await client
    .from("messages")
    .update({ status: "scheduled", processing_started_at: null } as never)
    .eq("status", "sending")
    .lt("processing_started_at", cutoff)
    .not("scheduled_for", "is", null)
    .select("id");
  if (error) {
    console.warn("[scheduler] stale lock release failed:", error.message);
    return 0;
  }
  return ((data ?? []) as Row[]).length;
}

export async function claimDueMessages(
  ownerId: string,
  limit = WORKER_BATCH_SIZE,
  now: Date = new Date(),
): Promise<Message[]> {
  const client = requireClient();
  const nowIso = now.toISOString();
  const { data, error } = await client.rpc("claim_scheduled_messages", {
    p_owner_id: ownerId,
    p_limit: limit,
    p_now: nowIso,
  } as never);
  if (!error) {
    return ((data ?? []) as Row[]).map(messageFromRow);
  }

  // Migration not applied yet: still claim atomically, one row at a time, and
  // only when the status is unchanged since the read.
  if (!/claim_scheduled_messages|schema cache|function/i.test(error.message)) {
    console.warn("[scheduler] claim rpc failed:", error.message);
  }
  const { data: dueRows } = await client
    .from("messages")
    .select("id")
    .eq("owner_id", ownerId)
    .eq("status", "scheduled")
    .lte("scheduled_for", nowIso)
    .order("scheduled_for", { ascending: true })
    .limit(limit);
  const claimed: Message[] = [];
  for (const row of (dueRows ?? []) as Row[]) {
    const { data: updated } = await client
      .from("messages")
      .update({ status: "sending", processing_started_at: nowIso } as never)
      .eq("owner_id", ownerId)
      .eq("id", str(row.id))
      .eq("status", "scheduled")
      .select("*");
    const claimedRow = ((updated ?? []) as Row[])[0];
    if (claimedRow) claimed.push(messageFromRow(claimedRow));
  }
  return claimed;
}

/* ------------------------------------------------------------------ */
/* Pre-send kill switch                                                */
/* ------------------------------------------------------------------ */

/**
 * The last look before a scheduled message leaves. A reply, bounce, opt-out,
 * pause or suppressed address stops it, and the reason is written to the row.
 */
export function scheduledStopReason(context: OwnerContext, message: Message): string | null {
  const lead = context.leads.find((row) => row.id === message.lead_id);
  if (!lead) return "Stopped automatically — prospect record is gone.";
  if (message.kind === "followup") {
    const replied =
      lead.status === "replied" ||
      context.replies.some(
        (reply) =>
          reply.lead_id === lead.id ||
          (message.thread_id && reply.thread_id === message.thread_id),
      );
    if (replied) return "Stopped automatically — prospect replied";
  }
  if (lead.status === "unsubscribed" || lead.status === "suppressed") {
    return "Stopped automatically — prospect opted out";
  }
  if (lead.status === "bounced") return "Stopped automatically — address bounced";
  if (lead.status === "converted") return "Stopped automatically — prospect converted";
  const email = (lead.email_norm || lead.email || "").toLowerCase();
  if (email && context.suppressions.has(email)) {
    return "Stopped automatically — address is on the suppression list";
  }
  const campaign = message.campaign_id
    ? context.campaigns.find((row) => row.id === message.campaign_id)
    : null;
  if (campaign && campaign.status !== "approved" && campaign.status !== "running") {
    return `Stopped automatically — campaign is ${campaign.status}`;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Sending                                                             */
/* ------------------------------------------------------------------ */

interface SendOutcome {
  sent: boolean;
  retryable: boolean;
  error?: string;
}

function publicOrigin(): string {
  const configured = (process.env.APP_URL ?? process.env.NEXT_PUBLIC_APP_URL ?? "").trim().replace(/\/$/, "");
  if (/^https?:\/\//i.test(configured) && !/localhost|127\.0\.0\.1/i.test(configured)) return configured;
  const vercel = (process.env.VERCEL_URL ?? "").trim();
  return vercel ? `https://${vercel}` : configured;
}

async function sendWithGmail(input: {
  ownerId: string;
  accessToken: string;
  message: Message;
  lead: Lead;
  campaign: Campaign | null;
  settings: Settings;
  context: OwnerContext;
  /** Stage 4 copy approved by the protocol in the scheduler loop. */
  approvedBody?: string;
}): Promise<SendOutcome> {
  const { message, lead, settings, context } = input;
  const senderEmail = settings.sender_email?.trim() || "";
  if (!senderEmail) {
    return { sent: false, retryable: false, error: "No sender email is saved in Settings." };
  }
  const gate = evaluateLeadSendEligibility({
    lead,
    campaign: input.campaign,
    minScore: input.campaign?.config.min_score ?? settings.min_score,
    senderEmail,
    suppressedEmails: context.suppressions,
  });
  if (!gate.eligible) {
    return { sent: false, retryable: false, error: gate.reason ?? "Blocked by send guardrails." };
  }

  const deliverability = checkSendingTierDeliverability({
    tier: resolveUserSendingTier(senderEmail),
    subject: message.subject,
    body: message.body,
    isColdTouch1: message.kind === "initial",
  });

  const origin = publicOrigin();
  const pixelUrl = deliverability.preferPlainText || !origin
    ? null
    : buildOpenPixelUrl(origin, { ownerId: input.ownerId, messageId: message.id, leadId: lead.id });
  // Scheduled sends leave through the same canonical sign-off as manual ones.
  const finalBody = enforceSingleCanonicalSignOff(input.approvedBody ?? message.body ?? "", settings.sender_name || "", {
    company: settings.sender_company,
    role: settings.sender_role,
  });
  const templateInput = {
    body: finalBody,
    footer: [settings.email_footer, settings.signature].filter(Boolean).join("\n\n"),
    template: normalizeEmailTemplate(settings.email_template),
    appUrl: origin,
    senderName: settings.sender_name,
    senderRole: settings.sender_role,
    senderCompany: settings.sender_company,
  };
  const rfcMessageId = createRfcMessageId(message.id, senderEmail);
  const previousSent = context.messages
    .filter((row) => row.lead_id === lead.id && row.status === "sent")
    .sort((a, b) => (b.sent_at ?? "").localeCompare(a.sent_at ?? ""))[0];

  const raw = buildRawEmail({
    to: lead.email ?? "",
    from: senderEmail,
    fromName: settings.sender_name || settings.sender_company || senderEmail,
    subject: message.subject ?? "(no subject)",
    body: finalBody,
    rfcMessageId,
    inReplyTo: message.kind === "followup" ? previousSent?.rfc_message_id ?? null : null,
    htmlBody: buildOutgoingEmailHtml(templateInput),
    plainBody: buildOutgoingEmailText(templateInput),
    openPixelUrl: pixelUrl,
    plainTextOnly: deliverability.preferPlainText,
  });

  const res = await fetch(`${GMAIL_API}/messages/send`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      raw: encodeBase64Url(raw),
      ...(message.kind === "followup" && previousSent?.thread_id
        ? { threadId: previousSent.thread_id }
        : {}),
    }),
    cache: "no-store",
  });

  const text = await res.text().catch(() => "");
  if (!res.ok) {
    let detail = `Gmail send failed (${res.status}).`;
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } };
      detail = parsed.error?.message ?? detail;
    } catch {
      /* keep the status line */
    }
    return { sent: false, retryable: res.status === 429 || res.status >= 500, error: detail };
  }

  let sentId = "";
  let threadId = previousSent?.thread_id ?? "";
  try {
    const parsed = JSON.parse(text) as { id?: string; threadId?: string };
    sentId = parsed.id ?? "";
    threadId = parsed.threadId ?? threadId;
  } catch {
    /* Gmail always returns JSON; keep the send successful regardless */
  }

  const client = requireClient();
  const nowIso = new Date().toISOString();
  await client
    .from("messages")
    .update({
      status: "sent",
      gmail_id: sentId || null,
      thread_id: threadId || null,
      sent_at: nowIso,
      processing_started_at: null,
      last_send_error: null,
      error: null,
      updated_at: nowIso,
    } as never)
    .eq("owner_id", input.ownerId)
    .eq("id", message.id);

  await client
    .from("leads")
    .update({
      status: message.kind === "followup" ? "followup_pending" : "sent",
      last_contacted_at: nowIso,
      updated_at: nowIso,
    } as never)
    .eq("owner_id", input.ownerId)
    .eq("id", lead.id);

  await client.from("send_logs").insert({
    id: randomId("snd"),
    owner_id: input.ownerId,
    lead_id: lead.id,
    message_id: message.id,
    status: "sent",
    at: nowIso,
  } as never);

  return { sent: true, retryable: false };
}

/* ------------------------------------------------------------------ */
/* Worker                                                              */
/* ------------------------------------------------------------------ */

export interface WorkerSummary {
  released: number;
  claimed: number;
  sent: number;
  rescheduled: number;
  cancelled: number;
  failed: number;
  skipped: number;
  errors: string[];
}

async function dueOwnerIds(now: Date, limit: number): Promise<string[]> {
  const client = requireClient();
  const { data } = await client
    .from("messages")
    .select("owner_id")
    .eq("status", "scheduled")
    .lte("scheduled_for", now.toISOString())
    .order("scheduled_for", { ascending: true })
    .limit(Math.max(limit * 8, 40));
  const owners: string[] = [];
  for (const row of (data ?? []) as Row[]) {
    const owner = str(row.owner_id);
    if (owner && !owners.includes(owner)) owners.push(owner);
    if (owners.length >= 25) break;
  }
  return owners;
}

/**
 * One small pass of the queue. Six emails, a short pause between sends, and
 * every row claimed before Gmail is called — so overlapping runs never
 * double-send and the whole pass stays inside a serverless timeout.
 */
export async function processScheduledBatch(
  options: { limit?: number; now?: Date } = {},
): Promise<WorkerSummary> {
  const now = options.now ?? new Date();
  const limit = Math.max(1, Math.min(options.limit ?? WORKER_BATCH_SIZE, 25));
  const summary: WorkerSummary = {
    released: 0,
    claimed: 0,
    sent: 0,
    rescheduled: 0,
    cancelled: 0,
    failed: 0,
    skipped: 0,
    errors: [],
  };

  summary.released = await releaseStaleLocks(now);

  let remaining = limit;
  for (const ownerId of await dueOwnerIds(now, limit)) {
    if (remaining <= 0) break;
    let context: OwnerContext;
    try {
      context = await loadOwnerContext(ownerId);
    } catch (error) {
      summary.errors.push(`${ownerId}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const claimed = await claimDueMessages(ownerId, remaining, now);
    if (claimed.length === 0) continue;
    summary.claimed += claimed.length;
    remaining -= claimed.length;

    let accessToken: string | null = null;
    try {
      accessToken = await loadGoogleAccessToken(ownerId);
    } catch (error) {
      summary.errors.push(`${ownerId}: ${error instanceof Error ? error.message : String(error)}`);
    }

    for (let index = 0; index < claimed.length; index += 1) {
      const message = claimed[index];
      const client = requireClient();
      const stop = scheduledStopReason(context, message);
      if (stop) {
        await client
          .from("messages")
          .update({
            status: "cancelled",
            error: stop,
            last_send_error: stop,
            processing_started_at: null,
            updated_at: new Date().toISOString(),
          } as never)
          .eq("owner_id", ownerId)
          .eq("id", message.id);
        summary.cancelled += 1;
        continue;
      }

      const lead = context.leads.find((row) => row.id === message.lead_id) ?? null;
      if (!lead?.email) {
        await client
          .from("messages")
          .update({
            status: "cancelled",
            error: "Prospect has no email address.",
            last_send_error: "Prospect has no email address.",
            processing_started_at: null,
          } as never)
          .eq("owner_id", ownerId)
          .eq("id", message.id);
        summary.cancelled += 1;
        continue;
      }

      // Last-second Gatekeeper guard. A scheduled email that would fail the
      // deterministic checks is never handed to Gmail: it goes back to the
      // Approved tab as "held" with the exact reason and a ready fix.
      const gate = gateScheduledSend({
        message: {
          id: message.id,
          lead_id: message.lead_id,
          subject: message.subject,
          body: message.body,
          kind: message.kind,
          status: message.status,
        },
        lead: lead as unknown as Parameters<typeof gateScheduledSend>[0]["lead"],
        senderName: context.settings.sender_name,
        senderCompany: context.settings.sender_company,
        allowCallAsk: false,
      });
      if (!gate.allowed) {
        const nowIso = new Date().toISOString();
        await client
          .from("messages")
          .update({
            status: "approved",
            scheduled_for: null,
            schedule_timezone: null,
            schedule_reason: null,
            gatekeeper_status: "held",
            gatekeeper_score: gate.report?.score ?? 0,
            gatekeeper_report: gate.report,
            gatekeeper_checked_at: nowIso,
            last_send_error: gate.reason ?? "Held by the Gatekeeper before sending.",
            processing_started_at: null,
            updated_at: nowIso,
          } as never)
          .eq("owner_id", ownerId)
          .eq("id", message.id);
        summary.skipped += 1;
        continue;
      }

      // Stages 1, 3 and 4 again, live, on the exact copy about to leave. A row
      // marked "scheduled" is never trusted: a polluted greeting, banned
      // cliché or stacked sign-off aborts the send and returns it to Held.
      const protocol = runProtocol({
        message: {
          id: message.id,
          subject: message.subject ?? "",
          body: message.body ?? "",
          kind: message.kind,
          status: message.status,
        },
        lead: lead as unknown as ProtocolLead,
        senderName: context.settings.sender_name,
        senderCompany: context.settings.sender_company,
        senderRole: context.settings.sender_role,
        intent: "send",
        background: true,
        missionAuthorized: true,
      });
      if (!protocol.passed) {
        const heldReasons = receiptReasons(protocol);
        await client
          .from("messages")
          .update({
            status: "approved",
            scheduled_for: null,
            schedule_timezone: null,
            schedule_reason: null,
            gatekeeper_status: "held",
            last_send_error: heldReasons[0] ?? "Held by the outreach protocol before sending.",
            processing_started_at: null,
            updated_at: new Date().toISOString(),
          } as never)
          .eq("owner_id", ownerId)
          .eq("id", message.id);
        summary.skipped += 1;
        continue;
      }

      if (!accessToken) {
        const reason = "Google is not connected for scheduled sends. Reconnect Gmail in Settings → Integrations.";
        await client
          .from("messages")
          .update({
            status: "scheduled",
            scheduled_for: new Date(now.getTime() + 30 * 60_000).toISOString(),
            schedule_reason: "Waiting for Gmail to be reconnected.",
            last_send_error: reason,
            processing_started_at: null,
          } as never)
          .eq("owner_id", ownerId)
          .eq("id", message.id);
        summary.rescheduled += 1;
        continue;
      }

      if (context.sentToday >= context.settings.daily_limit) {
        const campaign = message.campaign_id
          ? context.campaigns.find((row) => row.id === message.campaign_id) ?? null
          : null;
        const snap = snapFollowupToPrimeWindow({
          lead,
          campaign,
          earliestDueMs: now.getTime() + 20 * 60 * 60_000,
          now,
        });
        await client
          .from("messages")
          .update({
            status: "scheduled",
            scheduled_for: snap.scheduledFor,
            schedule_timezone: snap.timeZone,
            schedule_reason: "Daily send cap reached — moved to the next prime window.",
            processing_started_at: null,
            updated_at: new Date().toISOString(),
          } as never)
          .eq("owner_id", ownerId)
          .eq("id", message.id);
        summary.rescheduled += 1;
        continue;
      }

      const campaign = message.campaign_id
        ? context.campaigns.find((row) => row.id === message.campaign_id) ?? null
        : null;
      let outcome: SendOutcome;
      try {
        outcome = await sendWithGmail({
          ownerId,
          accessToken,
          message,
          lead,
          campaign,
          settings: context.settings,
          context,
          approvedBody: protocol.body,
        });
      } catch (error) {
        outcome = {
          sent: false,
          retryable: true,
          error: error instanceof Error ? error.message : String(error),
        };
      }

      if (outcome.sent) {
        summary.sent += 1;
        context.sentToday += 1;
        // A follow-up that was already approved waits for its own prime window.
        const nextApproved = context.messages.find(
          (row) =>
            row.lead_id === lead.id &&
            row.kind === "followup" &&
            row.status === "approved" &&
            row.step > message.step,
        );
        if (nextApproved) {
          try {
            await scheduleFollowupForBestWindow(ownerId, nextApproved.id, {
              lastSentAt: new Date().toISOString(),
              cadenceDays: campaign?.config.followup_days?.[0],
              now,
            });
          } catch {
            /* best-effort: the follow-up stays approved */
          }
        }
      } else {
        const nextAttempt = num(message.send_attempts, 0) + 1;
        const errorText = outcome.error ?? "Send failed.";
        summary.errors.push(`${lead.email}: ${errorText}`);
        if (outcome.retryable && nextAttempt < MAX_ATTEMPTS) {
          await client
            .from("messages")
            .update({
              status: "scheduled",
              scheduled_for: new Date(now.getTime() + 15 * 60_000).toISOString(),
              schedule_reason: `Retrying after a temporary Gmail error (try ${nextAttempt + 1} of ${MAX_ATTEMPTS}).`,
              send_attempts: nextAttempt,
              last_send_error: errorText,
              processing_started_at: null,
              updated_at: new Date().toISOString(),
            } as never)
            .eq("owner_id", ownerId)
            .eq("id", message.id);
          summary.rescheduled += 1;
        } else {
          await client
            .from("messages")
            .update({
              status: "failed",
              error: errorText,
              send_attempts: nextAttempt,
              last_send_error: errorText,
              processing_started_at: null,
              updated_at: new Date().toISOString(),
            } as never)
            .eq("owner_id", ownerId)
            .eq("id", message.id);
          summary.failed += 1;
        }
      }

      if (index < claimed.length - 1) await sleep(SEND_PAUSE_MS);
    }
  }

  return summary;
}
