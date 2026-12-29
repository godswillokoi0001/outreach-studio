/**
 * Server-side scheduled-send engine.
 *
 * The browser still sends when the user is present; this module is what runs
 * while nobody is: it plans each prospect's prime window, claims due rows
 * atomically, re-checks the live thread before every follow-up, and sends in a
 * small batch that always finishes well inside a serverless timeout.
 */

import { fromB64url, randomId } from "./crypto";
import { buildOutgoingEmailHtml, buildOutgoingEmailText, normalizeEmailTemplate } from "./email-template";
import { GMAIL_SEND_SCOPE, openRecord, refreshAccessToken, type RefreshRecord } from "./google-oauth";
import { enforceSingleCanonicalSignOff } from "./outreach-rules";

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
  resolveProductionAppUrl,
} from "./outreach-utils";
import { getSupabaseSettingsServer, supabaseServer } from "./supabase-server";
import { resolveSenderForSend } from "./gmail-sender";
import {
  isScheduledDue,
  planEmailSchedule,
  planRepackSlots,
  snapFollowupToPrimeWindow,
  type ScheduleCandidate,
} from "./scheduler-plan";
import {
  DEFAULT_SETTINGS,
  isInitialOutreachMessage,
  type Campaign,
  type Lead,
  type Message,
  type ScheduledFollowUp,
  type ScheduledFollowUpStatus,
  type Settings,
} from "./types";
import {
  checkExactScheduledCopy,
  heldReportFor,
  repairScheduledCopy,
  sanitizeRecipientEmail,
  type ScheduledRepairContext,
  type ScheduledRepairResult,
} from "./scheduled-repair";
import {
  verifyOrRecoverRealEmail,
  RECOVERY_NOT_FOUND_REASON,
  type VerifyLeadLike,
  type VerifyRecoverResult,
} from "./email-verification/verifyAndRecover";
import { countVerifiedSentSince, isVerifiedSent } from "./send-counts";
import { capDeferralEarliestMs, dailyCapBlockedReason, fixedDeferredSlot, settingsDailyCap } from "./daily-cap";
import { campaignCapDecision, sentTodayByCampaign } from "./campaign-cap";
import { detectBounceMessage, isBounceOrDaemonMessage } from "./gmail-bounce";
import { syncGmailRepliesForOwner } from "./gmail-reply-sync";
import {
  backfillAutoFollowUpsForOwner,
  getAutoFollowUpSettings,
  isFollowUpPausedMessage,
  migrateLegacyFollowUpsForOwner,
  MIGRATED_FOLLOWUP_MARKER,
  SCHEDULED_FOLLOWUP_COLUMNS,
  scheduledFollowUpFromRow,
  triggerAutoFollowUpAfterSend,
  type AutoFollowUpSettings,
} from "./followups/auto-sequence";
import {
  BLOCKED_AUTH_REASON,
  classifyGmailHttpFailure,
  classifyGmailThrownError,
  fetchAllPages,
  SEND_UNKNOWN_REASON,
  type GmailFailureKind,
} from "./send-safety";
import { inspectEmailDeterministically } from "./gatekeeper/inspect";
import { repairDomainGreeting } from "./contact-name";
import {
  appendLeadBouncedEmailToResearch,
  classifySendFailure,
  getLeadBouncedEmails,
  mergeDiagnosisIntoGatekeeperReport,
  type SendFailureDiagnosis,
} from "./send-failure";

const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";
const STALE_LOCK_MS = 5 * 60_000;
const WORKER_BATCH_SIZE = 5;
const SEND_PAUSE_MS = 400;
/** Transient Gmail failures (429/5xx/timeout) are retried, never failed on strike 0. */
const MAX_ATTEMPTS = 5;
const RETRY_DELAY_MS = 10 * 60_000;
const GMAIL_TIMEOUT_MS = 20_000;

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
  if (error) throw new Error(`Could not save Google connection: ${error.message}`);
}

/**
 * The connected Gmail address, mirrored server-side when Google was connected.
 * Used only as the sender identity fallback when Settings has no sender email:
 * a connected Gmail account is enough to send, drafting never needs it.
 */
export async function loadGoogleConnectionEmail(ownerId: string): Promise<string> {
  if (!supabaseServer) return "";
  try {
    const { data } = await supabaseServer
      .from("google_connections")
      .select("email")
      .eq("owner_id", ownerId)
      .maybeSingle();
    const email = str((data as Row | null)?.email).trim();
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : "";
  } catch {
    return "";
  }
}

export async function deleteGoogleConnection(ownerId: string): Promise<void> {
  const client = requireClient();
  const { error } = await client.from("google_connections").delete().eq("owner_id", ownerId);
  if (error) throw new Error(`Could not delete Google connection: ${error.message}`);
}

export async function loadGoogleAccessToken(ownerId: string): Promise<string | null> {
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
  if (Array.isArray(record.scopes) && !record.scopes.includes(GMAIL_SEND_SCOPE)) {
    throw new Error(
      "Gmail cannot send because this Google connection was granted without send permission. Reconnect Gmail and Sheets from Settings -> Integrations.",
    );
  }
  const { accessToken, scopes } = await refreshAccessToken(record.refreshToken);
  if (scopes && !scopes.includes(GMAIL_SEND_SCOPE)) {
    throw new Error(
      "Gmail cannot send because this Google connection was granted without send permission. Reconnect Gmail and Sheets from Settings -> Integrations.",
    );
  }
  return accessToken;
}

/* ------------------------------------------------------------------ */
/* Row mapping                                                         */
/* ------------------------------------------------------------------ */

export function leadFromRow(row: Row): Lead {
  return {
    id: str(row.id),
    campaign_id: row.campaign_id ? str(row.campaign_id) : null,
    business: row.business ? str(row.business) : null,
    contact_name: row.contact_name ? str(row.contact_name) : null,
    contact_name_verified: row.contact_name_verified === true,
    contact_name_evidence:
      row.contact_name_evidence && typeof row.contact_name_evidence === "object"
        ? (row.contact_name_evidence as Lead["contact_name_evidence"])
        : null,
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
    email_source: row.email_source ? str(row.email_source) : null,
    email_evidence_url: row.email_evidence_url ? str(row.email_evidence_url) : null,
    email_verified_at: iso(row.email_verified_at),
    email_verified: row.email_verified === true ? true : row.email_verified === false ? false : null,
    do_not_contact: row.do_not_contact === true,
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
    to_email: row.to_email ? str(row.to_email) : null,
    tracking_id: row.tracking_id ? str(row.tracking_id) : null,
    opened_at: iso(row.opened_at),
    last_opened_at: iso(row.last_opened_at),
    open_count: row.open_count === null || row.open_count === undefined ? 0 : num(row.open_count, 0),
    gatekeeper_status:
      row.gatekeeper_status === "not_checked" ||
      row.gatekeeper_status === "passed" ||
      row.gatekeeper_status === "held" ||
      row.gatekeeper_status === "blocked" ||
      row.gatekeeper_status === "pending"
        ? row.gatekeeper_status
        : null,
    gatekeeper_score: row.gatekeeper_score === null || row.gatekeeper_score === undefined ? null : num(row.gatekeeper_score),
    gatekeeper_report: (row.gatekeeper_report as Message["gatekeeper_report"]) ?? null,
    gatekeeper_checked_at: iso(row.gatekeeper_checked_at),
    gatekeeper_verified_hash: row.gatekeeper_verified_hash ? str(row.gatekeeper_verified_hash) : null,
    created_at: iso(row.created_at) ?? new Date().toISOString(),
    updated_at: iso(row.updated_at) ?? new Date().toISOString(),
  };
}

export interface OwnerContext {
  ownerId: string;
  settings: Settings;
  autoFollowUpSettings?: AutoFollowUpSettings;
  leads: Lead[];
  campaigns: Campaign[];
  messages: Message[];
  suppressions: Set<string>;
  replies: { lead_id: string | null; thread_id: string | null; received_at: string | null; classification?: string | null }[];
  sentToday: number;
  /** Verified sends today per campaign (initial + follow-up lanes). */
  sentTodayByCampaign?: Map<string, number>;
}

/** Lightweight column projections for bulk scheduler reads (zero research/body blobs). */
export const SCHEDULER_LEAD_COLUMNS = [
  "id",
  "owner_id",
  "campaign_id",
  "business",
  "contact_name",
  "contact_name_verified",
  "contact_name_evidence",
  "role",
  "email",
  "email_norm",
  "website",
  "phone",
  "location",
  "industry",
  "source",
  "status",
  "score",
  "priority",
  "score_reason",
  "email_source",
  "email_verified",
  "email_evidence_url",
  "email_verified_at",
  "do_not_contact",
  "research_ok",
  "last_contacted_at",
  "created_at",
  "updated_at",
].join(", ");

export const SCHEDULER_CAMPAIGN_COLUMNS = [
  "id",
  "owner_id",
  "name",
  "instruction",
  "config",
  "status",
  "sheet_source",
  "approved_at",
  "created_at",
  "updated_at",
].join(", ");

export const SCHEDULER_MESSAGE_COLUMNS = [
  "id",
  "owner_id",
  "lead_id",
  "campaign_id",
  "step",
  "kind",
  "subject",
  "status",
  "gmail_id",
  "thread_id",
  "rfc_message_id",
  "sent_at",
  "error",
  "approved_at",
  "scheduled_for",
  "schedule_timezone",
  "schedule_reason",
  "processing_started_at",
  "send_attempts",
  "last_send_error",
  "to_email",
  "tracking_id",
  "opened_at",
  "last_opened_at",
  "open_count",
  "gatekeeper_status",
  "gatekeeper_score",
  "gatekeeper_checked_at",
  "created_at",
  "updated_at",
].join(", ");

/** Hydrate `lead.research` strictly on-demand for a small set of claimed/target leads. */
async function hydrateLeadResearchByIds(ownerId: string, leadIds: string[], leads: Lead[]): Promise<void> {
  const uniqueIds = Array.from(new Set(leadIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  if (!supabaseServer || uniqueIds.length === 0) return;
  const leadMap = new Map(leads.map((l) => [l.id, l]));
  const missingIds = uniqueIds.filter((id) => {
    const lead = leadMap.get(id);
    return Boolean(lead && !lead.research);
  });
  if (missingIds.length === 0) return;

  for (let i = 0; i < missingIds.length; i += 100) {
    const chunk = missingIds.slice(i, i + 100);
    try {
      const { data, error } = await supabaseServer
        .from("leads")
        .select("id, research")
        .eq("owner_id", ownerId)
        .in("id", chunk);
      if (error || !Array.isArray(data)) continue;
      for (const row of data as Row[]) {
        const lead = leadMap.get(str(row.id));
        if (lead && row.research && typeof row.research === "object") {
          lead.research = row.research as Lead["research"];
        }
      }
    } catch {
      /* non-blocking: proceed with available lightweight fields */
    }
  }
}

/** Hydrate `body`, `gatekeeper_report`, and optional copy metadata only for target messages being repaired. */
async function hydrateMessagesForRepair(
  ownerId: string,
  messageIds: string[],
  messages: Message[],
): Promise<void> {
  const uniqueIds = Array.from(new Set(messageIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  if (!supabaseServer || uniqueIds.length === 0) return;
  const msgMap = new Map(messages.map((m) => [m.id, m]));
  const neededIds = uniqueIds.filter((id) => {
    const m = msgMap.get(id);
    return Boolean(m && (m.body === null || m.body === undefined));
  });
  if (neededIds.length === 0) return;

  for (let i = 0; i < neededIds.length; i += 100) {
    const chunk = neededIds.slice(i, i + 100);
    try {
      const { data, error } = await supabaseServer
        .from("messages")
        .select("id, body, angle, rationale, service, gatekeeper_report")
        .eq("owner_id", ownerId)
        .in("id", chunk);
      if (error || !Array.isArray(data)) continue;
      for (const row of data as Row[]) {
        const msg = msgMap.get(str(row.id));
        if (!msg) continue;
        if (row.body !== undefined) msg.body = row.body ? str(row.body) : null;
        if (row.angle !== undefined) msg.angle = row.angle ? str(row.angle) : null;
        if (row.rationale !== undefined) msg.rationale = row.rationale ? str(row.rationale) : null;
        if (row.service !== undefined) msg.service = row.service ? str(row.service) : null;
        if (row.gatekeeper_report !== undefined) {
          msg.gatekeeper_report = (row.gatekeeper_report as Message["gatekeeper_report"]) ?? null;
        }
      }
    } catch {
      /* non-blocking */
    }
  }
}

/**
 * 0-byte Postgres count of today's confirmed sent emails across BOTH
 * `public.messages` (initial) and `public.scheduled_followups` (follow-ups):
 * `status = 'sent' AND sent_at >= startOfTodayUTC` using `{ count: 'exact', head: true }`.
 */
export async function countSentTodayExact(
  ownerId: string,
  clientOverride?: unknown,
  now: Date = new Date(),
  options: { includeFollowUps?: boolean } = {},
): Promise<number | null> {
  try {
    const client = (clientOverride ?? requireClient()) as NonNullable<typeof supabaseServer>;
    const startOfTodayUtc = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    ).toISOString();
    const shouldCheckFollowUps = options.includeFollowUps ?? !clientOverride;

    // Verified sends only (Gmail id present) — the same definition as
    // isVerifiedSent; status alone counted rows Gmail never accepted.
    const msgPromise = client
      .from("messages")
      .select("id", { count: "exact", head: true })
      .eq("owner_id", ownerId)
      .eq("status", "sent")
      .not("gmail_id", "is", null)
      .neq("gmail_id", "")
      .gte("sent_at", startOfTodayUtc);

    const fuPromise = shouldCheckFollowUps
      ? Promise.resolve(
          client
            .from("scheduled_followups")
            .select("id", { count: "exact", head: true })
            .eq("owner_id", ownerId)
            .eq("status", "sent")
            .not("gmail_id", "is", null)
            .neq("gmail_id", "")
            .gte("sent_at", startOfTodayUtc),
        ).catch(() => ({ count: 0, error: null }))
      : Promise.resolve({ count: 0, error: null });

    const [msgRes, fuRes] = await Promise.all([msgPromise, fuPromise]);
    if (!msgRes.error && typeof msgRes.count === "number" && Number.isFinite(msgRes.count)) {
      const fuCount =
        !fuRes.error && typeof fuRes.count === "number" && Number.isFinite(fuRes.count)
          ? fuRes.count
          : 0;
      return msgRes.count + fuCount;
    }
    return null;
  } catch {
    return null;
  }
}

export async function loadOwnerContext(ownerId: string): Promise<OwnerContext> {
  const client = requireClient();
  const now = new Date();
  // Every safety-relevant set is paginated to completion. Suppression/reply
  // query errors abort the lane (throw) instead of sending blind, and a set
  // larger than the safety ceiling refuses the run rather than truncating.
  const [leadRows, campaignRows, messageRows, suppressionRows, replyRows, remoteSettings, autoFollowUpSettings, exactSentToday, followUpSentTodayRows] =
    await Promise.all([
      fetchAllPages<Row>(
        (from, to) =>
          client.from("leads").select(SCHEDULER_LEAD_COLUMNS).eq("owner_id", ownerId).order("id", { ascending: true }).range(from, to) as never,
        { label: "leads" },
      ),
      fetchAllPages<Row>(
        (from, to) =>
          client.from("campaigns").select(SCHEDULER_CAMPAIGN_COLUMNS).eq("owner_id", ownerId).order("id", { ascending: true }).range(from, to) as never,
        { label: "campaigns" },
      ),
      fetchAllPages<Row>(
        (from, to) =>
          client
            .from("messages")
            .select(SCHEDULER_MESSAGE_COLUMNS)
            .eq("owner_id", ownerId)
            .order("updated_at", { ascending: false })
            .order("id", { ascending: true })
            .range(from, to) as never,
        { label: "messages" },
      ),
      fetchAllPages<Row>(
        (from, to) =>
          client.from("suppressions").select("email").eq("owner_id", ownerId).order("email", { ascending: true }).range(from, to) as never,
        { label: "suppressions" },
      ),
      fetchAllPages<Row>(
        (from, to) =>
          client
            .from("replies")
            .select("id, lead_id, thread_id, received_at, classification")
            .eq("owner_id", ownerId)
            .order("id", { ascending: true })
            .range(from, to) as never,
        { label: "replies" },
      ),
      getSupabaseSettingsServer(ownerId).catch(() => null),
      // Fail-closed on read error (disabled + unavailable flag), never
      // fail-open enabled/max.
      getAutoFollowUpSettings(ownerId),
      countSentTodayExact(ownerId, client, now),
      // Per-campaign cap basis for the follow-up lane (slim columns, today
      // only). A missing table pre-migration must not block initial sends.
      fetchAllPages<Row>(
        (from, to) =>
          client
            .from("scheduled_followups")
            .select("campaign_id, status, gmail_id, sent_at")
            .eq("owner_id", ownerId)
            .eq("status", "sent")
            .gte("sent_at", new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString())
            .order("id", { ascending: true })
            .range(from, to) as never,
        { label: "scheduled_followups sent today" },
      ).catch(() => [] as Row[]),
    ]);

  const settings = remoteSettings ?? { ...DEFAULT_SETTINGS };
  const startOfTodayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  const sentToday =
    exactSentToday !== null
      ? exactSentToday
      : countVerifiedSentSince(
          messageRows.map((row) => ({
            status: str(row.status),
            gmail_id: row.gmail_id ? str(row.gmail_id) : null,
            sent_at: iso(row.sent_at),
          })),
          new Date(startOfTodayUtc).getTime(),
        );

  return {
    ownerId,
    settings,
    autoFollowUpSettings,
    leads: leadRows.map(leadFromRow),
    campaigns: campaignRows.map(campaignFromRow),
    messages: messageRows.map(messageFromRow),
    suppressions: new Set(
      suppressionRows.map((row) => str(row.email).toLowerCase()).filter(Boolean),
    ),
    replies: replyRows.map((row) => ({
      lead_id: row.lead_id ? str(row.lead_id) : null,
      thread_id: row.thread_id ? str(row.thread_id) : null,
      received_at: iso(row.received_at),
      classification: row.classification ? str(row.classification) : null,
    })),
    sentToday,
    sentTodayByCampaign: sentTodayByCampaign(
      messageRows.map((row) => ({
        campaign_id: row.campaign_id ? str(row.campaign_id) : null,
        status: str(row.status),
        gmail_id: row.gmail_id ? str(row.gmail_id) : null,
        sent_at: iso(row.sent_at),
      })),
      now.getTime(),
      followUpSentTodayRows.map((row) => ({
        campaign_id: row.campaign_id ? str(row.campaign_id) : null,
        status: str(row.status),
        gmail_id: row.gmail_id ? str(row.gmail_id) : null,
        sent_at: iso(row.sent_at),
      })),
    ),
  };
}

/** Lazily seed + return the per-campaign sent-today map for a context. */
export function ensureSentTodayByCampaign(context: OwnerContext, nowMs: number): Map<string, number> {
  if (!context.sentTodayByCampaign) {
    context.sentTodayByCampaign = sentTodayByCampaign(context.messages, nowMs);
  }
  return context.sentTodayByCampaign;
}

export function recordCampaignSend(context: OwnerContext, campaignId: string | null | undefined, nowMs: number): void {
  if (!campaignId) return;
  const map = ensureSentTodayByCampaign(context, nowMs);
  map.set(campaignId, (map.get(campaignId) ?? 0) + 1);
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

function duplicateScheduleKey(message: Message, recipient: string): string {
  return `${message.campaign_id ?? "none"}:${message.kind}:${message.step}:${recipient.trim().toLowerCase()}`;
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
    .filter((message) => isInitialOutreachMessage(message))
    .filter((message) => statuses.has(message.status))
    .filter((message) => !options.campaignId || message.campaign_id === options.campaignId)
    .filter((message) => !wantedIds || wantedIds.has(message.id))
    .slice(0, options.limit ?? 500);

  // Only Gatekeeper-passed emails may be scheduled. Held, blocked, pending
  // and unchecked rows return to Awaiting approval with the exact reason —
  // scheduling never fabricates a pass.
  const blockedByGatekeeper = targets.filter((message) => message.gatekeeper_status !== "passed");
  if (blockedByGatekeeper.length > 0) {
    await requireClient()
      .from("messages")
      .update({
        status: "pending_approval",
        approved_at: null,
        scheduled_for: null,
        schedule_timezone: null,
        schedule_reason: null,
        last_send_error:
          "Not Gatekeeper-passed: run the Gatekeeper and only schedule it once it passes.",
        updated_at: new Date().toISOString(),
      } as never)
      .eq("owner_id", ownerId)
      .in("status", [...statuses])
      .in("id", blockedByGatekeeper.map((message) => message.id));
  }
  const schedulableTargets = targets.filter((message) => message.gatekeeper_status === "passed");
  if (schedulableTargets.length === 0 && blockedByGatekeeper.length > 0) {
    return {
      scheduled: 0,
      nextAt: null,
      rolledToNextDay: 0,
      info: `${blockedByGatekeeper.length} email${blockedByGatekeeper.length === 1 ? " is" : "s are"} not Gatekeeper-passed and cannot be scheduled until checked and passed.`,
    };
  }

  const occupied = new Set(
    context.messages
      .filter((message) => message.status === "sent" && message.to_email)
      .map((message) => duplicateScheduleKey(message, message.to_email as string)),
  );
  const duplicateIds: string[] = [];
  const effectiveTargets = schedulableTargets.filter((message) => {
    const recipient = message.to_email ?? leadMap.get(message.lead_id)?.email ?? "";
    if (!recipient) return true;
    const key = duplicateScheduleKey(message, recipient);
    if (occupied.has(key)) {
      duplicateIds.push(message.id);
      return false;
    }
    occupied.add(key);
    return true;
  });
  if (duplicateIds.length) {
    await requireClient().from("messages").update({
      status: "cancelled",
      scheduled_for: null,
      error: "Duplicate scheduled email cancelled: an earlier recipient/campaign step already exists.",
      last_send_error: "Duplicate scheduled email cancelled.",
      updated_at: new Date().toISOString(),
    } as never).eq("owner_id", ownerId).in("status", [...statuses]).in("id", duplicateIds);
  }

  if (effectiveTargets.length === 0) {
    return { scheduled: 0, nextAt: null, rolledToNextDay: 0, info: "Nothing waiting to schedule." };
  }

  // Exact minutes already promised to another email (checked directly in DB so
  // even queues >2,000 rows never collide onto the same minute).
  const bookedSlotSet = new Set(
    context.messages
      .filter(
        (message) =>
          (message.status === "scheduled" || message.status === "sending") && message.scheduled_for,
      )
      .map((message) => message.scheduled_for as string)
      .filter(Boolean),
  );
  try {
    // Paged: limit(5000) still returns at most 1,000 rows from PostgREST,
    // so booked minutes past that were invisible and could collide.
    const bookedRows = (table: string) =>
      fetchAllPages<Row>(
        (from, to) =>
          requireClient()
            .from(table as never)
            .select("scheduled_for")
            .eq("owner_id", ownerId)
            .in("status", ["scheduled", "sending"])
            .not("scheduled_for", "is", null)
            .order("scheduled_for", { ascending: true })
            .order("id", { ascending: true })
            .range(from, to) as never,
        { label: `${table} booked slots` },
      ).catch(() => [] as Row[]);
    const [liveBookedMsgs, liveBookedFollowUps] = await Promise.all([
      bookedRows("messages"),
      bookedRows("scheduled_followups"),
    ]);
    for (const row of liveBookedMsgs) {
      const slot = str(row.scheduled_for);
      if (slot) bookedSlotSet.add(slot);
    }
    for (const row of liveBookedFollowUps) {
      const slot = str(row.scheduled_for);
      if (slot) bookedSlotSet.add(slot);
    }
  } catch {
    /* non-blocking: context.messages fallback still protects active rows */
  }
  const bookedSlots = Array.from(bookedSlotSet);

  // Deliverability gate first: a guessed role address that its own site never
  // mentions is the exact class that bounced as "Address not found". It is held
  // before it can ever be queued, and the reason is stored on the row.
  const deliverabilityById = new Map<string, VerifyRecoverResult | null>();
  await Promise.all([
    hydrateLeadResearchByIds(
      ownerId,
      effectiveTargets.map((m) => m.lead_id),
      context.leads,
    ),
    hydrateMessagesForRepair(
      ownerId,
      effectiveTargets.map((m) => m.id),
      context.messages,
    ),
  ]);
  const deliverabilityQueue = [...effectiveTargets];
  await Promise.all(
    Array.from({ length: Math.min(5, deliverabilityQueue.length) }, async () => {
      for (;;) {
        const message = deliverabilityQueue.shift();
        if (!message) return;
        const lead = leadMap.get(message.lead_id) ?? null;
        deliverabilityById.set(
          message.id,
          await verifyOrRecoverRealEmail({
            ownerId,
            lead: lead as unknown as VerifyLeadLike,
            currentEmail: message.to_email ?? lead?.email ?? null,
            excludedEmails: getLeadBouncedEmails(lead),
            timeoutMs: 6_000,
          }).catch(() => null),
        );
      }
    }),
  );

  // Scheduling approved mail checks the EXACT approved copy/hash and queues
  // it unchanged. It never repairs/rewrites; a failing row is held with its
  // original copy intact for an explicit fix action.
  const repairedById = new Map<string, { subject: string; body: string }>();
  const blocked: { id: string; result: ScheduledRepairResult }[] = [];
  const schedulable: Message[] = [];
  for (const message of effectiveTargets) {
    const lead = leadMap.get(message.lead_id) ?? null;
    const deliverability = deliverabilityById.get(message.id);
    if (deliverability && !deliverability.ok) {
      const reason =
        deliverability.reason === RECOVERY_NOT_FOUND_REASON
          ? "No verified email found on website or online"
          : deliverability.reason ?? RECOVERY_NOT_FOUND_REASON;
      blocked.push({
        id: message.id,
        result: {
          passed: false,
          subject: message.subject ?? "",
          body: message.body ?? "",
          reasons: [reason],
          report: null,
          source: "deterministic",
        },
      });
      continue;
    }
    if (deliverability?.recovered && deliverability.email) {
      if (lead) {
        lead.email = deliverability.email;
        lead.email_norm = deliverability.email;
        lead.email_verified = true;
      }
      console.info(
        `[scheduler] Auto-updated recipient to verified email found on website (${message.id} -> ${deliverability.email})`,
      );
    }
    const repair = checkExactScheduledCopy({
      message,
      lead: lead as unknown as ScheduledRepairContext["lead"],
      senderName: context.settings.sender_name,
      senderCompany: context.settings.sender_company,
      senderRole: context.settings.sender_role,
      verifiedHash: message.gatekeeper_verified_hash || message.gatekeeper_report?.verifiedContentHash || null,
    });
    if (!repair.passed) {
      blocked.push({ id: message.id, result: repair });
      continue;
    }
    schedulable.push(message);
  }

  const client = requireClient();
  for (const held of blocked) {
    const nowIso = new Date().toISOString();
    await client
      .from("messages")
      .update({
        status: "pending_approval",
        approved_at: null,
        scheduled_for: null,
        schedule_timezone: null,
        schedule_reason: null,
        gatekeeper_status: "held",
        gatekeeper_verified_hash: null,
        gatekeeper_score: held.result.report?.score ?? 0,
        gatekeeper_report: held.result.report ?? heldReportFor(held.result, held.result),
        gatekeeper_checked_at: nowIso,
        last_send_error: held.result.reasons[0] ?? "Held by the outreach protocol before scheduling.",
        updated_at: nowIso,
      } as never)
      .eq("owner_id", ownerId)
      .in("status", [...statuses])
      .eq("id", held.id);
  }

  if (schedulable.length === 0) {
    return {
      scheduled: 0,
      nextAt: null,
      rolledToNextDay: 0,
      info: blocked.length
        ? `${blocked.length} email${blocked.length === 1 ? " is" : "s are"} held on the Approved tab with an exact reason.`
        : "Nothing waiting to schedule.",
    };
  }

  const candidates: ScheduleCandidate[] = schedulable.map((message) => ({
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
    bookedSlots,
  });

  let scheduled = 0;
  let dbFailed = 0;
  for (const entry of plan.entries) {
    const scheduledMessage = schedulable.find((message) => message.id === entry.id);
    const scheduledLead = scheduledMessage ? leadMap.get(scheduledMessage.lead_id) : null;
    const nowIso = new Date().toISOString();
    const { data: saved, error } = await client
      .from("messages")
      .update({
        status: "scheduled",
        scheduled_for: entry.scheduledFor,
        schedule_timezone: entry.timeZone,
        schedule_reason: entry.reason,
        error: null,
        processing_started_at: null,
        send_attempts: 0,
        last_send_error: null,
        to_email: scheduledLead?.email ?? scheduledMessage?.to_email ?? null,
        gatekeeper_status: "passed",
        gatekeeper_checked_at: nowIso,
        updated_at: nowIso,
      } as never)
      .eq("owner_id", ownerId)
      .eq("id", entry.id)
      // Never re-plan a row that already left the approved state: a
      // concurrent schedule/send must keep its promised instant.
      .in("status", [...statuses])
      .eq("gatekeeper_status", "passed")
      .select("id, status, scheduled_for")
      .single();
    if (error) {
      // One optional metadata column must never cost a valid queue slot: retry the
      // bare minimum so status=scheduled + scheduled_for always commits.
      console.warn(
        "[scheduler] rich schedule update failed, retrying minimal",
        entry.id,
        error.code,
        error.message,
      );
      const minimal = await client
        .from("messages")
        .update({
          status: "scheduled",
          scheduled_for: entry.scheduledFor,
          updated_at: nowIso,
        } as never)
        .eq("owner_id", ownerId)
        .eq("id", entry.id)
        .in("status", [...statuses])
        .select("id, status, scheduled_for")
        .single();
      const minimalResult = minimal as unknown as {
        data?: Row | null;
        error?: { code?: string; message?: string } | null;
      };
      const minimalRow = minimalResult.data ?? null;
      if (
        !minimalResult.error &&
        minimalRow &&
        minimalRow.status === "scheduled" &&
        Boolean(minimalRow.scheduled_for)
      ) {
        scheduled += 1;
      } else {
        dbFailed += 1;
        // Keep the real database error on the row so the review queue can offer a
        // retry instead of calling the email deletable.
        const exact = minimalResult.error ?? error;
        console.warn("[scheduler] could not schedule", entry.id, exact.code, exact.message);
        await client
          .from("messages")
          .update({
            last_send_error: `DB error ${exact.code ?? ""}: ${exact.message}`.trim().slice(0, 500),
            updated_at: nowIso,
          } as never)
          .eq("owner_id", ownerId)
          .in("status", [...statuses])
          .eq("id", entry.id);
      }
    } else if (saved && (saved as Row).status === "scheduled" && Boolean((saved as Row).scheduled_for)) {
      scheduled += 1;
    } else {
      dbFailed += 1;
      console.warn("[scheduler] database did not confirm scheduled transition", entry.id);
    }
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
    info: `${scheduled === 1 ? "1 email queued for its local prime window." : `${scheduled} emails queued for their local prime windows.`}${
      dbFailed ? ` ${dbFailed} could not be written to the database (system error) and can be retried.` : ""
    }`,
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

/**
 * Rows abandoned in `sending` by a dead worker have an UNKNOWN outcome: the
 * worker may have died after Gmail accepted the email. Requeueing them risks
 * a duplicate, so they park as `send_unknown` for reconciliation (the
 * deterministic Message-ID makes that checkable in Gmail).
 */
export async function releaseStaleLocks(now: Date = new Date(), onlyOwnerId?: string): Promise<number> {
  const client = requireClient();
  const cutoff = new Date(now.getTime() - STALE_LOCK_MS).toISOString();
  // A user-triggered run must never mutate another owner's rows; only the
  // system cron (no owner) sweeps everyone.
  let query = client
    .from("messages")
    .update({
      status: "send_unknown",
      processing_started_at: null,
      last_send_error: SEND_UNKNOWN_REASON,
      error: SEND_UNKNOWN_REASON,
      updated_at: now.toISOString(),
    } as never)
    .eq("status", "sending")
    .eq("kind", "initial")
    .lt("processing_started_at", cutoff)
    .not("scheduled_for", "is", null);
  if (onlyOwnerId) query = query.eq("owner_id", onlyOwnerId);
  const { data, error } = await query.select("id");
  if (error) {
    console.warn("[scheduler] stale initial lock release failed:", error.message);
    return 0;
  }
  return ((data ?? []) as Row[]).length;
}

/** Follow-up rows abandoned in `sending`: unknown outcome, park — never requeue blind. */
export async function releaseStaleFollowUpLocks(
  now: Date = new Date(),
  clientOverride?: unknown,
  onlyOwnerId?: string,
): Promise<number> {
  const client = (clientOverride ?? requireClient()) as NonNullable<typeof supabaseServer>;
  const cutoff = new Date(now.getTime() - STALE_LOCK_MS).toISOString();
  let query = client
    .from("scheduled_followups")
    .update({
      status: "send_unknown",
      processing_started_at: null,
      last_send_error: SEND_UNKNOWN_REASON,
      updated_at: now.toISOString(),
    } as never)
    .eq("status", "sending")
    .lt("processing_started_at", cutoff)
    .not("scheduled_for", "is", null);
  if (onlyOwnerId) query = query.eq("owner_id", onlyOwnerId);
  const { data, error } = await query.select("id");
  if (error) {
    console.warn("[scheduler] stale follow-up lock release failed:", error.message);
    return 0;
  }
  return ((data ?? []) as Row[]).length;
}

const BLOCKED_AUTH_RETRY_MS = 30 * 60_000;

/**
 * Parked-for-reconnect rows re-enter the queue after a cooldown, so fixing
 * the Gmail connection is enough — no manual retry needed. If auth is still
 * broken they simply park again without burning send attempts.
 */
export async function unparkBlockedAuth(
  table: "messages" | "scheduled_followups",
  now: Date = new Date(),
  clientOverride?: unknown,
  onlyOwnerId?: string,
): Promise<number> {
  const client = (clientOverride ?? supabaseServer) as NonNullable<typeof supabaseServer> | null;
  if (!client) return 0;
  const cutoff = new Date(now.getTime() - BLOCKED_AUTH_RETRY_MS).toISOString();
  try {
    // Keep the promised `scheduled_for`: rewriting it to "now" would move
    // the email out of its prime window (and, for a row parked before its
    // window, send it early). Only a row with no stored instant gets one.
    let keptQuery = client
      .from(table)
      .update({
        status: "scheduled",
        processing_started_at: null,
        updated_at: now.toISOString(),
      } as never)
      .eq("status", "blocked_auth")
      .lt("updated_at", cutoff)
      .not("scheduled_for", "is", null);
    if (onlyOwnerId) keptQuery = keptQuery.eq("owner_id", onlyOwnerId);
    const kept = await keptQuery.select("id");
    if (kept.error) return 0;
    let filledQuery = client
      .from(table)
      .update({
        status: "scheduled",
        scheduled_for: now.toISOString(),
        processing_started_at: null,
        updated_at: now.toISOString(),
      } as never)
      .eq("status", "blocked_auth")
      .lt("updated_at", cutoff)
      .is("scheduled_for", null);
    if (onlyOwnerId) filledQuery = filledQuery.eq("owner_id", onlyOwnerId);
    const filled = await filledQuery.select("id");
    if (filled.error) return ((kept.data ?? []) as Row[]).length;
    return ((kept.data ?? []) as Row[]).length + ((filled.data ?? []) as Row[]).length;
  } catch {
    return 0;
  }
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
  const rpcRows = data as unknown as Row[] | null;
  if (!error && Array.isArray(rpcRows) && rpcRows.length > 0) {
    const mapped = rpcRows.map(messageFromRow);
    const initials: Message[] = [];
    const legacyFollowUpIds: string[] = [];
    const earlyIds: string[] = [];
    for (const row of mapped) {
      // Defense in depth: whatever the claim returned, a row whose
      // promised instant has not arrived goes straight back to the queue.
      if (!isScheduledDue(row.scheduled_for, now.getTime())) {
        earlyIds.push(row.id);
      } else if (isInitialOutreachMessage(row)) {
        initials.push(row);
      } else {
        legacyFollowUpIds.push(row.id);
      }
    }
    if (earlyIds.length > 0) {
      console.warn("[scheduler] claim returned not-yet-due rows; restored to queue", earlyIds);
      await client
        .from("messages")
        .update({
          status: "scheduled",
          processing_started_at: null,
          updated_at: nowIso,
        } as never)
        .eq("owner_id", ownerId)
        .in("id", earlyIds);
    }
    if (legacyFollowUpIds.length > 0) {
      await client
        .from("messages")
        .update({
          status: "scheduled",
          processing_started_at: null,
          updated_at: nowIso,
        } as never)
        .eq("owner_id", ownerId)
        .in("id", legacyFollowUpIds);
      await migrateLegacyFollowUpsForOwner(ownerId, client).catch(() => undefined);
    }
    if (initials.length > 0) return initials;
  }

  // Migration not applied yet or only follow-ups matched RPC: claim ONLY initial emails atomically.
  if (error && !/claim_scheduled_messages|schema cache|function/i.test(error.message)) {
    console.warn("[scheduler] claim rpc failed:", error.message);
  }
  const { data: dueRows, error: dueError } = await client
    .from("messages")
    .select("id")
    .eq("owner_id", ownerId)
    .eq("status", "scheduled")
    .eq("kind", "initial")
    .lte("step", 1)
    .lte("scheduled_for", nowIso)
    .order("scheduled_for", { ascending: true })
    .limit(limit);
  if (dueError) throw new Error(`Unable to find due scheduled messages: ${dueError.message}`);
  const claimed: Message[] = [];
  for (const row of (dueRows ?? []) as Row[]) {
    const { data: updated, error: updateError } = await client
      .from("messages")
      .update({ status: "sending", processing_started_at: nowIso } as never)
      .eq("owner_id", ownerId)
      .eq("id", str(row.id))
      .eq("status", "scheduled")
      .eq("kind", "initial")
      // Re-assert due-ness in the claiming UPDATE itself: a concurrent
      // reschedule to a later prime window must win over this claim.
      .lte("scheduled_for", nowIso)
      .select("id, lead_id, campaign_id, step, kind, subject, body, angle, rationale, service, status, gmail_id, thread_id, rfc_message_id, sent_at, error, approved_at, scheduled_for, schedule_timezone, schedule_reason, processing_started_at, send_attempts, last_send_error, to_email, tracking_id, opened_at, last_opened_at, open_count, gatekeeper_status, gatekeeper_score, gatekeeper_report, gatekeeper_checked_at, gatekeeper_verified_hash, created_at, updated_at");
    if (updateError) continue;
    const claimedRow = ((updated ?? []) as Row[])[0];
    if (claimedRow) claimed.push(messageFromRow(claimedRow));
  }
  return claimed;
}

/** Claim due follow-ups strictly from `public.scheduled_followups` via `claim_scheduled_followups()`. */
export async function claimDueFollowUps(
  ownerId: string,
  limit = WORKER_BATCH_SIZE,
  now: Date = new Date(),
  clientOverride?: unknown,
): Promise<ScheduledFollowUp[]> {
  const client = (clientOverride ?? requireClient()) as NonNullable<typeof supabaseServer>;
  const nowIso = now.toISOString();
  try {
    const { data, error } = await client.rpc("claim_scheduled_followups", {
      p_owner_id: ownerId,
      p_limit: limit,
      p_now: nowIso,
    } as never);
    const rpcRows = data as unknown as Row[] | null;
    if (!error && Array.isArray(rpcRows)) {
      const mapped = rpcRows.map(scheduledFollowUpFromRow);
      const due = mapped.filter((row) => isScheduledDue(row.scheduled_for, now.getTime()));
      const earlyIds = mapped.filter((row) => !due.includes(row)).map((row) => row.id);
      if (earlyIds.length > 0) {
        console.warn("[scheduler] follow-up claim returned not-yet-due rows; restored", earlyIds);
        await client
          .from("scheduled_followups")
          .update({
            status: "scheduled",
            processing_started_at: null,
            updated_at: nowIso,
          } as never)
          .eq("owner_id", ownerId)
          .in("id", earlyIds);
      }
      return due;
    }
    if (error && !/claim_scheduled_followups|schema cache|function/i.test(error.message)) {
      console.warn("[scheduler] claim_scheduled_followups rpc failed:", error.message);
    }
  } catch {
    /* fallback below */
  }

  const { data: dueRows, error: dueError } = await client
    .from("scheduled_followups")
    .select("id")
    .eq("owner_id", ownerId)
    .eq("status", "scheduled")
    .lte("scheduled_for", nowIso)
    .order("scheduled_for", { ascending: true })
    .limit(limit);
  if (dueError) throw new Error(`Unable to find due scheduled follow-ups: ${dueError.message}`);
  const claimed: ScheduledFollowUp[] = [];
  for (const row of (dueRows ?? []) as Row[]) {
    const { data: updated, error: updateError } = await client
      .from("scheduled_followups")
      .update({ status: "sending", processing_started_at: nowIso } as never)
      .eq("owner_id", ownerId)
      .eq("id", str(row.id))
      .eq("status", "scheduled")
      .lte("scheduled_for", nowIso)
      .select(SCHEDULED_FOLLOWUP_COLUMNS);
    if (updateError) continue;
    const claimedRow = ((updated ?? []) as Row[])[0];
    if (claimedRow) claimed.push(scheduledFollowUpFromRow(claimedRow));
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
    if (isFollowUpPausedMessage(message)) {
      return "Paused by user";
    }
    const replied =
      lead.status === "replied" ||
      context.replies.some(
        (reply) =>
          String(reply.classification ?? "").toLowerCase() !== "bounce" &&
          (reply.lead_id === lead.id ||
            (message.thread_id && reply.thread_id === message.thread_id)),
      );
    if (replied) return "Stopped automatically — prospect replied";

    const maxFollowUps = context.autoFollowUpSettings?.maxFollowUps ?? 5;
    const sentFollowUps = context.messages.filter(
      (m) => m.lead_id === lead.id && m.kind === "followup" && isVerifiedSent(m),
    ).length;
    if (sentFollowUps >= maxFollowUps) {
      return `Stopped automatically — reached max follow-ups (${sentFollowUps}/${maxFollowUps})`;
    }
  }
  const hasBouncedMsg = context.messages.some(
    (m) =>
      m.lead_id === lead.id &&
      (m.status === "bounced" ||
        (m.status === "failed" &&
          /bounce|address not found|undeliverable|550\s+5\.1\.1/i.test(
            `${m.last_send_error ?? ""} ${m.error ?? ""}`,
          ))),
  );
  if (lead.status === "bounced" || hasBouncedMsg) {
    return "Stopped automatically — address bounced";
  }
  if (lead.do_not_contact) {
    return "Stopped automatically — address bounced or was marked do not contact";
  }
  if (lead.status === "unsubscribed" || lead.status === "suppressed") {
    return "Stopped automatically — prospect opted out";
  }
  if (message.gatekeeper_status === "blocked") {
    return "Stopped automatically — blocked by the Gatekeeper";
  }
  if (lead.status === "converted") return "Stopped automatically — prospect converted";
  if (lead.status === "disqualified") return "Stopped automatically — prospect disqualified";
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

export interface SendOutcome {
  sent: boolean;
  retryable: boolean;
  error?: string;
  gmailId?: string;
  threadId?: string;
  /** Failure classification: auth parks, ambiguous never auto-retries. */
  kind?: GmailFailureKind;
}

/**
 * Sender-identity gate for both scheduler lanes. Gmail silently rewrites an
 * unverified From to the connected account, so a configured sender that is
 * not the connected account or a verified "Send mail as" alias must never
 * dispatch. The row parks as `blocked_auth` (kind "auth"): not failed, no
 * send attempt burned, and `unparkBlockedAuth` re-queues it once the alias
 * is verified or Google is reconnected as that mailbox. A failed alias
 * check parks the same way — never send as the wrong identity.
 */
async function verifiedSenderEmail(input: {
  ownerId: string;
  accessToken: string;
  settings: Settings;
  fetchFn?: typeof fetch;
}): Promise<{ senderEmail: string } | { outcome: SendOutcome }> {
  const assessment = await resolveSenderForSend({
    configured: input.settings.sender_email,
    connectedEmail: await loadGoogleConnectionEmail(input.ownerId),
    accessToken: input.accessToken,
    fetchFn: input.fetchFn,
  });
  if (assessment.ok && assessment.effectiveFrom) {
    return { senderEmail: assessment.effectiveFrom };
  }
  return {
    outcome: {
      sent: false,
      retryable: false,
      kind: "auth",
      error: assessment.message,
    },
  };
}

/**
 * Update one row and confirm it actually changed. Counters in the lanes may
 * only increment when this returns true; an {error} or zero-row update is a
 * surfaced failure, never a counted success.
 */
export async function updateRowConfirmed(
  client: unknown,
  table: "messages" | "scheduled_followups",
  ownerId: string,
  id: string,
  patch: Record<string, unknown>,
): Promise<boolean> {
  try {
    const db = client as NonNullable<typeof supabaseServer>;
    const { data, error } = await db
      .from(table)
      .update(patch as never)
      .eq("owner_id", ownerId)
      .eq("id", id)
      .select("id");
    return !error && Array.isArray(data) && data.length > 0;
  } catch {
    return false;
  }
}

/**
 * Persist a failed state with a clear plain-English reason and structured
 * diagnosis inside `last_send_error` and `gatekeeper_report`. Never leaves a
 * row in `sent` or `scheduled`.
 */
export async function markServerMessageFailed(input: {
  ownerId: string;
  message: Pick<Message, "id" | "send_attempts" | "gatekeeper_report">;
  diagnosis: SendFailureDiagnosis;
  attempts?: number;
}): Promise<boolean> {
  const client = requireClient();
  const nextAttempt = input.attempts ?? num(input.message.send_attempts, 0) + 1;
  const errorText = input.diagnosis.failureReason.trim() || "Send failed with no error detail returned.";
  const nowIso = new Date().toISOString();
  const mergedReport = mergeDiagnosisIntoGatekeeperReport(input.message.gatekeeper_report, input.diagnosis);

  const patch: Record<string, unknown> = {
    status: "failed",
    scheduled_for: null,
    error: errorText,
    last_send_error: errorText,
    send_attempts: nextAttempt,
    processing_started_at: null,
    gatekeeper_report: mergedReport,
    updated_at: nowIso,
  };

  if (await updateRowConfirmed(client, "messages", input.ownerId, input.message.id, patch)) {
    return true;
  }
  delete patch.gatekeeper_report;
  return updateRowConfirmed(client, "messages", input.ownerId, input.message.id, patch);
}

function publicOrigin(): string {
  return resolveProductionAppUrl(process.env.APP_URL ?? process.env.NEXT_PUBLIC_APP_URL ?? "");
}

export async function sendWithGmail(input: {
  ownerId: string;
  accessToken: string;
  message: Message;
  lead: Lead;
  campaign: Campaign | null;
  settings: Settings;
  context: OwnerContext;
  /** Stage 4 copy approved by the protocol in the scheduler loop. */
  approvedBody?: string;
  /** Subject that passed with the repaired body. */
  approvedSubject?: string;
  /** Verified recipient recovered by the email engine for this dispatch. */
  recipientEmail?: string;
  fetchFn?: typeof fetch;
}): Promise<SendOutcome> {
  const { message, lead, settings, context } = input;
  // Sender identity: the Settings address only when Gmail will honour it
  // (connected account or verified send-as alias); otherwise park, unsent.
  const sender = await verifiedSenderEmail({
    ownerId: input.ownerId,
    accessToken: input.accessToken,
    settings,
    fetchFn: input.fetchFn,
  });
  if ("outcome" in sender) return sender.outcome;
  const senderEmail = sender.senderEmail;
  // A stored address can carry angle brackets, a trailing period or a newline
  // from a spreadsheet import. Clean it before it becomes a Gmail 400.
  const recipient = sanitizeRecipientEmail(input.recipientEmail ?? lead.email);
  if (!recipient) {
    return {
      sent: false,
      retryable: false,
      error: `Prospect email is missing or invalid: "${String(lead.email ?? "").slice(0, 120)}".`,
    };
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
  const shouldTrackOpen = message.kind !== "reply";
  const trackingId = shouldTrackOpen
    ? (message.tracking_id?.trim() || crypto.randomUUID())
    : null;
  const client = requireClient();
  if (shouldTrackOpen && trackingId) {
    try {
      await client
        .from("messages")
        .update({ tracking_id: trackingId } as never)
        .eq("owner_id", input.ownerId)
        .eq("id", message.id);
    } catch {
      /* non-blocking */
    }
  }
  const pixelUrl =
    shouldTrackOpen && trackingId
      ? buildOpenPixelUrl(origin, {
          ownerId: input.ownerId,
          messageId: message.id,
          trackingId,
          leadId: lead.id,
        })
      : null;
  // Scheduled sends leave through the same canonical sign-off as manual ones.
  const finalBody = enforceSingleCanonicalSignOff(input.approvedBody ?? message.body ?? "", settings.sender_name || "", {
    company: settings.sender_company,
    role: settings.sender_role,
  });
  const templateInput = {
    body: finalBody,
    footer: [settings.email_footer, settings.signature].filter(Boolean).join("\n\n"),
    includeOptOutFooter: settings.include_opt_out_footer === true,
    template: normalizeEmailTemplate(settings.email_template),
    appUrl: origin,
    senderName: settings.sender_name,
    senderRole: settings.sender_role,
    senderCompany: settings.sender_company,
  };
  // Deterministic (or previously stored) RFC Message-ID, persisted BEFORE
  // dispatch so an ambiguous outcome can be reconciled in Gmail.
  const rfcMessageId = message.rfc_message_id?.trim() || createRfcMessageId(message.id, senderEmail);
  await updateRowConfirmed(client, "messages", input.ownerId, message.id, {
    rfc_message_id: rfcMessageId,
    ...(trackingId ? { tracking_id: trackingId } : {}),
  });
  const previousSent = context.messages
    .filter((row) => row.lead_id === lead.id && row.status === "sent")
    .sort((a, b) => (b.sent_at ?? "").localeCompare(a.sent_at ?? ""))[0];

  const raw = buildRawEmail({
    to: recipient,
    from: senderEmail,
    fromName: settings.sender_name || settings.sender_company || senderEmail,
    subject: input.approvedSubject ?? message.subject ?? "(no subject)",
    body: finalBody,
    rfcMessageId,
    inReplyTo: message.kind === "followup" ? previousSent?.rfc_message_id ?? null : null,
    htmlBody: buildOutgoingEmailHtml(templateInput),
    plainBody: buildOutgoingEmailText(templateInput),
    openPixelUrl: pixelUrl,
    plainTextOnly: deliverability.preferPlainText,
  });

  let res: Response;
  try {
    res = await (input.fetchFn ?? fetch)(`${GMAIL_API}/messages/send`, {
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
      // A hung Gmail call would burn the whole serverless budget. A timeout
      // is AMBIGUOUS (Gmail may have accepted it): park, never blind-retry.
      signal: AbortSignal.timeout(GMAIL_TIMEOUT_MS),
    });
  } catch (error) {
    const cls = classifyGmailThrownError(error);
    return {
      sent: false,
      retryable: cls.retryable,
      kind: cls.kind,
      error: cls.needsReconciliation
        ? SEND_UNKNOWN_REASON
        : error instanceof Error
          ? error.message
          : String(error),
    };
  }

  const text = await res.text().catch(() => "");
  if (!res.ok) {
    let detail = `Gmail send failed (${res.status}).`;
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } };
      detail = parsed.error?.message ?? detail;
    } catch {
      /* keep the status line */
    }
    const cls = classifyGmailHttpFailure(res.status, detail);
    return {
      sent: false,
      retryable: cls.retryable,
      kind: cls.kind,
      error: cls.parkForReconnect ? BLOCKED_AUTH_REASON : detail,
    };
  }

  let sentId = "";
  let threadId = previousSent?.thread_id ?? "";
  try {
    const parsed = JSON.parse(text) as { id?: string; threadId?: string };
    sentId = typeof parsed.id === "string" ? parsed.id.trim() : "";
    threadId = parsed.threadId ?? threadId;
  } catch {
    sentId = "";
  }

  // `sent` is a claim about Gmail, not about our own HTTP call: without a real
  // message id the email is not marked sent.
  if (!sentId) {
    // 2xx without an id: Gmail may have accepted it. Ambiguous — park for
    // reconciliation instead of retrying into a duplicate.
    return { sent: false, retryable: false, kind: "ambiguous", error: SEND_UNKNOWN_REASON };
  }

  const nowIso = new Date().toISOString();
  // Only post-send update + explicit error inspection + minimal fallback retry
  // so a Gmail-sent message can NEVER stay stuck as 'scheduled' or 'sending'.
  const persisted = await persistGmailSentStatus({
    client,
    ownerId: input.ownerId,
    messageId: message.id,
    sentId,
    threadId: threadId || null,
    rfcMessageId,
    trackingId: trackingId ?? message.id,
    sendAttempts: num(message.send_attempts, 0) + 1,
    nowIso,
  });
  if (!persisted.ok) {
    // Gmail CONFIRMED the send; only our bookkeeping failed. Never report
    // this as a failed send inviting a duplicate requeue: park the row as
    // send_unknown carrying the Gmail id, and report sent with the error.
    await updateRowConfirmed(client, "messages", input.ownerId, message.id, {
      status: "send_unknown",
      gmail_id: sentId,
      thread_id: threadId || null,
      rfc_message_id: rfcMessageId,
      processing_started_at: null,
      last_send_error: `Gmail sent this email (id ${sentId}) but the database update failed: ${persisted.error ?? "unconfirmed"}. Do not resend; reconcile the row to sent.`,
      updated_at: nowIso,
    });
    return {
      sent: true,
      retryable: false,
      gmailId: sentId,
      threadId: threadId || undefined,
      error: `Gmail sent the email but saving that fact failed (${persisted.error ?? "database unconfirmed"}); the row is parked as send_unknown with its Gmail id so it cannot be resent.`,
    };
  }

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

  return { sent: true, retryable: false, gmailId: sentId, threadId: threadId || undefined };
}

/**
 * Persist post-send status right after Gmail returns `sentId`.
 * Explicitly checks `{ error }`; if the full update fails (e.g. schema drift or transient
 * Postgres hiccup), immediately runs minimal `{ status: 'sent', sent_at, gmail_id }` and
 * retries once after 500ms so Gmail-sent rows never stay stuck in 'scheduled'/'sending'.
 */
export async function persistGmailSentStatus(input: {
  client: unknown;
  ownerId: string;
  messageId: string;
  sentId: string;
  threadId?: string | null;
  rfcMessageId?: string | null;
  trackingId?: string | null;
  sendAttempts?: number;
  nowIso?: string;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<{ ok: boolean; usedFallback: boolean; error?: string }> {
  const db = input.client as NonNullable<typeof supabaseServer>;
  const nowIso = input.nowIso ?? new Date().toISOString();
  const wait = input.sleepFn ?? sleep;

  try {
    const { data: confirmed, error: confirmError } = await db
      .from("messages")
      .update({
        status: "sent",
        gmail_id: input.sentId,
        thread_id: input.threadId || null,
        ...(input.rfcMessageId ? { rfc_message_id: input.rfcMessageId } : {}),
        sent_at: nowIso,
        tracking_id: input.trackingId ?? input.messageId,
        send_attempts: input.sendAttempts ?? 1,
        processing_started_at: null,
        last_send_error: null,
        error: null,
        updated_at: nowIso,
      } as never)
      .eq("owner_id", input.ownerId)
      .eq("id", input.messageId)
      .select("status, gmail_id")
      .single();

    if (!confirmError && confirmed && (confirmed as Row).status === "sent" && str((confirmed as Row).gmail_id)) {
      return { ok: true, usedFallback: false };
    }
    console.warn(
      `[scheduler] Primary post-send update failed for ${input.messageId}: ${confirmError?.message ?? "unconfirmed row"}`,
    );
  } catch (err) {
    console.warn(
      `[scheduler] Primary post-send update threw for ${input.messageId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }

  const minimalPatch = {
    status: "sent",
    sent_at: nowIso,
    gmail_id: input.sentId,
  };

  let lastFallbackError = "Minimal fallback update failed.";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await wait(500);
    try {
      const { error: fbErr } = await db
        .from("messages")
        .update(minimalPatch as never)
        .eq("owner_id", input.ownerId)
        .eq("id", input.messageId);
      if (!fbErr) {
        return { ok: true, usedFallback: true };
      }
      lastFallbackError = fbErr.message || lastFallbackError;
    } catch (err) {
      lastFallbackError = err instanceof Error ? err.message : String(err);
    }
  }

  return { ok: false, usedFallback: true, error: lastFallbackError };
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
  initialProcessed?: number;
  followupsProcessed?: number;
  skippedReason?: string;
  errors: string[];
  blockedReason?: string | null;
  dailyCapReached?: boolean;
  campaignCapReached?: boolean;
  dailyCap?: number;
  sentToday?: number;
  deferred?: number;
  nextEligibleAt?: string | null;
}

/**
 * Minimal indexed check before loading any owner context (`leads`, `campaigns`, `messages`, `knowledge`).
 * Probes `.limit(1)` for either due `status = 'scheduled'` rows OR stale `status = 'sending'` locks (> 5 min old),
 * so idle 1-minute cron ticks cost near-zero IO.
 */
export async function hasDueScheduledMessages(
  now: Date = new Date(),
  onlyOwnerId?: string,
  clientOverride?: unknown,
): Promise<boolean> {
  const client = (clientOverride ?? requireClient()) as NonNullable<typeof supabaseServer>;
  const nowIso = now.toISOString();
  const staleCutoffIso = new Date(now.getTime() - STALE_LOCK_MS).toISOString();

  let dueQuery = client
    .from("messages")
    .select("id")
    .eq("status", "scheduled")
    .lte("scheduled_for", nowIso);
  if (onlyOwnerId) dueQuery = dueQuery.eq("owner_id", onlyOwnerId);

  const probeDue = async () => {
    const { data, error } = await dueQuery.limit(1);
    if (error) return true;
    return Array.isArray(data) && data.length > 0;
  };

  const probeStaleLock = async () => {
    try {
      let staleQuery = client
        .from("messages")
        .select("id")
        .eq("status", "sending")
        .lt("processing_started_at", staleCutoffIso);
      if (onlyOwnerId) staleQuery = staleQuery.eq("owner_id", onlyOwnerId);
      const { data, error } = await staleQuery.limit(1);
      if (error) return false;
      return Array.isArray(data) && data.length > 0;
    } catch {
      return false;
    }
  };

  const [hasDue, hasStale] = await Promise.all([probeDue(), probeStaleLock()]);
  return hasDue || hasStale;
}

/** 0-egress indexed probe strictly for Initial emails (`public.messages` with `kind = 'initial'`). */
export async function hasDueScheduledInitialMessages(
  now: Date = new Date(),
  onlyOwnerId?: string,
  clientOverride?: unknown,
): Promise<boolean> {
  const client = (clientOverride ?? requireClient()) as NonNullable<typeof supabaseServer>;
  const nowIso = now.toISOString();
  const staleCutoffIso = new Date(now.getTime() - STALE_LOCK_MS).toISOString();

  const probeDue = async () => {
    let q = client
      .from("messages")
      .select("id")
      .eq("status", "scheduled")
      .eq("kind", "initial")
      .lte("scheduled_for", nowIso);
    if (onlyOwnerId) q = q.eq("owner_id", onlyOwnerId);
    const { data, error } = await q.limit(1);
    if (error) return true;
    return Array.isArray(data) && data.length > 0;
  };

  const probeStaleLock = async () => {
    try {
      let q = client
        .from("messages")
        .select("id")
        .eq("status", "sending")
        .eq("kind", "initial")
        .lt("processing_started_at", staleCutoffIso);
      if (onlyOwnerId) q = q.eq("owner_id", onlyOwnerId);
      const { data, error } = await q.limit(1);
      if (error) return false;
      return Array.isArray(data) && data.length > 0;
    } catch {
      return false;
    }
  };

  const probeBlockedAuth = async () => {
    try {
      let q = client
        .from("messages")
        .select("id")
        .eq("status", "blocked_auth")
        .eq("kind", "initial")
        .lt("updated_at", new Date(now.getTime() - BLOCKED_AUTH_RETRY_MS).toISOString());
      if (onlyOwnerId) q = q.eq("owner_id", onlyOwnerId);
      const { data, error } = await q.limit(1);
      if (error) return false;
      return Array.isArray(data) && data.length > 0;
    } catch {
      return false;
    }
  };

  const [hasDue, hasStale, hasBlocked] = await Promise.all([probeDue(), probeStaleLock(), probeBlockedAuth()]);
  return hasDue || hasStale || hasBlocked;
}

/** 0-egress indexed probe strictly for Follow-Ups (`public.scheduled_followups`). */
export async function hasDueScheduledFollowUps(
  now: Date = new Date(),
  onlyOwnerId?: string,
  clientOverride?: unknown,
): Promise<boolean> {
  const client = (clientOverride ?? requireClient()) as NonNullable<typeof supabaseServer>;
  const nowIso = now.toISOString();
  const staleCutoffIso = new Date(now.getTime() - STALE_LOCK_MS).toISOString();

  const probeDue = async () => {
    let q = client
      .from("scheduled_followups")
      .select("id")
      .eq("status", "scheduled")
      .lte("scheduled_for", nowIso);
    if (onlyOwnerId) q = q.eq("owner_id", onlyOwnerId);
    const { data, error } = await q.limit(1);
    if (error) return true;
    return Array.isArray(data) && data.length > 0;
  };

  const probeStaleLock = async () => {
    try {
      let q = client
        .from("scheduled_followups")
        .select("id")
        .eq("status", "sending")
        .lt("processing_started_at", staleCutoffIso);
      if (onlyOwnerId) q = q.eq("owner_id", onlyOwnerId);
      const { data, error } = await q.limit(1);
      if (error) return false;
      return Array.isArray(data) && data.length > 0;
    } catch {
      return false;
    }
  };

  const probeBlockedAuth = async () => {
    try {
      let q = client
        .from("scheduled_followups")
        .select("id")
        .eq("status", "blocked_auth")
        .lt("updated_at", new Date(now.getTime() - BLOCKED_AUTH_RETRY_MS).toISOString());
      if (onlyOwnerId) q = q.eq("owner_id", onlyOwnerId);
      const { data, error } = await q.limit(1);
      if (error) return false;
      return Array.isArray(data) && data.length > 0;
    } catch {
      return false;
    }
  };

  const [hasDue, hasStale, hasBlocked] = await Promise.all([probeDue(), probeStaleLock(), probeBlockedAuth()]);
  return hasDue || hasStale || hasBlocked;
}

/** Combined 0-egress probe across BOTH isolated queues (`messages` initial AND `scheduled_followups`). */
export async function hasDueScheduledWork(
  now: Date = new Date(),
  onlyOwnerId?: string,
  clientOverride?: unknown,
): Promise<{ initialDue: boolean; followupsDue: boolean; anyDue: boolean }> {
  const [initialDue, followupsDue] = await Promise.all([
    hasDueScheduledInitialMessages(now, onlyOwnerId, clientOverride),
    hasDueScheduledFollowUps(now, onlyOwnerId, clientOverride),
  ]);
  return { initialDue, followupsDue, anyDue: initialDue || followupsDue };
}

/**
 * Hard anti-duplicate check: true if another row with the same
 * `owner_id + lowercase(to_email) + subject` was already marked `'sent'` in the last 24h.
 */
export async function hasDuplicateSentMessageInWindow(input: {
  ownerId: string;
  messageId: string;
  toEmail: string;
  subject: string;
  messages?: Pick<Message, "id" | "status" | "to_email" | "subject" | "sent_at">[];
  clientOverride?: unknown;
  now?: Date;
}): Promise<boolean> {
  const recipientLower = input.toEmail.trim().toLowerCase();
  const subjectTrim = input.subject.trim();
  if (!recipientLower || !subjectTrim) return false;

  const nowMs = (input.now ?? new Date()).getTime();
  const cutoff24hMs = nowMs - 24 * 60 * 60_000;
  const cutoff24hIso = new Date(cutoff24hMs).toISOString();

  if (Array.isArray(input.messages)) {
    const memMatch = input.messages.some(
      (m) =>
        m.id !== input.messageId &&
        m.status === "sent" &&
        (m.to_email ?? "").trim().toLowerCase() === recipientLower &&
        (m.subject ?? "").trim().toLowerCase() === subjectTrim.toLowerCase() &&
        (!m.sent_at || Date.parse(m.sent_at) >= cutoff24hMs),
    );
    if (memMatch) return true;
  }

  try {
    const db = (input.clientOverride ?? requireClient()) as NonNullable<typeof supabaseServer>;
    const { data, error } = await db
      .from("messages")
      .select("id")
      .eq("owner_id", input.ownerId)
      .eq("status", "sent")
      .ilike("to_email", recipientLower)
      .eq("subject", subjectTrim)
      .gte("sent_at", cutoff24hIso)
      .neq("id", input.messageId)
      .limit(1);
    if (!error && Array.isArray(data) && data.length > 0) return true;
  } catch {
    /* non-blocking: memory check above already ran */
  }
  return false;
}

async function dueOwnerIds(now: Date, limit: number, onlyOwnerId?: string): Promise<string[]> {
  const client = requireClient();
  let query = client
    .from("messages")
    .select("owner_id")
    .eq("status", "scheduled")
    .eq("kind", "initial")
    .lte("scheduled_for", now.toISOString());
  if (onlyOwnerId) query = query.eq("owner_id", onlyOwnerId);
  const { data } = await query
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

async function dueFollowUpOwnerIds(
  now: Date,
  limit: number,
  onlyOwnerId?: string,
  clientOverride?: unknown,
): Promise<string[]> {
  const client = (clientOverride ?? requireClient()) as NonNullable<typeof supabaseServer>;
  let query = client
    .from("scheduled_followups")
    .select("owner_id")
    .eq("status", "scheduled")
    .lte("scheduled_for", now.toISOString());
  if (onlyOwnerId) query = query.eq("owner_id", onlyOwnerId);
  const { data } = await query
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
 * Persist `status = 'sent'` on `public.scheduled_followups` immediately after Gmail confirms.
 * Falls back to minimal `{ status: 'sent', sent_at, gmail_id }` with 500ms retry so
 * Gmail-sent follow-ups can NEVER stay stuck in `'scheduled'` or `'sending'`.
 */
export async function persistFollowUpSentStatus(input: {
  client: unknown;
  ownerId: string;
  followUpId: string;
  sentId: string;
  threadId?: string | null;
  sendAttempts?: number;
  nowIso?: string;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<{ ok: boolean; usedFallback: boolean; error?: string }> {
  const db = input.client as NonNullable<typeof supabaseServer>;
  const nowIso = input.nowIso ?? new Date().toISOString();
  const wait = input.sleepFn ?? sleep;

  try {
    const { data: confirmed, error: confirmError } = await db
      .from("scheduled_followups")
      .update({
        status: "sent",
        gmail_id: input.sentId,
        ...(input.threadId ? { thread_id: input.threadId } : {}),
        sent_at: nowIso,
        send_attempts: input.sendAttempts ?? 1,
        processing_started_at: null,
        last_send_error: null,
        updated_at: nowIso,
      } as never)
      .eq("owner_id", input.ownerId)
      .eq("id", input.followUpId)
      .select("status, gmail_id")
      .single();

    if (!confirmError && confirmed && (confirmed as Row).status === "sent" && str((confirmed as Row).gmail_id)) {
      return { ok: true, usedFallback: false };
    }
    console.warn(
      `[scheduler] Primary follow-up sent update failed for ${input.followUpId}: ${confirmError?.message ?? "unconfirmed row"}`,
    );
  } catch (err) {
    console.warn(
      `[scheduler] Primary follow-up sent update threw for ${input.followUpId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }

  const minimalPatch = {
    status: "sent",
    sent_at: nowIso,
    gmail_id: input.sentId,
  };

  let lastFallbackError = "Minimal follow-up fallback update failed.";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await wait(500);
    try {
      const { error: fbErr } = await db
        .from("scheduled_followups")
        .update(minimalPatch as never)
        .eq("owner_id", input.ownerId)
        .eq("id", input.followUpId);
      if (!fbErr) {
        return { ok: true, usedFallback: true };
      }
      lastFallbackError = fbErr.message || lastFallbackError;
    } catch (err) {
      lastFallbackError = err instanceof Error ? err.message : String(err);
    }
  }

  return { ok: false, usedFallback: true, error: lastFallbackError };
}

/** Pre-send safety check exclusively for follow-up rows in `public.scheduled_followups`. */
export function scheduledFollowUpStopReason(
  context: OwnerContext,
  followUp: Pick<ScheduledFollowUp, "lead_id" | "campaign_id" | "thread_id" | "followup_step">,
): { reason: string; stopStatus: ScheduledFollowUpStatus } | null {
  const lead = context.leads.find((row) => row.id === followUp.lead_id);
  if (!lead) {
    return {
      reason: "Stopped automatically — prospect record is gone.",
      stopStatus: "cancelled",
    };
  }

  const replied =
    lead.status === "replied" ||
    context.replies.some(
      (reply) =>
        String(reply.classification ?? "").toLowerCase() !== "bounce" &&
        (reply.lead_id === lead.id || (followUp.thread_id && reply.thread_id === followUp.thread_id)),
    );
  if (replied) {
    return { reason: "Stopped automatically — prospect replied", stopStatus: "stopped_replied" };
  }

  const hasBouncedMsg = context.messages.some(
    (m) =>
      m.lead_id === lead.id &&
      (m.status === "bounced" ||
        (m.status === "failed" &&
          /bounce|address not found|undeliverable|550\s+5\.1\.1/i.test(`${m.last_send_error ?? ""} ${m.error ?? ""}`))),
  );
  if (lead.status === "bounced" || hasBouncedMsg) {
    return { reason: "Stopped automatically — address bounced", stopStatus: "stopped_bounced" };
  }

  if (lead.do_not_contact) {
    return { reason: "Stopped automatically — marked do not contact", stopStatus: "cancelled" };
  }
  if (lead.status === "unsubscribed" || lead.status === "suppressed") {
    return { reason: "Stopped automatically — prospect opted out", stopStatus: "cancelled" };
  }
  if (lead.status === "converted") {
    return { reason: "Stopped automatically — prospect converted", stopStatus: "cancelled" };
  }
  if (lead.status === "disqualified") {
    return { reason: "Stopped automatically — prospect disqualified", stopStatus: "cancelled" };
  }

  const email = (lead.email_norm || lead.email || "").toLowerCase();
  if (email && context.suppressions.has(email)) {
    return { reason: "Stopped automatically — address is on the suppression list", stopStatus: "cancelled" };
  }

  const campaign = followUp.campaign_id
    ? context.campaigns.find((row) => row.id === followUp.campaign_id)
    : null;
  if (campaign && campaign.status !== "approved" && campaign.status !== "running") {
    return { reason: `Stopped automatically — campaign is ${campaign.status}`, stopStatus: "cancelled" };
  }

  return null;
}

/**
 * Deterministic Gatekeeper inspection for follow-up copy (Lane 2).
 *
 * Follow-ups previously sent with no Gatekeeper inspection at all. They now
 * run the same deterministic Layer-1 inspection as initial emails, enforcing
 * the safety-critical checks: contact safety, verified-name greeting,
 * greeting hygiene, link format, placeholder/hygiene, and subject quality.
 * Initial-touch style checks (first-line appreciation, proof point, smooth
 * bridge, parroting) are not enforced: a same-thread follow-up is a short
 * nudge, not a cold opener, and the initial email already passed the full
 * Gatekeeper (including semantic review) before approval. Full semantic
 * inspection of follow-ups is documented as deferred in the slice report.
 */
export const FOLLOWUP_GATEKEEPER_ENFORCED_CHECKS = new Set([
  "contact_safety",
  "name_title_verified",
  "greeting_hygiene",
  "salutation_hygiene",
  "link_format",
  "hygiene_and_format",
  "subject_quality_and_case",
]);

/**
 * Repair a domain-as-name greeting ("Hello calvaryccm.com team,") in stored
 * follow-up copy. Only the greeting line changes. Callers persist the
 * repaired body (exact-row guarded) and Gatekeeper-recheck before sending;
 * unrepaired copy is never dispatched.
 */
export function repairedFollowUpBody(
  followUp: Pick<ScheduledFollowUp, "body">,
  lead: Lead,
): string {
  return repairDomainGreeting(followUp.body ?? "", {
    contactName: lead.contact_name,
    companyName: lead.business,
    role: lead.role,
    verified: Boolean(lead.contact_name_verified && lead.contact_name_evidence?.quote?.trim()),
    website: lead.website,
    email: lead.email,
  });
}

export function followUpGatekeeperRefusal(input: {
  followUp: Pick<ScheduledFollowUp, "id" | "lead_id" | "subject" | "body">;
  lead: Lead;
  senderName: string;
  senderCompany?: string | null;
}): string | null {
  if (!input.followUp.body?.trim()) {
    return "Held by the Gatekeeper: this follow-up has no body copy.";
  }
  const result = inspectEmailDeterministically({
    message: {
      id: input.followUp.id,
      lead_id: input.followUp.lead_id,
      subject: input.followUp.subject,
      body: input.followUp.body,
      kind: "followup",
      status: "scheduled",
    },
    lead: input.lead as never,
    senderName: input.senderName,
    senderCompany: input.senderCompany ?? "",
    allowCallAsk: true,
  });
  const failed = result.checks.filter(
    (check) => !check.passed && FOLLOWUP_GATEKEEPER_ENFORCED_CHECKS.has(check.id),
  );
  if (failed.length === 0) return null;
  const reason = failed.find((check) => check.reason)?.reason ?? "copy did not pass inspection";
  return `Held by the Gatekeeper before sending: ${reason}`;
}

/**
 * Send one follow-up from `public.scheduled_followups` VERBATIM via Gmail API.
 * Copy is sent as saved (no rewrite/repair), but only after the deterministic
 * follow-up Gatekeeper inspection in the lane passes.
 * Always attaches `threadId`, `In-Reply-To`, and `References` from the parent email thread.
 */
export async function sendFollowUpWithGmail(input: {
  ownerId: string;
  accessToken: string;
  followUp: ScheduledFollowUp;
  lead: Lead;
  settings: Settings;
  context: OwnerContext;
  clientOverride?: unknown;
  fetchFn?: typeof fetch;
}): Promise<SendOutcome> {
  const { followUp, lead, settings, context } = input;
  // Same sender-identity gate as the initial-email sender: unverified
  // configured senders park unsent instead of leaving as the wrong account.
  const sender = await verifiedSenderEmail({
    ownerId: input.ownerId,
    accessToken: input.accessToken,
    settings,
    fetchFn: input.fetchFn,
  });
  if ("outcome" in sender) return sender.outcome;
  const senderEmail = sender.senderEmail;
  const recipient = sanitizeRecipientEmail(followUp.to_email ?? lead.email);
  if (!recipient) {
    return {
      sent: false,
      retryable: false,
      error: `Prospect email is missing or invalid: "${String(followUp.to_email ?? lead.email ?? "").slice(0, 120)}".`,
    };
  }

  const parentMsg = context.messages.find(
    (m) =>
      (followUp.parent_message_id && m.id === followUp.parent_message_id) ||
      (m.lead_id === lead.id && isInitialOutreachMessage(m) && m.status === "sent"),
  );
  const resolvedThreadId = (followUp.thread_id || parentMsg?.thread_id || "").trim() || null;
  const resolvedInReplyTo = (followUp.in_reply_to_message_id || parentMsg?.rfc_message_id || "").trim() || null;

  const exactSubject =
    followUp.subject.trim() ||
    `Re: ${parentMsg?.subject?.replace(/^(?:\s*re:\s*)+/i, "") || "Quick question"}`;
  const exactBody = followUp.body;

  const origin = publicOrigin();
  const templateInput = {
    body: exactBody,
    footer: [settings.email_footer, settings.signature].filter(Boolean).join("\n\n"),
    includeOptOutFooter: settings.include_opt_out_footer === true,
    template: normalizeEmailTemplate(settings.email_template),
    appUrl: origin,
    senderName: settings.sender_name,
    senderRole: settings.sender_role,
    senderCompany: settings.sender_company,
  };
  const rfcMessageId = followUp.rfc_message_id?.trim() || createRfcMessageId(followUp.id, senderEmail);
  // Persist before dispatch for reconciliation. If the rfc_message_id column
  // migration is not applied yet this update simply fails and the
  // deterministic id (derivable from the row id) still rides in the header.
  {
    const preClient = (input.clientOverride ?? supabaseServer) as NonNullable<typeof supabaseServer> | null;
    if (preClient) {
      await updateRowConfirmed(preClient, "scheduled_followups", input.ownerId, followUp.id, {
        rfc_message_id: rfcMessageId,
      });
    }
  }
  const deliverability = checkSendingTierDeliverability({
    tier: resolveUserSendingTier(senderEmail),
    subject: exactSubject,
    body: exactBody,
    isColdTouch1: false,
  });

  const raw = buildRawEmail({
    to: recipient,
    from: senderEmail,
    fromName: settings.sender_name || settings.sender_company || senderEmail,
    subject: exactSubject,
    body: exactBody,
    rfcMessageId,
    inReplyTo: resolvedInReplyTo,
    references: resolvedInReplyTo,
    htmlBody: buildOutgoingEmailHtml(templateInput),
    plainBody: buildOutgoingEmailText(templateInput),
    openPixelUrl: null,
    plainTextOnly: deliverability.preferPlainText,
  });

  const doFetch = input.fetchFn ?? fetch;
  let res: Response;
  try {
    res = await doFetch(`${GMAIL_API}/messages/send`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        raw: encodeBase64Url(raw),
        ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(GMAIL_TIMEOUT_MS),
    });
  } catch (error) {
    const cls = classifyGmailThrownError(error);
    return {
      sent: false,
      retryable: cls.retryable,
      kind: cls.kind,
      error: cls.needsReconciliation
        ? SEND_UNKNOWN_REASON
        : error instanceof Error
          ? error.message
          : String(error),
    };
  }

  const text = await res.text().catch(() => "");
  if (!res.ok) {
    let detail = `Gmail send failed (${res.status}).`;
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } };
      detail = parsed.error?.message ?? detail;
    } catch {
      /* keep HTTP status detail */
    }
    const cls = classifyGmailHttpFailure(res.status, detail);
    return {
      sent: false,
      retryable: cls.retryable,
      kind: cls.kind,
      error: cls.parkForReconnect ? BLOCKED_AUTH_REASON : detail,
    };
  }

  let sentId = "";
  let threadId = resolvedThreadId ?? "";
  try {
    const parsed = JSON.parse(text) as { id?: string; threadId?: string };
    sentId = typeof parsed.id === "string" ? parsed.id.trim() : "";
    threadId = parsed.threadId ?? threadId;
  } catch {
    sentId = "";
  }

  if (!sentId) {
    return { sent: false, retryable: false, kind: "ambiguous", error: SEND_UNKNOWN_REASON };
  }

  const client = (input.clientOverride ?? requireClient()) as NonNullable<typeof supabaseServer>;
  const nowIso = new Date().toISOString();
  const persisted = await persistFollowUpSentStatus({
    client,
    ownerId: input.ownerId,
    followUpId: followUp.id,
    sentId,
    threadId: threadId || null,
    sendAttempts: num(followUp.send_attempts, 0) + 1,
    nowIso,
  });

  if (!persisted.ok) {
    await updateRowConfirmed(client, "scheduled_followups", input.ownerId, followUp.id, {
      status: "send_unknown",
      gmail_id: sentId,
      thread_id: threadId || null,
      processing_started_at: null,
      last_send_error: `Gmail sent this follow-up (id ${sentId}) but the database update failed: ${persisted.error ?? "unconfirmed"}. Do not resend; reconcile the row to sent.`,
      updated_at: nowIso,
    });
    return {
      sent: true,
      retryable: false,
      gmailId: sentId,
      threadId: threadId || undefined,
      error: `Gmail sent the follow-up but saving that fact failed (${persisted.error ?? "database unconfirmed"}); the row is parked as send_unknown with its Gmail id so it cannot be resent.`,
    };
  }

  await client
    .from("leads")
    .update({
      status: "followup_pending",
      last_contacted_at: nowIso,
      updated_at: nowIso,
    } as never)
    .eq("owner_id", input.ownerId)
    .eq("id", lead.id);

  try {
    await client.from("send_logs").insert({
      id: randomId("snd"),
      owner_id: input.ownerId,
      lead_id: lead.id,
      message_id: followUp.parent_message_id ?? followUp.id,
      status: "sent",
      at: nowIso,
    } as never);
  } catch {
    /* non-blocking */
  }

  return { sent: true, retryable: false, gmailId: sentId, threadId: threadId || undefined };
}

/**
 * LANE 1 WORKER — Initial Emails ONLY (`public.messages`).
 * Never processes or sends follow-ups. Automatically queues Follow-Up #1
 * into `public.scheduled_followups` after each confirmed initial send.
 */
export async function processDueInitialEmails(
  options: {
    limit?: number;
    now?: Date;
    ownerId?: string;
    sessionAccessToken?: string | null;
    syncPerOwner?: (ownerId: string, summary: WorkerSummary) => Promise<void>;
    deps?: {
      hasDue?: (now: Date, ownerId?: string) => Promise<boolean>;
      releaseLocks?: (now: Date) => Promise<number>;
      dueOwners?: (now: Date, limit: number, ownerId?: string) => Promise<string[]>;
      loadContext?: (ownerId: string) => Promise<OwnerContext>;
      claimMessages?: (ownerId: string, limit: number, now: Date) => Promise<Message[]>;
      clientOverride?: unknown;
      sendGmail?: typeof sendWithGmail;
      triggerFollowUp?: typeof triggerAutoFollowUpAfterSend;
    };
  } = {},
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
    initialProcessed: 0,
    errors: [],
    blockedReason: null,
  };

  const checkDue = options.deps?.hasDue ?? ((d: Date, oid?: string) => hasDueScheduledInitialMessages(d, oid));
  if (!(await checkDue(now, options.ownerId))) {
    summary.skippedReason = "no_due_initial_emails";
    return summary;
  }

  const releaseLocks = options.deps?.releaseLocks ?? ((d: Date) => releaseStaleLocks(d, options.ownerId));
  const listDueOwners = options.deps?.dueOwners ?? dueOwnerIds;
  const loadCtx = options.deps?.loadContext ?? loadOwnerContext;
  const claimFn = options.deps?.claimMessages ?? claimDueMessages;
  const sendFn = options.deps?.sendGmail ?? sendWithGmail;
  const triggerFuFn = options.deps?.triggerFollowUp ?? triggerAutoFollowUpAfterSend;

  summary.released = await releaseLocks(now);
  summary.released += await unparkBlockedAuth("messages", now, undefined, options.ownerId);

  let remaining = limit;
  let dueOwners: string[];
  try {
    dueOwners = await listDueOwners(now, limit, options.ownerId);
  } catch (error) {
    summary.errors.push(error instanceof Error ? error.message : String(error));
    return summary;
  }
  for (const ownerId of dueOwners) {
    if (remaining <= 0) break;

    if (options.syncPerOwner) {
      await options.syncPerOwner(ownerId, summary);
    }

    let context: OwnerContext;
    try {
      context = await loadCtx(ownerId);
    } catch (error) {
      summary.errors.push(`${ownerId}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }

    let claimed: Message[];
    try {
      claimed = await claimFn(ownerId, remaining, now);
    } catch (error) {
      summary.errors.push(`${ownerId}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (claimed.length === 0) continue;
    summary.claimed += claimed.length;
    remaining -= claimed.length;

    // Last line of defense: never send before the promised instant,
    // whatever path claimed the row. Not-yet-due rows go straight back
    // to the queue with their prime-window instant intact.
    const earlyClaimed = claimed.filter((m) => !isScheduledDue(m.scheduled_for, now.getTime()));
    if (earlyClaimed.length > 0) {
      claimed = claimed.filter((m) => isScheduledDue(m.scheduled_for, now.getTime()));
      const restoreClient = (options.deps?.clientOverride ?? requireClient()) as NonNullable<
        typeof supabaseServer
      >;
      for (const message of earlyClaimed) {
        console.warn(
          `[scheduler] refused early send for ${message.id}: scheduled_for=${message.scheduled_for} now=${now.toISOString()}`,
        );
        if (await updateRowConfirmed(restoreClient, "messages", ownerId, message.id, {
            status: "scheduled",
            processing_started_at: null,
            updated_at: new Date().toISOString(),
          })) {
          summary.skipped += 1;
        } else {
          summary.failed += 1;
          summary.errors.push(`${message.id}: early-send guard could not restore the row to the queue.`);
        }
      }
      if (claimed.length === 0) continue;
    }

    await hydrateLeadResearchByIds(
      ownerId,
      claimed.map((m) => m.lead_id),
      context.leads,
    ).catch(() => undefined);

    const capBookedSlots = new Set(
      context.messages
        .filter((m) => (m.status === "scheduled" || m.status === "sending") && m.scheduled_for)
        .map((m) => new Date(m.scheduled_for as string).toISOString()),
    );
    let accessToken: string | null = null;
    let authLoadError = "";
    try {
      accessToken = await loadGoogleAccessToken(ownerId);
      if (!accessToken && options.sessionAccessToken) accessToken = options.sessionAccessToken;
    } catch (error) {
      authLoadError = error instanceof Error ? error.message : String(error);
      if (options.sessionAccessToken) accessToken = options.sessionAccessToken;
      summary.blockedReason = authLoadError || "Google is not connected for scheduled sends. Reconnect Gmail in Settings -> Integrations.";
      summary.errors.push(`${ownerId}: ${summary.blockedReason}`);
    }

    const deliverabilityByMessage = new Map<string, VerifyRecoverResult | null>();
    await Promise.all(
      claimed.map(async (message) => {
        const lead = context.leads.find((row) => row.id === message.lead_id) ?? null;
        deliverabilityByMessage.set(
          message.id,
          await verifyOrRecoverRealEmail({
            ownerId,
            lead: lead as unknown as VerifyLeadLike,
            currentEmail: message.to_email ?? lead?.email ?? null,
            excludedEmails: getLeadBouncedEmails(lead),
            timeoutMs: 8_000,
          }).catch(() => null),
        );
      }),
    );

    for (let index = 0; index < claimed.length; index += 1) {
      const message = claimed[index];
      const client = requireClient();
      try {
        if (!isInitialOutreachMessage(message)) {
          if (await updateRowConfirmed(client, "messages", ownerId, message.id, {
              status: "cancelled",
              scheduled_for: null,
              processing_started_at: null,
              error: MIGRATED_FOLLOWUP_MARKER,
              last_send_error: MIGRATED_FOLLOWUP_MARKER,
              updated_at: new Date().toISOString(),
            })) {
            summary.skipped += 1;
          } else {
            summary.failed += 1;
            summary.errors.push(`${message.id}: database update was not confirmed, so it was not counted as skipped.`);
          }
          continue;
        }

        if (message.gmail_id && String(message.gmail_id).trim()) {
          const repairedSentAt = message.sent_at ?? new Date().toISOString();
          if (await updateRowConfirmed(client, "messages", ownerId, message.id, {
              status: "sent",
              sent_at: repairedSentAt,
              processing_started_at: null,
              last_send_error: null,
              error: null,
              updated_at: new Date().toISOString(),
            })) {
            summary.skipped += 1;
          } else {
            summary.failed += 1;
            summary.errors.push(`${message.id}: database update was not confirmed, so it was not counted as skipped.`);
          }
          continue;
        }

        const stop = scheduledStopReason(context, message);
        if (stop) {
          if (await updateRowConfirmed(client, "messages", ownerId, message.id, {
              status: "cancelled",
              error: stop,
              last_send_error: stop,
              processing_started_at: null,
              updated_at: new Date().toISOString(),
            })) {
            summary.cancelled += 1;
          } else {
            summary.failed += 1;
            summary.errors.push(`${message.id}: database update was not confirmed, so it was not counted as cancelled.`);
          }
          continue;
        }

        const lead = context.leads.find((row) => row.id === message.lead_id) ?? null;
        const deliverability = deliverabilityByMessage.get(message.id) ?? null;
        if (deliverability?.recovered && deliverability.email && lead) {
          lead.email = deliverability.email;
          lead.email_norm = deliverability.email;
          lead.email_verified = true;
        }

        if (!lead?.email) {
          const diagnosis = classifySendFailure("Prospect has no email address.", {
            email: message.to_email ?? null,
            bouncedEmails: getLeadBouncedEmails(lead),
          });
          if (!(await markServerMessageFailed({ ownerId, message, diagnosis }))) {
            summary.errors.push(`${message.id}: could not persist the failed state.`);
          }
          summary.failed += 1;
          continue;
        }

        const targetRecipient = deliverability?.email ?? message.to_email ?? lead.email;
        const recipientKey = duplicateScheduleKey(message, targetRecipient);
        const duplicate = context.messages.some((other) =>
          other.id !== message.id &&
          (other.status === "sent" || (other.status === "scheduled" && other.scheduled_for && other.scheduled_for <= message.scheduled_for!)) &&
          other.to_email &&
          duplicateScheduleKey(other, other.to_email) === recipientKey,
        );
        if (duplicate) {
          const reason = "Duplicate scheduled email cancelled: an earlier recipient/campaign step already exists.";
          if (await updateRowConfirmed(client, "messages", ownerId, message.id, { status: "cancelled", scheduled_for: null, error: reason, last_send_error: reason, processing_started_at: null, updated_at: new Date().toISOString() })) {
            summary.cancelled += 1;
          } else {
            summary.failed += 1;
            summary.errors.push(`${message.id}: database update was not confirmed, so it was not counted as cancelled.`);
          }
          continue;
        }

        if (deliverability && !deliverability.ok) {
          const reason =
            deliverability.reason === RECOVERY_NOT_FOUND_REASON
              ? "No verified email found on website or online"
              : deliverability.reason ?? RECOVERY_NOT_FOUND_REASON;
          const diagnosis = classifySendFailure(reason, {
            email: targetRecipient,
            bouncedEmails: getLeadBouncedEmails(lead),
          });
          if (!(await markServerMessageFailed({ ownerId, message, diagnosis }))) {
            summary.errors.push(`${message.id}: could not persist the failed state.`);
          }
          summary.failed += 1;
          continue;
        }

        if (message.gatekeeper_status !== "passed") {
          const nowIso = new Date().toISOString();
          const reason = "Not Gatekeeper-passed: returned to Awaiting approval. Run the Gatekeeper and approve it before scheduling.";
          if (await updateRowConfirmed(client, "messages", ownerId, message.id, { status: "pending_approval", approved_at: null, scheduled_for: null, schedule_timezone: null, schedule_reason: null, processing_started_at: null, last_send_error: reason, error: reason, updated_at: nowIso })) {
            summary.skipped += 1;
          } else {
            summary.failed += 1;
            summary.errors.push(`${message.id}: database update was not confirmed, so it was not counted as skipped.`);
          }
          continue;
        }

        const repairContext: ScheduledRepairContext = {
          message: {
            id: message.id,
            lead_id: message.lead_id,
            subject: message.subject,
            body: message.body,
            kind: message.kind,
            status: message.status,
          },
          lead: lead as unknown as ScheduledRepairContext["lead"],
          senderName: context.settings.sender_name,
          senderCompany: context.settings.sender_company,
          senderRole: context.settings.sender_role,
        };
        // Due approved/scheduled mail sends the exact approved copy only;
        // no repair or self-heal rewrite at send time.
        const repaired = checkExactScheduledCopy({
          ...repairContext,
          verifiedHash: message.gatekeeper_verified_hash || message.gatekeeper_report?.verifiedContentHash || null,
        });

        if (!repaired.passed) {
          const nowIso = new Date().toISOString();
          const report = repaired.report ?? heldReportFor(repaired, repaired);
          if (await updateRowConfirmed(client, "messages", ownerId, message.id, {
              status: "pending_approval",
              approved_at: null,
              scheduled_for: null,
              schedule_timezone: null,
              schedule_reason: null,
              gatekeeper_status: "held",
              gatekeeper_score: report.score ?? 0,
              gatekeeper_report: report,
              gatekeeper_checked_at: nowIso,
              last_send_error: repaired.reasons[0] ?? "Held by the outreach protocol before sending.",
              processing_started_at: null,
              updated_at: nowIso,
            })) {
            summary.skipped += 1;
          } else {
            summary.failed += 1;
            summary.errors.push(`${message.id}: database update was not confirmed, so it was not counted as skipped.`);
          }
          continue;
        }

        const sentRecently = await hasDuplicateSentMessageInWindow({
          ownerId,
          messageId: message.id,
          toEmail: targetRecipient,
          subject: repaired.subject,
          messages: context.messages,
          clientOverride: client,
          now,
        });
        if (sentRecently) {
          const dupReason = "Duplicate prevented: an identical email was already sent to this address in the last 24 hours.";
          if (await updateRowConfirmed(client, "messages", ownerId, message.id, {
              status: "cancelled",
              scheduled_for: null,
              error: dupReason,
              last_send_error: dupReason,
              processing_started_at: null,
              updated_at: new Date().toISOString(),
            })) {
            summary.cancelled += 1;
          } else {
            summary.failed += 1;
            summary.errors.push(`${message.id}: database update was not confirmed, so it was not counted as cancelled.`);
          }
          continue;
        }

        if (!accessToken) {
          // Park for reconnect instead of failing or hot-looping the row.
          const reason = BLOCKED_AUTH_REASON;
          const parked = await updateRowConfirmed(client, "messages", ownerId, message.id, {
            status: "blocked_auth",
            processing_started_at: null,
            last_send_error: authLoadError ? `${reason} (${authLoadError})` : reason,
            error: reason,
            updated_at: new Date().toISOString(),
          });
          summary.blockedReason = reason;
          summary.errors.push(`${lead.email}: ${reason}${parked ? "" : " (parking update was not confirmed)"}`);
          if (parked) summary.skipped += 1;
          else summary.failed += 1;
          continue;
        }

        const effectiveDailyLimit = settingsDailyCap(context.settings.daily_limit);
        if (context.sentToday >= effectiveDailyLimit) {
          const campaign = message.campaign_id
            ? context.campaigns.find((row) => row.id === message.campaign_id) ?? null
            : null;
          const snap = snapFollowupToPrimeWindow({
            lead,
            campaign,
            earliestDueMs: capDeferralEarliestMs(now.getTime()),
            now,
          });
          summary.dailyCapReached = true;
          summary.dailyCap = effectiveDailyLimit;
          summary.sentToday = context.sentToday;
          summary.deferred = (summary.deferred ?? 0) + 1;
          summary.nextEligibleAt = summary.nextEligibleAt && summary.nextEligibleAt < snap.scheduledFor ? summary.nextEligibleAt : snap.scheduledFor;
          summary.blockedReason = dailyCapBlockedReason({ sentToday: context.sentToday, dailyCap: effectiveDailyLimit, deferred: summary.deferred, nextEligibleAt: summary.nextEligibleAt });
          if (await updateRowConfirmed(client, "messages", ownerId, message.id, {
              status: "scheduled",
              scheduled_for: fixedDeferredSlot(snap.scheduledFor, capBookedSlots),
              schedule_timezone: snap.timeZone,
              schedule_reason: "Daily send cap reached — deferred to the next eligible prime window at a fixed time.",
              processing_started_at: null,
              updated_at: new Date().toISOString(),
            })) {
            summary.rescheduled += 1;
          } else {
            summary.failed += 1;
            summary.errors.push(`${message.id}: database update was not confirmed, so it was not counted as rescheduled.`);
          }
          continue;
        }

        const campaign = message.campaign_id
          ? context.campaigns.find((row) => row.id === message.campaign_id) ?? null
          : null;
        // Per-campaign daily cap (Settings campaign_limit / campaign
        // send_limit): server-enforced here, not just in the browser, so
        // cron sends cannot let one campaign consume the whole day.
        const campaignCap = campaignCapDecision({
          campaignId: message.campaign_id,
          campaignName: campaign?.name,
          campaignSendLimit: campaign?.config?.send_limit,
          settingsCampaignLimit: context.settings.campaign_limit,
          sentTodayByCampaign: ensureSentTodayByCampaign(context, now.getTime()),
        });
        if (campaignCap.capped) {
          const snap = snapFollowupToPrimeWindow({
            lead,
            campaign,
            earliestDueMs: capDeferralEarliestMs(now.getTime()),
            now,
          });
          summary.campaignCapReached = true;
          summary.deferred = (summary.deferred ?? 0) + 1;
          summary.nextEligibleAt = summary.nextEligibleAt && summary.nextEligibleAt < snap.scheduledFor ? summary.nextEligibleAt : snap.scheduledFor;
          summary.blockedReason = campaignCap.reason;
          if (await updateRowConfirmed(client, "messages", ownerId, message.id, {
              status: "scheduled",
              scheduled_for: fixedDeferredSlot(snap.scheduledFor, capBookedSlots),
              schedule_timezone: snap.timeZone,
              schedule_reason: campaignCap.reason,
              processing_started_at: null,
              updated_at: new Date().toISOString(),
            })) {
            summary.rescheduled += 1;
          } else {
            summary.failed += 1;
            summary.errors.push(`${message.id}: database update was not confirmed, so it was not counted as rescheduled.`);
          }
          continue;
        }
        let outcome: SendOutcome;
        try {
          outcome = await sendFn({
            ownerId,
            accessToken,
            message,
            lead,
            campaign,
            settings: context.settings,
            context,
            approvedBody: repaired.body,
            approvedSubject: repaired.subject,
            recipientEmail: deliverability?.email ?? undefined,
          });
        } catch (error) {
          const cls = classifyGmailThrownError(error);
          outcome = {
            sent: false,
            retryable: cls.retryable,
            kind: cls.kind,
            error: cls.needsReconciliation
              ? SEND_UNKNOWN_REASON
              : error instanceof Error
                ? error.message
                : String(error),
          };
        }

        if (outcome.sent) {
          if (outcome.error) summary.errors.push(`${lead.email}: ${outcome.error}`);
          summary.sent += 1;
          summary.initialProcessed = (summary.initialProcessed ?? 0) + 1;
          context.sentToday += 1;
          recordCampaignSend(context, message.campaign_id, now.getTime());
          context.messages.push({
            ...message,
            status: "sent",
            gmail_id: outcome.gmailId ?? message.gmail_id ?? null,
            thread_id: outcome.threadId ?? message.thread_id ?? null,
            to_email: targetRecipient,
            subject: repaired.subject,
            sent_at: now.toISOString(),
          });
          if (outcome.threadId || message.thread_id) {
            try {
              await triggerFuFn({ ownerId, sentMessageId: message.id });
            } catch {
              /* best-effort: backfill also queues missing Follow-Up #1 */
            }
          }
        } else {
          const nextAttempt = num(message.send_attempts, 0) + 1;
          const errorText = (outcome.error ?? "").trim() || "Send failed with no error detail returned.";
          summary.errors.push(`${lead.email}: ${errorText}`);
          if (outcome.kind === "auth") {
            const parked = await updateRowConfirmed(client, "messages", ownerId, message.id, {
              status: "blocked_auth",
              processing_started_at: null,
              last_send_error: errorText,
              error: errorText,
              updated_at: new Date().toISOString(),
            });
            summary.blockedReason = errorText;
            if (parked) summary.skipped += 1;
            else summary.failed += 1;
          } else if (outcome.kind === "ambiguous" || outcome.gmailId) {
            // Never blind-retry: Gmail may already have accepted this email.
            const parked = await updateRowConfirmed(client, "messages", ownerId, message.id, {
              status: "send_unknown",
              ...(outcome.gmailId ? { gmail_id: outcome.gmailId } : {}),
              processing_started_at: null,
              last_send_error: errorText,
              error: errorText,
              updated_at: new Date().toISOString(),
            });
            if (parked) summary.skipped += 1;
            else summary.failed += 1;
          } else if (outcome.retryable && nextAttempt < MAX_ATTEMPTS) {
            if (await updateRowConfirmed(client, "messages", ownerId, message.id, {
                status: "scheduled",
                scheduled_for: new Date(now.getTime() + RETRY_DELAY_MS).toISOString(),
                schedule_reason: `Retrying after a temporary Gmail error (try ${nextAttempt + 1} of ${MAX_ATTEMPTS}).`,
                send_attempts: nextAttempt,
                last_send_error: errorText,
                processing_started_at: null,
                updated_at: new Date().toISOString(),
              })) {
              summary.rescheduled += 1;
            } else {
              summary.failed += 1;
              summary.errors.push(`${message.id}: database update was not confirmed, so it was not counted as rescheduled.`);
            }
          } else {
            const diagnosis = classifySendFailure(errorText, {
              email: targetRecipient,
              bouncedEmails: getLeadBouncedEmails(lead),
            });
            if (!(await markServerMessageFailed({
              ownerId,
              message,
              diagnosis,
              attempts: nextAttempt,
            }))) {
              summary.errors.push(`${message.id}: could not persist the failed state.`);
            }
            summary.failed += 1;
          }
        }
      } catch (rowError) {
        const rowErrMsg =
          rowError instanceof Error ? rowError.message : String(rowError || "Unexpected send error");
        summary.errors.push(`${message.id}: ${rowErrMsg}`);
        summary.failed += 1;
        try {
          const diagnosis = classifySendFailure(rowErrMsg, {
            email: message.to_email ?? null,
          });
          await markServerMessageFailed({
            ownerId,
            message,
            diagnosis,
            attempts: num(message.send_attempts, 0) + 1,
          });
        } catch {
          /* non-blocking */
        }
      }

      if (index < claimed.length - 1) await sleep(SEND_PAUSE_MS);
    }
  }

  return summary;
}

/**
 * LANE 2 WORKER — Dedicated Follow-Up Queue (`public.scheduled_followups`).
 * Claims strictly via `claim_scheduled_followups()`, checks the auto-follow-up
 * toggle and deterministic follow-up Gatekeeper, sends inside the parent thread,
 * guarantees post-send DB commit with minimal retry, and auto-chains up to step 5.
 */
export async function processDueFollowUps(
  options: {
    limit?: number;
    now?: Date;
    ownerId?: string;
    sessionAccessToken?: string | null;
    syncPerOwner?: (ownerId: string, summary: WorkerSummary) => Promise<void>;
    deps?: {
      hasDue?: (now: Date, ownerId?: string) => Promise<boolean>;
      releaseLocks?: (now: Date) => Promise<number>;
      dueOwners?: (now: Date, limit: number, ownerId?: string) => Promise<string[]>;
      loadContext?: (ownerId: string) => Promise<OwnerContext>;
      claimFollowUps?: (ownerId: string, limit: number, now: Date) => Promise<ScheduledFollowUp[]>;
      sendFollowUp?: typeof sendFollowUpWithGmail;
      triggerNextFollowUp?: typeof triggerAutoFollowUpAfterSend;
      loadToken?: (ownerId: string) => Promise<string | null>;
      clientOverride?: unknown;
    };
  } = {},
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
    followupsProcessed: 0,
    errors: [],
    blockedReason: null,
  };

  const client = (options.deps?.clientOverride ?? supabaseServer) as NonNullable<typeof supabaseServer> | null;
  const checkDue = options.deps?.hasDue ?? ((d: Date, oid?: string) => hasDueScheduledFollowUps(d, oid, client));
  if (!(await checkDue(now, options.ownerId))) {
    summary.skippedReason = "no_due_followups";
    return summary;
  }

  const releaseLocks = options.deps?.releaseLocks ?? ((d: Date) => releaseStaleFollowUpLocks(d, client, options.ownerId));
  const listDueOwners =
    options.deps?.dueOwners ?? ((d: Date, l: number, oid?: string) => dueFollowUpOwnerIds(d, l, oid, client));
  const loadCtx = options.deps?.loadContext ?? loadOwnerContext;
  const claimFn =
    options.deps?.claimFollowUps ?? ((oid: string, l: number, d: Date) => claimDueFollowUps(oid, l, d, client));
  const sendFn = options.deps?.sendFollowUp ?? sendFollowUpWithGmail;
  const triggerFuFn = options.deps?.triggerNextFollowUp ?? triggerAutoFollowUpAfterSend;
  const loadTokenFn = options.deps?.loadToken ?? loadGoogleAccessToken;

  summary.released = await releaseLocks(now);
  summary.released += await unparkBlockedAuth("scheduled_followups", now, client, options.ownerId);

  let remaining = limit;
  let dueOwners: string[];
  try {
    dueOwners = await listDueOwners(now, limit, options.ownerId);
  } catch (error) {
    summary.errors.push(error instanceof Error ? error.message : String(error));
    return summary;
  }
  for (const ownerId of dueOwners) {
    if (remaining <= 0) break;

    if (options.syncPerOwner) {
      await options.syncPerOwner(ownerId, summary);
    }

    let context: OwnerContext;
    try {
      context = await loadCtx(ownerId);
    } catch (error) {
      summary.errors.push(`${ownerId}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }

    const autoSettings = context.autoFollowUpSettings;
    if (!autoSettings?.autoFollowUpEnabled) {
      if (!autoSettings || autoSettings.settingsUnavailable) {
        summary.skippedReason = "auto_followup_settings_unavailable";
        summary.errors.push(
          `${ownerId}: auto-follow-up settings could not be read, so follow-ups were not sent (fail-closed).`,
        );
      } else {
        summary.skippedReason = "auto_followups_disabled";
      }
      continue;
    }

    let claimed: ScheduledFollowUp[];
    try {
      claimed = await claimFn(ownerId, remaining, now);
    } catch (error) {
      summary.errors.push(`${ownerId}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (claimed.length === 0) continue;
    summary.claimed += claimed.length;
    remaining -= claimed.length;

    let accessToken: string | null = null;
    let authLoadError = "";
    try {
      accessToken = await loadTokenFn(ownerId);
      if (!accessToken && options.sessionAccessToken) accessToken = options.sessionAccessToken;
    } catch (error) {
      authLoadError = error instanceof Error ? error.message : String(error);
      if (options.sessionAccessToken) accessToken = options.sessionAccessToken;
      summary.blockedReason = authLoadError || "Google is not connected for scheduled follow-ups. Reconnect Gmail in Settings -> Integrations.";
      summary.errors.push(`${ownerId}: ${summary.blockedReason}`);
    }

    const db = client ?? requireClient();
    const capBookedSlots = new Set(
      context.messages
        .filter((m) => (m.status === "scheduled" || m.status === "sending") && m.scheduled_for)
        .map((m) => new Date(m.scheduled_for as string).toISOString()),
    );

    for (let index = 0; index < claimed.length; index += 1) {
      const followUp = claimed[index];
      try {
        if (!isScheduledDue(followUp.scheduled_for, now.getTime())) {
          console.warn(
            `[scheduler] refused early follow-up send for ${followUp.id}: scheduled_for=${followUp.scheduled_for} now=${now.toISOString()}`,
          );
          if (await updateRowConfirmed(db, "scheduled_followups", ownerId, followUp.id, {
              status: "scheduled",
              processing_started_at: null,
              updated_at: new Date().toISOString(),
            })) {
            summary.skipped += 1;
          } else {
            summary.failed += 1;
            summary.errors.push(`${followUp.id}: early-send guard could not restore the row to the queue.`);
          }
          continue;
        }

        if (followUp.gmail_id && String(followUp.gmail_id).trim()) {
          const repaired = await persistFollowUpSentStatus({
            client: db,
            ownerId,
            followUpId: followUp.id,
            sentId: followUp.gmail_id,
            threadId: followUp.thread_id,
            sendAttempts: Math.max(1, num(followUp.send_attempts, 1)),
            nowIso: followUp.sent_at ?? now.toISOString(),
          });
          if (repaired.ok) summary.skipped += 1;
          else {
            summary.failed += 1;
            summary.errors.push(`${followUp.id}: could not persist sent state (${repaired.error ?? "unconfirmed"}).`);
          }
          continue;
        }

        const stop = scheduledFollowUpStopReason(context, followUp);
        if (stop) {
          if (await updateRowConfirmed(db, "scheduled_followups", ownerId, followUp.id, {
              status: stop.stopStatus,
              scheduled_for: null,
              processing_started_at: null,
              last_send_error: stop.reason,
              updated_at: new Date().toISOString(),
            })) {
            summary.cancelled += 1;
          } else {
            summary.failed += 1;
            summary.errors.push(`${followUp.id}: database update was not confirmed, so it was not counted as cancelled.`);
          }
          continue;
        }

        const maxFollowUps = autoSettings.maxFollowUps;
        if (followUp.followup_step > maxFollowUps) {
          if (await updateRowConfirmed(db, "scheduled_followups", ownerId, followUp.id, {
              status: "cancelled",
              scheduled_for: null,
              processing_started_at: null,
              last_send_error: `Sequence complete (max ${maxFollowUps} follow-ups)`,
              updated_at: new Date().toISOString(),
            })) {
            summary.cancelled += 1;
          } else {
            summary.failed += 1;
            summary.errors.push(`${followUp.id}: database update was not confirmed, so it was not counted as cancelled.`);
          }
          continue;
        }

        const lead = context.leads.find((row) => row.id === followUp.lead_id) ?? null;
        if (!lead) {
          const errorText = "Prospect record not found.";
          const nextAttempt = num(followUp.send_attempts, 0) + 1;
          if (!(await updateRowConfirmed(db, "scheduled_followups", ownerId, followUp.id, {
              status: "failed",
              scheduled_for: null,
              processing_started_at: null,
              last_send_error: errorText,
              send_attempts: nextAttempt,
              updated_at: new Date().toISOString(),
            }))) {
            summary.errors.push(`${followUp.id}: database update was not confirmed.`);
          }
          summary.failed += 1;
          continue;
        }

        const repairedBody = repairedFollowUpBody(followUp, lead);
        if (repairedBody !== followUp.body) {
          if (!(await updateRowConfirmed(db, "scheduled_followups", ownerId, followUp.id, {
              body: repairedBody,
              updated_at: new Date().toISOString(),
            }))) {
            summary.failed += 1;
            summary.errors.push(`${followUp.id}: greeting repair could not be saved, so the follow-up was not sent.`);
            continue;
          }
          followUp.body = repairedBody;
        }
        const gateRefusal = followUpGatekeeperRefusal({
          followUp,
          lead,
          senderName: context.settings.sender_name,
          senderCompany: context.settings.sender_company,
        });
        if (gateRefusal) {
          const parked = await updateRowConfirmed(db, "scheduled_followups", ownerId, followUp.id, {
            status: "held",
            scheduled_for: null,
            processing_started_at: null,
            last_send_error: gateRefusal,
            updated_at: new Date().toISOString(),
          });
          summary.errors.push(`${lead.email ?? followUp.id}: ${gateRefusal}`);
          if (parked) summary.skipped += 1;
          else summary.failed += 1;
          continue;
        }

        if (!accessToken) {
          const reason = BLOCKED_AUTH_REASON;
          const parked = await updateRowConfirmed(db, "scheduled_followups", ownerId, followUp.id, {
            status: "blocked_auth",
            processing_started_at: null,
            last_send_error: authLoadError ? `${reason} (${authLoadError})` : reason,
            updated_at: new Date().toISOString(),
          });
          summary.blockedReason = reason;
          summary.errors.push(`${lead.email ?? followUp.id}: ${reason}${parked ? "" : " (parking update was not confirmed)"}`);
          if (parked) summary.skipped += 1;
          else summary.failed += 1;
          continue;
        }

        const effectiveDailyLimit = settingsDailyCap(context.settings.daily_limit);
        if (context.sentToday >= effectiveDailyLimit) {
          const campaign = followUp.campaign_id
            ? context.campaigns.find((row) => row.id === followUp.campaign_id) ?? null
            : null;
          const snap = snapFollowupToPrimeWindow({
            lead,
            campaign,
            earliestDueMs: capDeferralEarliestMs(now.getTime()),
            now,
          });
          summary.dailyCapReached = true;
          summary.dailyCap = effectiveDailyLimit;
          summary.sentToday = context.sentToday;
          summary.deferred = (summary.deferred ?? 0) + 1;
          summary.nextEligibleAt = summary.nextEligibleAt && summary.nextEligibleAt < snap.scheduledFor ? summary.nextEligibleAt : snap.scheduledFor;
          summary.blockedReason = dailyCapBlockedReason({ sentToday: context.sentToday, dailyCap: effectiveDailyLimit, deferred: summary.deferred, nextEligibleAt: summary.nextEligibleAt });
          if (await updateRowConfirmed(db, "scheduled_followups", ownerId, followUp.id, {
              status: "scheduled",
              scheduled_for: fixedDeferredSlot(snap.scheduledFor, capBookedSlots),
              schedule_timezone: snap.timeZone,
              schedule_reason: "Daily send cap reached — deferred to the next eligible prime window at a fixed time.",
              processing_started_at: null,
              updated_at: new Date().toISOString(),
            })) {
            summary.rescheduled += 1;
          } else {
            summary.failed += 1;
            summary.errors.push(`${followUp.id}: database update was not confirmed, so it was not counted as rescheduled.`);
          }
          continue;
        }

        const followUpCampaign = followUp.campaign_id
          ? context.campaigns.find((row) => row.id === followUp.campaign_id) ?? null
          : null;
        const followUpCampaignCap = campaignCapDecision({
          campaignId: followUp.campaign_id,
          campaignName: followUpCampaign?.name,
          campaignSendLimit: followUpCampaign?.config?.send_limit,
          settingsCampaignLimit: context.settings.campaign_limit,
          sentTodayByCampaign: ensureSentTodayByCampaign(context, now.getTime()),
        });
        if (followUpCampaignCap.capped) {
          const snap = snapFollowupToPrimeWindow({
            lead,
            campaign: followUpCampaign,
            earliestDueMs: capDeferralEarliestMs(now.getTime()),
            now,
          });
          summary.campaignCapReached = true;
          summary.deferred = (summary.deferred ?? 0) + 1;
          summary.nextEligibleAt = summary.nextEligibleAt && summary.nextEligibleAt < snap.scheduledFor ? summary.nextEligibleAt : snap.scheduledFor;
          summary.blockedReason = followUpCampaignCap.reason;
          if (await updateRowConfirmed(db, "scheduled_followups", ownerId, followUp.id, {
              status: "scheduled",
              scheduled_for: fixedDeferredSlot(snap.scheduledFor, capBookedSlots),
              schedule_timezone: snap.timeZone,
              schedule_reason: followUpCampaignCap.reason,
              processing_started_at: null,
              updated_at: new Date().toISOString(),
            })) {
            summary.rescheduled += 1;
          } else {
            summary.failed += 1;
            summary.errors.push(`${followUp.id}: database update was not confirmed, so it was not counted as rescheduled.`);
          }
          continue;
        }
        let outcome: SendOutcome;
        try {
          outcome = await sendFn({
            ownerId,
            accessToken,
            followUp,
            lead,
            settings: context.settings,
            context,
            clientOverride: db,
          });
        } catch (err) {
          const cls = classifyGmailThrownError(err);
          outcome = {
            sent: false,
            retryable: cls.retryable,
            kind: cls.kind,
            error: cls.needsReconciliation
              ? SEND_UNKNOWN_REASON
              : err instanceof Error
                ? err.message
                : String(err),
          };
        }

        if (outcome.sent) {
          if (outcome.error) summary.errors.push(`${followUp.id}: ${outcome.error}`);
          summary.sent += 1;
          summary.followupsProcessed = (summary.followupsProcessed ?? 0) + 1;
          context.sentToday += 1;
          recordCampaignSend(context, followUp.campaign_id, now.getTime());
          if (followUp.followup_step < maxFollowUps) {
            try {
              await triggerFuFn({ ownerId, sentFollowUpId: followUp.id });
            } catch {
              /* non-blocking: backfill handles missing steps */
            }
          }
        } else {
          const nextAttempt = num(followUp.send_attempts, 0) + 1;
          const errorText = (outcome.error ?? "").trim() || "Follow-up send failed with no error detail returned.";
          summary.errors.push(`${followUp.to_email ?? lead.email ?? followUp.id}: ${errorText}`);
          if (outcome.kind === "auth") {
            const parked = await updateRowConfirmed(db, "scheduled_followups", ownerId, followUp.id, {
              status: "blocked_auth",
              processing_started_at: null,
              last_send_error: errorText,
              updated_at: new Date().toISOString(),
            });
            summary.blockedReason = errorText;
            if (parked) summary.skipped += 1;
            else summary.failed += 1;
          } else if (outcome.kind === "ambiguous" || outcome.gmailId) {
            const parked = await updateRowConfirmed(db, "scheduled_followups", ownerId, followUp.id, {
              status: "send_unknown",
              ...(outcome.gmailId ? { gmail_id: outcome.gmailId } : {}),
              processing_started_at: null,
              last_send_error: errorText,
              updated_at: new Date().toISOString(),
            });
            if (parked) summary.skipped += 1;
            else summary.failed += 1;
          } else if (outcome.retryable && nextAttempt < MAX_ATTEMPTS) {
            if (await updateRowConfirmed(db, "scheduled_followups", ownerId, followUp.id, {
                status: "scheduled",
                scheduled_for: new Date(now.getTime() + RETRY_DELAY_MS).toISOString(),
                schedule_reason: `Retrying after a temporary Gmail error (try ${nextAttempt + 1} of ${MAX_ATTEMPTS}).`,
                send_attempts: nextAttempt,
                last_send_error: errorText,
                processing_started_at: null,
                updated_at: new Date().toISOString(),
              })) {
              summary.rescheduled += 1;
            } else {
              summary.failed += 1;
              summary.errors.push(`${followUp.id}: database update was not confirmed, so it was not counted as rescheduled.`);
            }
          } else {
            if (!(await updateRowConfirmed(db, "scheduled_followups", ownerId, followUp.id, {
                status: "failed",
                scheduled_for: null,
                send_attempts: nextAttempt,
                last_send_error: errorText,
                processing_started_at: null,
                updated_at: new Date().toISOString(),
              }))) {
              summary.errors.push(`${followUp.id}: database update was not confirmed.`);
            }
            summary.failed += 1;
          }
        }
      } catch (rowError) {
        const errorText =
          rowError instanceof Error ? rowError.message : String(rowError || "Unexpected follow-up error");
        const nextAttempt = num(followUp.send_attempts, 0) + 1;
        summary.errors.push(`${followUp.id}: ${errorText}`);
        summary.failed += 1;
        try {
          await db
            .from("scheduled_followups")
            .update({
              status: "failed",
              scheduled_for: null,
              send_attempts: nextAttempt,
              last_send_error: errorText,
              processing_started_at: null,
              updated_at: new Date().toISOString(),
            } as never)
            .eq("owner_id", ownerId)
            .eq("id", followUp.id);
        } catch {
          /* non-blocking */
        }
      }

      if (index < claimed.length - 1) await sleep(SEND_PAUSE_MS);
    }
  }

  return summary;
}

/**
 * Dual-lane scheduled worker called by `/api/cron/process-scheduled` and `/api/emails/process-due`:
 *   1. Runs 0-egress indexed probes across BOTH `public.messages` and `public.scheduled_followups`.
 *   2. Syncs Gmail bounces & human replies once per due owner before claiming.
 *   3. Runs Lane 1 (`processDueInitialEmails`) and Lane 2 (`processDueFollowUps`) completely isolated.
 */
export async function processScheduledBatch(
  options: {
    limit?: number;
    now?: Date;
    ownerId?: string;
    sessionAccessToken?: string | null;
    deps?: {
      hasDue?: (now: Date, ownerId?: string) => Promise<boolean>;
      hasDueWork?: (
        now: Date,
        ownerId?: string,
      ) => Promise<{ initialDue: boolean; followupsDue: boolean; anyDue: boolean }>;
      releaseLocks?: (now: Date) => Promise<number>;
      dueOwners?: (now: Date, limit: number, ownerId?: string) => Promise<string[]>;
      loadContext?: (ownerId: string) => Promise<OwnerContext>;
      runInitialLane?: typeof processDueInitialEmails;
      runFollowUpLane?: typeof processDueFollowUps;
    };
  } = {},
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
    initialProcessed: 0,
    followupsProcessed: 0,
    errors: [],
    blockedReason: null,
  };

  if (options.deps?.hasDue) {
    if (!(await options.deps.hasDue(now, options.ownerId))) {
      summary.skippedReason = "no_due_messages";
      return summary;
    }
  }
  // Probe both lanes up front so the batch limit can be split fairly.
  // Previously initials claimed the whole limit and follow-ups only got
  // the remainder, so a due initial queue starved follow-ups forever
  // (28 Dec: 49 initials sent, 124 due follow-ups sent 0).
  const probe = options.deps?.hasDueWork
    ? await options.deps.hasDueWork(now, options.ownerId)
    : options.deps?.hasDue
      ? { initialDue: true, followupsDue: true, anyDue: true }
      : await hasDueScheduledWork(now, options.ownerId);
  if (!probe.anyDue) {
    summary.skippedReason = "no_due_items";
    return summary;
  }
  const followUpReserve =
    probe.initialDue && probe.followupsDue && limit > 1 ? Math.ceil(limit / 2) : 0;
  const initialLimit = Math.max(1, limit - followUpReserve);

  const syncedOwners = new Set<string>();
  const syncPerOwner = async (ownerId: string, laneSummary: WorkerSummary) => {
    if (syncedOwners.has(ownerId)) return;
    syncedOwners.add(ownerId);
    try {
      const synced = await reconcileSentMessagesWithGmail(ownerId, { force: true });
      if (synced.bounced > 0) {
        laneSummary.errors.push(`${ownerId}: ${synced.bounced} bounced recipient(s) marked do-not-contact.`);
      }
    } catch (error) {
      laneSummary.errors.push(
        `${ownerId}: bounce sync failed — ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      await syncGmailRepliesForOwner(ownerId, { force: true });
    } catch {
      /* non-blocking */
    }
    try {
      await migrateLegacyFollowUpsForOwner(ownerId);
      await backfillAutoFollowUpsForOwner(ownerId);
    } catch {
      /* non-blocking */
    }
  };

  const initialLaneFn = options.deps?.runInitialLane ?? processDueInitialEmails;
  const followUpLaneFn = options.deps?.runFollowUpLane ?? processDueFollowUps;

  const initialSummary = await initialLaneFn({
    limit: initialLimit,
    now,
    ownerId: options.ownerId,
    sessionAccessToken: options.sessionAccessToken,
    syncPerOwner,
    deps: {
      ...(options.deps?.hasDue ? { hasDue: options.deps.hasDue } : {}),
      ...(options.deps?.releaseLocks ? { releaseLocks: options.deps.releaseLocks } : {}),
      ...(options.deps?.dueOwners ? { dueOwners: options.deps.dueOwners } : {}),
      ...(options.deps?.loadContext ? { loadContext: options.deps.loadContext } : {}),
    },
  });

  const remainingForFollowUps = Math.max(
    followUpReserve,
    limit - initialSummary.claimed,
    probe.followupsDue && !probe.initialDue ? limit : 0,
  );
  const followupsSummary =
    remainingForFollowUps > 0
      ? await followUpLaneFn({
          limit: remainingForFollowUps,
          now,
          ownerId: options.ownerId,
          sessionAccessToken: options.sessionAccessToken,
          syncPerOwner,
          deps: options.deps?.loadContext ? { loadContext: options.deps.loadContext } : undefined,
        })
      : {
          released: 0,
          claimed: 0,
          sent: 0,
          rescheduled: 0,
          cancelled: 0,
          failed: 0,
          skipped: 0,
          followupsProcessed: 0,
          errors: [] as string[],
          blockedReason: null,
        };

  summary.released = initialSummary.released + followupsSummary.released;
  summary.claimed = initialSummary.claimed + followupsSummary.claimed;
  summary.sent = initialSummary.sent + followupsSummary.sent;
  summary.rescheduled = initialSummary.rescheduled + followupsSummary.rescheduled;
  summary.cancelled = initialSummary.cancelled + followupsSummary.cancelled;
  summary.failed = initialSummary.failed + followupsSummary.failed;
  summary.skipped = initialSummary.skipped + followupsSummary.skipped;
  summary.initialProcessed = initialSummary.sent;
  summary.followupsProcessed = followupsSummary.sent;
  summary.errors = [...initialSummary.errors, ...followupsSummary.errors];
  summary.blockedReason = initialSummary.blockedReason ?? followupsSummary.blockedReason ?? null;
  summary.dailyCapReached = Boolean(initialSummary.dailyCapReached || followupsSummary.dailyCapReached);
  summary.campaignCapReached = Boolean(initialSummary.campaignCapReached || followupsSummary.campaignCapReached);
  summary.dailyCap = initialSummary.dailyCap ?? followupsSummary.dailyCap;
  summary.sentToday = Math.max(initialSummary.sentToday ?? 0, followupsSummary.sentToday ?? 0) || undefined;
  summary.deferred = (initialSummary.deferred ?? 0) + (followupsSummary.deferred ?? 0);
  summary.nextEligibleAt = [initialSummary.nextEligibleAt, followupsSummary.nextEligibleAt].filter(Boolean).sort()[0] ?? null;
  if (summary.dailyCapReached && summary.dailyCap) {
    summary.blockedReason = dailyCapBlockedReason({
      sentToday: summary.sentToday ?? summary.dailyCap,
      dailyCap: summary.dailyCap,
      deferred: summary.deferred ?? 0,
      nextEligibleAt: summary.nextEligibleAt,
    });
  }

  return summary;
}

/**
 * One-click recovery for the rows that used to need a manual retry.
 *
 * Covers failed rows with no recorded attempt (the silent-failure class) and
 * rows held by the Gatekeeper. Each row is repaired with the same rules as a
 * live send; passing copy is re-queued, anything still failing is parked as
 * held with its exact reason and suggestion.
 */
export interface RequeueSummary {
  examined: number;
  repaired: number;
  held: number;
  scheduled: number;
}

export async function requeueFailedAndHeld(ownerId: string): Promise<RequeueSummary> {
  const context = await loadOwnerContext(ownerId);
  const client = requireClient();
  const leadMap = new Map(context.leads.map((lead) => [lead.id, lead]));
  const targets = context.messages.filter(
    (message) =>
      isInitialOutreachMessage(message) &&
      ((message.status === "failed" && (num(message.send_attempts, 0) === 0 || !message.last_send_error)) ||
        (message.gatekeeper_status === "held" && message.status === "approved")),
  );

  await Promise.all([
    hydrateLeadResearchByIds(
      ownerId,
      targets.map((m) => m.lead_id),
      context.leads,
    ),
    hydrateMessagesForRepair(
      ownerId,
      targets.map((m) => m.id),
      context.messages,
    ),
  ]);

  const repairedIds: string[] = [];
  let held = 0;

  for (const message of targets) {
    const lead = leadMap.get(message.lead_id) ?? null;
    const repair = repairScheduledCopy({
      message,
      lead: lead as unknown as ScheduledRepairContext["lead"],
      senderName: context.settings.sender_name,
      senderCompany: context.settings.sender_company,
      senderRole: context.settings.sender_role,
    });
    const nowIso = new Date().toISOString();

    if (!repair.passed) {
      const report = repair.report ?? heldReportFor(repair, repair);
      await client
        .from("messages")
        .update({
          status: "pending_approval",
          approved_at: null,
          scheduled_for: null,
          schedule_timezone: null,
          schedule_reason: null,
          gatekeeper_status: "held",
          gatekeeper_score: report.score ?? 0,
          gatekeeper_report: report,
          gatekeeper_checked_at: nowIso,
          last_send_error: repair.reasons[0] ?? "Still held by the outreach protocol.",
          processing_started_at: null,
          updated_at: nowIso,
        } as never)
        .eq("owner_id", ownerId)
        .eq("id", message.id);
      held += 1;
      continue;
    }

    // Repaired copy returns to Awaiting approval for a full Gatekeeper
    // check; deterministic repair alone never mints a pass or approval.
    await client
      .from("messages")
      .update({
        status: "pending_approval",
        approved_at: null,
        subject: repair.subject,
        body: repair.body,
        scheduled_for: null,
        schedule_timezone: null,
        schedule_reason: null,
        gatekeeper_status: "pending",
        gatekeeper_verified_hash: null,
        gatekeeper_checked_at: nowIso,
        send_attempts: 0,
        last_send_error: "Repaired and waiting for a Gatekeeper check before approval.",
        error: null,
        processing_started_at: null,
        updated_at: nowIso,
      } as never)
      .eq("owner_id", ownerId)
      .eq("id", message.id);
    repairedIds.push(message.id);
  }

  // Repaired rows are not scheduled until they pass the Gatekeeper and are
  // approved again, so nothing is queued here.
  const scheduled = 0;

  return { examined: targets.length, repaired: repairedIds.length, held, scheduled };
}

/* ------------------------------------------------------------------ */
/* Gmail bounce sync                                                   */
/* ------------------------------------------------------------------ */

interface GmailHeaderShape {
  name?: string;
  value?: string;
}

interface GmailPartShape {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPartShape[];
  headers?: GmailHeaderShape[];
}

export interface DetectedBounceNoticeInput {
  gmailId?: string | null;
  threadId?: string | null;
  from?: string | null;
  subject?: string | null;
  snippet?: string | null;
  body?: string | null;
  headers?: Record<string, string | undefined> | null;
}

function headersMap(headers?: GmailHeaderShape[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of headers ?? []) {
    const name = str(h.name).trim().toLowerCase();
    const value = str(h.value).trim();
    if (name && value) out[name] = value;
  }
  return out;
}

function decodeGmailData(data: string | undefined): string {
  if (!data) return "";
  try {
    return new TextDecoder().decode(fromB64url(data));
  } catch {
    return "";
  }
}

function gmailPartText(part: GmailPartShape | undefined, depth = 0): string {
  if (!part || depth > 6) return "";
  const own = /^text\/(?:plain|html|rfc822-headers)|^message\/delivery-status/i.test(part.mimeType ?? "")
    ? decodeGmailData(part.body?.data)
    : "";
  const children = (part.parts ?? []).map((child) => gmailPartText(child, depth + 1)).join("\n");
  return `${own}\n${children}`;
}

async function gmailJson<T>(token: string, path: string): Promise<T | null> {
  try {
    const res = await fetch(`${GMAIL_API}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(GMAIL_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export interface ReconcileSentDeps {
  loadContext: (ownerId: string) => Promise<OwnerContext>;
  loadAccessToken: (ownerId: string) => Promise<string | null>;
  gmailGet: <T>(token: string, path: string) => Promise<T | null>;
  markFailed: (input: {
    ownerId: string;
    message: Pick<Message, "id" | "send_attempts" | "gatekeeper_report">;
    diagnosis: SendFailureDiagnosis;
    attempts?: number;
  }) => Promise<void>;
  upsertSuppression: (ownerId: string, email: string, reason: string, nowIso: string) => Promise<void>;
  updateLead: (ownerId: string, leadId: string, patch: Record<string, unknown>) => Promise<void>;
  listReplies: (ownerId: string) => Promise<Row[]>;
  deleteReplies: (ownerId: string, ids: string[]) => Promise<void>;
  insertAuditLog: (ownerId: string, row: Record<string, unknown>) => Promise<void>;
  nowMs?: () => number;
}

const RECONCILE_THROTTLE_MS = 90_000;
const reconcileLastRunAt = new Map<string, number>();
let testReconcileDeps: Partial<ReconcileSentDeps> | null = null;

export function __configureReconcileDepsForTests(deps: Partial<ReconcileSentDeps> | null): void {
  testReconcileDeps = deps;
  reconcileLastRunAt.clear();
}

function resolveReconcileDeps(): ReconcileSentDeps {
  return {
    loadContext: loadOwnerContext,
    loadAccessToken: (ownerId) => loadGoogleAccessToken(ownerId).catch(() => null),
    gmailGet: gmailJson,
    markFailed: async ({ ownerId, message, diagnosis, attempts }) => {
      await markServerMessageFailed({ ownerId, message, diagnosis, attempts });
    },
    upsertSuppression: async (ownerId, email, reason, nowIso) => {
      const client = requireClient();
      const supId = `sup_${email.replace(/[^a-z0-9_-]/g, "_").slice(0, 96)}`;
      await client.from("suppressions").upsert(
        { id: supId, owner_id: ownerId, email, reason, updated_at: nowIso } as never,
        { onConflict: "id" },
      );
    },
    updateLead: async (ownerId, leadId, patch) => {
      const client = requireClient();
      await client.from("leads").update(patch as never).eq("owner_id", ownerId).eq("id", leadId);
    },
    listReplies: async (ownerId) => {
      const client = requireClient();
      const { data, error } = await client
        .from("replies")
        .select("id, lead_id, thread_id, gmail_id, from_email, subject, snippet, body, classification")
        .eq("owner_id", ownerId)
        .limit(1000);
      if (error || !data) return [];
      return data as Row[];
    },
    deleteReplies: async (ownerId, ids) => {
      if (ids.length === 0) return;
      const client = requireClient();
      await client.from("replies").delete().eq("owner_id", ownerId).in("id", ids);
    },
    insertAuditLog: async (ownerId, row) => {
      const client = requireClient();
      await client.from("audit_logs").insert({ owner_id: ownerId, ...row } as never);
    },
    nowMs: () => Date.now(),
    ...(testReconcileDeps ?? {}),
  };
}

async function recordBounceOnLeadAndMessage(input: {
  ownerId: string;
  context: OwnerContext;
  threadId?: string | null;
  bouncedRecipients: string[];
  reason: string;
  fallbackLeadId?: string | null;
  deps?: ReconcileSentDeps;
}): Promise<number> {
  const deps = input.deps ?? resolveReconcileDeps();
  const { ownerId, context } = input;
  const normalizedAddrs = Array.from(
    new Set(input.bouncedRecipients.map((a) => a.trim().toLowerCase()).filter(Boolean)),
  );

  // Locate matching outbound messages by thread_id OR bounced email address OR fallback lead_id.
  const matchedMessages: Message[] = [];
  const seenMsgIds = new Set<string>();
  const addMessage = (m: Message | undefined) => {
    if (!m || seenMsgIds.has(m.id)) return;
    seenMsgIds.add(m.id);
    matchedMessages.push(m);
  };

  if (input.threadId) {
    const byThread = context.messages
      .filter(
        (row) =>
          row.thread_id === input.threadId &&
          row.kind !== "reply" &&
          (row.status === "sent" || row.status === "bounced" || row.status === "sending"),
      )
      .sort((a, b) => (b.sent_at ?? b.updated_at).localeCompare(a.sent_at ?? a.updated_at))[0];
    addMessage(byThread);
  }

  for (const addr of normalizedAddrs) {
    const matchingLeads = context.leads.filter(
      (row) => (row.email_norm || row.email || "").toLowerCase() === addr,
    );
    for (const lead of matchingLeads) {
      const msg = context.messages
        .filter(
          (row) =>
            row.lead_id === lead.id &&
            row.kind !== "reply" &&
            (row.status === "sent" || row.status === "bounced" || row.status === "sending"),
        )
        .sort((a, b) => (b.sent_at ?? b.updated_at).localeCompare(a.sent_at ?? a.updated_at))[0];
      addMessage(msg);
    }
    const byToEmail = context.messages
      .filter(
        (row) =>
          (row.to_email ?? "").toLowerCase() === addr &&
          row.kind !== "reply" &&
          (row.status === "sent" || row.status === "bounced" || row.status === "sending"),
      )
      .sort((a, b) => (b.sent_at ?? b.updated_at).localeCompare(a.sent_at ?? a.updated_at))[0];
    addMessage(byToEmail);
  }

  if (matchedMessages.length === 0 && input.fallbackLeadId) {
    const byLead = context.messages
      .filter(
        (row) =>
          row.lead_id === input.fallbackLeadId &&
          row.kind !== "reply" &&
          (row.status === "sent" || row.status === "bounced" || row.status === "sending"),
      )
      .sort((a, b) => (b.sent_at ?? b.updated_at).localeCompare(a.sent_at ?? a.updated_at))[0];
    addMessage(byLead);
  }

  let updatedCount = 0;
  const nowIso = new Date().toISOString();

  // 1. Move matching outbound message(s) immediately to `failed` with diagnosis.
  for (const msg of matchedMessages) {
    const lead = context.leads.find((row) => row.id === msg.lead_id) ?? null;
    const addr =
      normalizedAddrs[0] ||
      (msg.to_email || lead?.email_norm || lead?.email || "").toLowerCase() ||
      undefined;
    const diagnosis = classifySendFailure(input.reason, {
      email: addr,
      bouncedEmail: addr,
      bouncedEmails: normalizedAddrs.length ? normalizedAddrs : addr ? [addr] : undefined,
      isBounce: true,
    });
    await deps.markFailed({
      ownerId,
      message: msg,
      diagnosis,
      attempts: Math.max(1, num(msg.send_attempts, 0)),
    });
    msg.status = "failed";
    msg.scheduled_for = null;
    msg.last_send_error = diagnosis.failureReason;
    msg.gatekeeper_report = mergeDiagnosisIntoGatekeeperReport(
      msg.gatekeeper_report,
      diagnosis,
    ) as unknown as Message["gatekeeper_report"];
    updatedCount += 1;
  }

  // 2. Blacklist ONLY the bounced address(es), preserving website/research so
  //    email recovery can still find a different real address for this prospect.
  const affectedLeadIds = new Set<string>();
  for (const msg of matchedMessages) if (msg.lead_id) affectedLeadIds.add(msg.lead_id);
  if (input.fallbackLeadId) affectedLeadIds.add(input.fallbackLeadId);
  for (const addr of normalizedAddrs) {
    for (const lead of context.leads) {
      if ((lead.email_norm || lead.email || "").toLowerCase() === addr) {
        affectedLeadIds.add(lead.id);
      }
    }
    try {
      await deps.upsertSuppression(ownerId, addr, input.reason, nowIso);
      context.suppressions.add(addr);
    } catch {
      /* non-blocking */
    }
  }

  if (affectedLeadIds.size > 0) {
    await hydrateLeadResearchByIds(ownerId, Array.from(affectedLeadIds), context.leads);
  }

  for (const leadId of affectedLeadIds) {
    const lead = context.leads.find((row) => row.id === leadId);
    if (!lead) continue;
    const leadEmail = (lead.email_norm || lead.email || "").toLowerCase();
    const addressesForLead = normalizedAddrs.length > 0 ? normalizedAddrs : leadEmail ? [leadEmail] : [];
    const nextResearch = appendLeadBouncedEmailToResearch(lead, addressesForLead);
    const currentEmailBounced = Boolean(leadEmail && addressesForLead.includes(leadEmail));
    const leadPatch: Record<string, unknown> = {
      research: nextResearch,
      updated_at: nowIso,
    };
    if (currentEmailBounced) {
      leadPatch.email_verified = false;
      if (lead.status === "sent" || lead.status === "replied" || lead.status === "followup_pending") {
        leadPatch.status = "bounced";
      }
    } else if (lead.status === "replied") {
      leadPatch.status = "email_generated";
    }
    // Never mark the entire organization do_not_contact for a single bounced email.
    if (lead.do_not_contact && lead.status === "bounced") {
      leadPatch.do_not_contact = false;
    }

    await deps.updateLead(ownerId, lead.id, leadPatch);
    lead.research = nextResearch;
    if (currentEmailBounced && typeof leadPatch.status === "string") {
      lead.status = leadPatch.status as Lead["status"];
    }
  }

  return updatedCount;
}

/**
 * Purge any existing false bounce rows stored in `public.replies`, revert false
 * `'replied'` status on those leads, and move matching outbound messages straight
 * to `status = 'failed'` with structured diagnosis.
 */
export async function purgeBounceReplies(
  ownerId: string,
  contextOverride?: OwnerContext,
  depsOverride?: ReconcileSentDeps,
): Promise<{ purgedReplies: number; updatedMessages: number }> {
  const deps = depsOverride ?? resolveReconcileDeps();
  const replyRows = await deps.listReplies(ownerId);
  if (!replyRows || replyRows.length === 0) {
    return { purgedReplies: 0, updatedMessages: 0 };
  }

  const falseRows = replyRows.filter((row) => {
    if (str(row.classification).toLowerCase() === "bounce") return true;
    return isBounceOrDaemonMessage({
      from: str(row.from_email),
      subject: str(row.subject),
      snippet: str(row.snippet),
      body: str(row.body),
    });
  });

  if (falseRows.length === 0) return { purgedReplies: 0, updatedMessages: 0 };

  const context = contextOverride ?? (await deps.loadContext(ownerId));
  let updatedMessages = 0;

  for (const row of falseRows) {
    const detected = detectBounceMessage({
      from: str(row.from_email),
      subject: str(row.subject),
      snippet: str(row.snippet),
      body: str(row.body),
    });
    const reason = detected.reason || "Invalid email address (bounced: Address not found)";
    updatedMessages += await recordBounceOnLeadAndMessage({
      ownerId,
      context,
      threadId: row.thread_id ? str(row.thread_id) : null,
      bouncedRecipients: detected.bouncedRecipients,
      reason,
      fallbackLeadId: row.lead_id ? str(row.lead_id) : null,
      deps,
    });

    const gmailId = str(row.gmail_id) || str(row.id);
    if (gmailId) {
      await deps.insertAuditLog(ownerId, {
        id: randomId("aud"),
        action: "reply_deleted",
        entity: "reply",
        entity_id: gmailId,
        detail: { reason: "Purged delivery bounce from replies" },
      });
    }
  }

  const idsToDelete = falseRows.map((row) => str(row.id)).filter(Boolean);
  if (idsToDelete.length > 0) {
    await deps.deleteReplies(ownerId, idsToDelete);
  }

  return { purgedReplies: idsToDelete.length, updatedMessages };
}

export interface ReconcileSentResult {
  checked: number;
  bounced: number;
  purgedReplies: number;
  unconfirmedFailed: number;
  throttled?: boolean;
}

/**
 * Reconcile `Sent` vs `Failed` strictly against Gmail:
 *   1. Any `status = 'sent'` row whose `gmail_id` is empty flips immediately to `failed`.
 *   2. Searches Gmail `in:anywhere` (Inbox, Archived, Spam, Trash; `newer_than:30d`)
 *      for NDR / delivery failure notices, moving matching outbound rows to `failed`
 *      and blacklisting ONLY the dead address(es).
 *   3. Purges any bounce rows stored in `replies`.
 *
 * Throttled in-memory to at most once every 90s per owner unless `force` or
 * explicit `detectedBounces` are provided.
 */
export async function reconcileSentMessagesWithGmail(
  ownerId: string,
  options: {
    gmailToken?: string | null;
    detectedBounces?: DetectedBounceNoticeInput[];
    force?: boolean;
  } = {},
): Promise<ReconcileSentResult> {
  const deps = resolveReconcileDeps();
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const extraNotices = Array.isArray(options.detectedBounces) ? options.detectedBounces : [];
  const bypassThrottle = Boolean(options.force || extraNotices.length > 0 || testReconcileDeps);
  const prevRunAt = reconcileLastRunAt.get(ownerId) ?? 0;
  if (!bypassThrottle && nowMs - prevRunAt < RECONCILE_THROTTLE_MS) {
    return {
      checked: 0,
      bounced: 0,
      purgedReplies: 0,
      unconfirmedFailed: 0,
      throttled: true,
    };
  }
  reconcileLastRunAt.set(ownerId, nowMs);

  const token = options.gmailToken || (await deps.loadAccessToken(ownerId));
  const context = await deps.loadContext(ownerId);

  let checked = 0;
  let bounced = 0;
  let unconfirmedFailed = 0;

  // 1. Catch EVERY unconfirmed `sent` row missing a real Gmail confirmation ID.
  for (const msg of context.messages) {
    if (msg.status !== "sent" || msg.kind === "reply") continue;
    const providerId = String((msg as unknown as Record<string, unknown>).provider_message_id ?? "").trim();
    if (String(msg.gmail_id ?? "").trim() || providerId) continue;
    const diagnosis: SendFailureDiagnosis = {
      failureCategory: "transient_send",
      failureReason: "Send was never confirmed by Gmail.",
      recommendedAction: "Click Fix & Re-run to verify the email and send cleanly.",
    };
    await deps.markFailed({
      ownerId,
      message: msg,
      diagnosis,
      attempts: Math.max(1, num(msg.send_attempts, 0)),
    });
    msg.status = "failed";
    msg.scheduled_for = null;
    msg.last_send_error = "Send was never confirmed by Gmail (missing Gmail message ID).";
    msg.gatekeeper_report = mergeDiagnosisIntoGatekeeperReport(
      msg.gatekeeper_report,
      diagnosis,
    ) as unknown as Message["gatekeeper_report"];
    unconfirmedFailed += 1;
  }

  // 2. Reconcile any bounce notices passed straight from inbox reply sync.
  for (const notice of extraNotices) {
    const detected = detectBounceMessage(notice);
    if (!detected.isBounce) continue;
    checked += 1;
    bounced += await recordBounceOnLeadAndMessage({
      ownerId,
      context,
      threadId: notice.threadId ?? null,
      bouncedRecipients: detected.bouncedRecipients,
      reason: detected.reason,
      deps,
    });
    if (notice.gmailId) {
      await deps.insertAuditLog(ownerId, {
        id: randomId("aud"),
        action: "reply_deleted",
        entity: "reply",
        entity_id: notice.gmailId,
        detail: { reason: "Blocked delivery bounce from replies" },
      });
    }
  }

  // 3. Deep Gmail bounce scan across ALL folders (Inbox, Archived, Spam, Trash).
  if (token) {
    const query =
      'in:anywhere (from:mailer-daemon OR subject:"Delivery Status Notification" OR from:postmaster OR subject:"Undeliverable" OR "Address not found" OR "550 5.1.1") newer_than:30d';
    const list = await deps.gmailGet<{ messages?: { id: string; threadId?: string }[] }>(
      token,
      `/messages?q=${encodeURIComponent(query)}&includeSpamTrash=true&maxResults=50`,
    );
    const ids = (list?.messages ?? []).map((row) => str(row.id)).filter(Boolean).slice(0, 50);
    checked += ids.length;

    for (const id of ids) {
      const full = await deps.gmailGet<{
        threadId?: string;
        snippet?: string;
        payload?: GmailPartShape;
      }>(token, `/messages/${encodeURIComponent(id)}?format=full`);
      if (!full) continue;
      const headers = headersMap(full.payload?.headers);
      const bodyText = gmailPartText(full.payload);
      const detected = detectBounceMessage({
        from: headers.from,
        subject: headers.subject,
        snippet: full.snippet ?? "",
        body: bodyText,
        headers,
      });
      if (!detected.isBounce) continue;

      bounced += await recordBounceOnLeadAndMessage({
        ownerId,
        context,
        threadId: full.threadId ?? null,
        bouncedRecipients: detected.bouncedRecipients,
        reason: detected.reason,
        deps,
      });
    }
  }

  // 4. Purge any false bounce entries already stored in `replies`.
  const purged = await purgeBounceReplies(ownerId, context, deps);

  return {
    checked,
    bounced: bounced + purged.updatedMessages,
    purgedReplies: purged.purgedReplies,
    unconfirmedFailed,
  };
}

export interface RepackScheduledResult {
  ok: true;
  repacked: number;
  firstSendAt: string | null;
  lastSendAt: string | null;
}

/**
 * Tighten genuinely unsent `status = 'scheduled'` rows (strictly
 * `gmail_id IS NULL`) WITHOUT ever moving an email earlier than its
 * stored `scheduled_for`.
 *
 * The old repack re-anchored the queue at "now + 1 minute": tightening
 * at 04:37 Lagos moved 22 emails promised for Tue 15:00 Lagos (09:00
 * recipient time) to 04:38-05:04 Lagos, outside every prime window.
 * `scheduled_for` is the prime-window promise; tightening may only push
 * same-minute collisions later in 1-minute steps (`planRepackSlots`).
 * The daily cap was already applied by the planner at schedule time, so
 * repack never re-decides days. `dailyCap`/`loadSettings` are accepted
 * for caller compatibility and intentionally unused.
 */
export async function repackScheduledMessagesForOwner(input: {
  ownerId: string;
  now?: Date;
  dailyCap?: number;
  clientOverride?: unknown;
  loadSettings?: (ownerId: string) => Promise<Settings | null>;
}): Promise<RepackScheduledResult> {
  void input.dailyCap;
  void input.loadSettings;
  const client = (input.clientOverride ?? requireClient()) as NonNullable<typeof supabaseServer>;
  const now = input.now ?? new Date();

  const rowsRes = await client
    .from("messages")
    .select("id, kind, step, status, gmail_id, scheduled_for, sent_at")
    .eq("owner_id", input.ownerId)
    .eq("status", "scheduled")
    .eq("kind", "initial")
    .is("gmail_id", null)
    .order("scheduled_for", { ascending: true })
    .limit(1000);

  if (rowsRes.error) {
    throw new Error(`Could not load scheduled emails to repack: ${rowsRes.error.message}`);
  }

  const eligible = ((rowsRes.data ?? []) as Row[]).filter(
    (row) =>
      row.status === "scheduled" &&
      !str(row.gmail_id) &&
      !row.sent_at &&
      (!row.kind || row.kind === "initial") &&
      (!row.step || num(row.step, 1) <= 1) &&
      Number.isFinite(Date.parse(str(row.scheduled_for))),
  );
  if (eligible.length === 0) {
    return { ok: true, repacked: 0, firstSendAt: null, lastSendAt: null };
  }

  const plan = planRepackSlots(
    eligible.map((row) => ({ id: str(row.id), scheduledFor: str(row.scheduled_for) })),
  );

  const nowIso = now.toISOString();
  let updatedCount = 0;
  for (const item of plan) {
    if (!item.changed) continue;
    const { error: updErr } = await client
      .from("messages")
      .update({
        scheduled_for: item.scheduledFor,
        updated_at: nowIso,
      } as never)
      .eq("owner_id", input.ownerId)
      .eq("id", item.id)
      .eq("status", "scheduled")
      // Only move the exact instant we planned from: a concurrent
      // reschedule wins and this row keeps its newer promise.
      .eq("scheduled_for", item.originalFor)
      .is("gmail_id", null);
    if (!updErr) updatedCount += 1;
  }

  return {
    ok: true,
    repacked: updatedCount,
    firstSendAt: plan[0]?.scheduledFor ?? null,
    lastSendAt: plan[plan.length - 1]?.scheduledFor ?? null,
  };
}

/**
 * Compatibility wrapper around `reconcileSentMessagesWithGmail`.
 */
export async function syncGmailBounces(
  ownerId: string,
  options: { gmailToken?: string | null; detectedBounces?: DetectedBounceNoticeInput[]; force?: boolean } = {},
): Promise<ReconcileSentResult> {
  return reconcileSentMessagesWithGmail(ownerId, options);
}
