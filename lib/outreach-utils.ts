import { b64url } from "./crypto";
import { formatOutboundEmailMime } from "./email-mime";
import { evaluateGreetingName, isRoleOnlyGreetingName, isTeamGreetingName, safeGreeting, sanitizeContactName } from "./contact-name";
import { isVerifiedSent } from "./send-counts";
import { countLeadBuckets } from "./lead-counts";
import { countEmailGate } from "./email-gate";
import { cappedRate, summarizeOpens } from "./dashboard-metrics";
import { isInitialOutreachMessage } from "./types";
import type {
  AuditLog,
  Campaign,
  CampaignConfig,
  EmailOpen,
  Lead,
  Message,
  Reply,
  SendLog,
  Settings,
} from "./types";

// ---------------------------------------------------------------------------
// ID & String Sanitization (stable ids for every row)
// ---------------------------------------------------------------------------

const UNRESOLVED_BRACE_TAG_RE = /\{\{\s*[^{}\r\n]{1,100}\s*\}\}/g;
const UNRESOLVED_BRACKET_TAG_RE =
  /\[\s*(?:(?:PROSPECT|USER|YOUR|INSERT|COMPANY|OPTIONAL)_[A-Z0-9_ ]{1,60}|(?:First|Last|Full|Prospect|Contact|Your|Company|Business)?\s*Name|(?:Company|Business|Website|City|Location|Role|Title|Industry|Date|Day|Time|Phone|Email)\s*(?:Name|Title|URL|Link)?)\s*\]/gi;

export function findUnresolvedPlaceholders(text: string): string[] {
  const braces = text.match(UNRESOLVED_BRACE_TAG_RE) ?? [];
  const brackets = text.match(UNRESOLVED_BRACKET_TAG_RE) ?? [];
  return Array.from(new Set([...braces, ...brackets]));
}

/**
 * Post-generation safety sanitizer: removes any accidental unresolved `{{...}}`
 * or bracketed `[First Name]` skeleton tags so raw placeholders never reach output.
 */
export function stripUnresolvedPlaceholders(text: string): string {
  return text
    .replace(UNRESOLVED_BRACE_TAG_RE, "")
    .replace(UNRESOLVED_BRACKET_TAG_RE, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +([,.;:!?])/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const INVALID_CONTACT_NAME_RE =
  /^(?:n\/?a|na|none|null|unknown|info(?:rmation)?|church office|(?:the )?office|pastor\s*\/?\s*church office|(?:senior |associate |lead |assistant |executive )?pastor|admin|support|sales|contact|contact person|customer service|front desk|no contact name|not provided|not verified)$/i;

/** True only when a contact name is a real human name we may greet by name. */
export function isUsableContactName(raw?: string | null): boolean {
  const value = (raw ?? "").trim().replace(/[.,;:]+$/, "");
  if (value.length < 2 || value.length > 60) return false;
  if (INVALID_CONTACT_NAME_RE.test(value)) return false;
  if (isRoleOnlyGreetingName(value)) return false;
  if (/[<>{}\[\]@/\\|]/.test(value)) return false;
  if (/\d{3,}/.test(value)) return false;
  // Random identifiers such as "jbw2xmu5GVR" are never a person's name.
  if (!/\s/.test(value) && /^[A-Za-z0-9_-]{10,}$/.test(value) && /[a-z]/.test(value) && /[A-Z0-9]/.test(value)) {
    return false;
  }
  return /[a-z]/i.test(value);
}

/**
 * First name to greet with, or null when the record has no usable name.
 * Titles are skipped and any nav/org pollution truncates the name first, so
 * "Pastor Lewis Directions Adams" greets as "Lewis", never "Pastor" or "Adams".
 */
export function contactFirstName(raw?: string | null): string | null {
  if (!isUsableContactName(raw)) return null;
  const clean = sanitizeContactName(raw).name;
  if (!clean) return null;
  const first = clean.split(/\s+/)[0].replace(/[^A-Za-z'\u2019-]/g, "");
  if (first.length < 2) return null;
  return first[0].toUpperCase() + first.slice(1);
}

const GREETING_LINE_RE = /^(\s*)(hi|hello|hey|dear)(\s*)(.*)$/i;

/**
 * Repairs an empty or unusable greeting. Placeholder stripping turns
 * "Hi {{first_name}}," into "Hi ," and unverified lead records produce
 * "Hi N/A," or "Hi Church Office," — none of these may reach a prospect.
 */
export function normalizeEmailGreeting(
  body: string,
  contactName?: string | null,
  role?: string | null,
  contact_name_verified?: boolean,
  companyName?: string | null,
  context: { website?: string | null; email?: string | null } = {},
): string {
  if (!body.trim()) return body;
  const lines = body.split("\n");
  const idx = lines.findIndex((line) => line.trim().length > 0);
  if (idx < 0) return body;

  const match = lines[idx].match(GREETING_LINE_RE);
  if (!match) return body;
  const [, indent, , , rest] = match;
  const restTrimmed = rest.trim();
  const commaAt = restTrimmed.indexOf(",");
  const namePart = (commaAt >= 0 ? restTrimmed.slice(0, commaAt) : restTrimmed).trim();
  const trailing = commaAt >= 0 ? restTrimmed.slice(commaAt + 1).trim() : "";

  // "Hi there," / "Hello again," / "Hello <Church> team," are already clean.
  if (/^(?:there|again|all)$/i.test(namePart) || isTeamGreetingName(namePart, context)) return body;
  if (!namePart && !restTrimmed) return body;
  if (!namePart && /\.$/.test(restTrimmed)) return body;

  // Any greeting name must survive the shared human-name rules. Scraped nav
  // text ("> 2 words"), a blacklisted word or the church's own name means the
  // whole line is rewritten to the verified safe greeting.
  const verdict = evaluateGreetingName({
    greetingName: namePart,
    contactName,
    companyName,
    role,
    verified: contact_name_verified,
    website: context.website ?? null,
    email: context.email ?? null,
  });
  // A short, clean, human name already in the greeting is left alone (the
  // Gatekeeper still checks whether it was verified). Pollution always wins.
  if (
    namePart &&
    verdict.ok &&
    isUsableContactName(namePart) &&
    contactFirstName(namePart) &&
    contact_name_verified === true
  ) {
    return body;
  }

  const greeting = safeGreeting({
    contactName,
    companyName,
    role,
    verified: contact_name_verified === true,
    website: context.website ?? null,
    email: context.email ?? null,
  }).replace(/,$/, "");
  lines[idx] = `${indent}${trailing ? `${greeting}, ${trailing}` : `${greeting},`}`;
  return lines.join("\n");
}

export function sanitizeId(raw: string, prefix = "doc"): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (cleaned && cleaned.length <= 100) {
    return `${prefix}_${cleaned}`.slice(0, 128);
  }
  // Fallback deterministic FNV-1a hex hash
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${prefix}_${(h >>> 0).toString(16)}`;
}

export function clampStr(value: string | null | undefined, maxLen: number): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

export function clampReqStr(value: string | null | undefined, maxLen: number, fallback = ""): string {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, maxLen);
}

// ---------------------------------------------------------------------------
// Google Sheets URL & Column Helpers
// ---------------------------------------------------------------------------

export function parseSheetUrl(input: string): { spreadsheetId: string; gid: string | null } {
  const value = input.trim();
  if (!value) throw new Error("Paste a Google Sheets URL.");
  const match = value.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (!match && /^[a-zA-Z0-9-_]{30,}$/.test(value)) {
    return { spreadsheetId: value, gid: null };
  }
  if (!match) throw new Error("That does not look like a Google Sheets URL.");
  const gidMatch = value.match(/[#&?]gid=(\d+)/);
  return { spreadsheetId: match[1], gid: gidMatch ? gidMatch[1] : null };
}

export function columnLetter(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Email Composition & RFC822 MIME Formatting
// ---------------------------------------------------------------------------

/**
 * Normalise a stored email body without destroying the owner's formatting.
 * Paragraph breaks, `**bold**`, `*italic*` and `- ` lists are the light Markdown
 * the send renderer understands, so they are kept as written and turned into
 * styled HTML at dispatch time.
 */
export function cleanEmailText(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/^\s*[•*]\s+/gm, "- ")
    .replace(/\{\{\s*[^{}\r\n]{1,100}\s*\}\}/g, "")
    .replace(/\[(your|insert|company|name|prospect_[^\]]*|user_[^\]]*)[^\]]*\]/gi, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +([,.;:!?])/g, "$1")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function validateEmail(subject: string, body: string): string | null {
  if (!subject || subject.trim().length < 3) return "Subject line is missing or too short.";
  if (subject.length > 120) return "Subject line is too long.";
  if (/\{\{[^}]+\}\}/.test(subject) || /\{\{[^}]+\}\}/.test(body)) {
    return "Draft contains an unresolved {{...}} placeholder tag.";
  }
  if (!body || body.trim().split(/\s+/).length < 15) return "Email body is too short.";
  if (body.trim().split(/\s+/).length > 400) return "Email body is too long for cold outreach.";
  if (/\[[^\]]{2,40}\]/.test(body)) return "Email still contains an unfilled placeholder.";
  return null;
}



export interface RawEmailInput {
  to: string;
  from: string;
  fromName: string;
  subject: string;
  body: string;
  rfcMessageId: string;
  inReplyTo?: string | null;
  references?: string | null;
  /** Absolute URL of the 1x1 open-tracking pixel. Omit to disable tracking pixel. */
  openPixelUrl?: string | null;
  /** True for Free Gmail / Starter cold outreach to send pure text/plain. */
  plainTextOnly?: boolean;
  /** Full HTML document from the signature template (pixel is appended here). */
  htmlBody?: string;
  /** Already-formatted plain-text twin from the signature template. */
  plainBody?: string;
}


export const PRODUCTION_APP_ORIGIN = "https://www.knowrevo.site";

/**
 * Resolve the public non-localhost origin for tracking pixels and links.
 * Never embeds localhost / 127.0.0.1 in an outbound email.
 */
export function resolveProductionAppUrl(origin?: string | null): string {
  const candidates = [
    origin,
    process.env.APP_URL,
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "",
  ];
  for (const raw of candidates) {
    const clean = String(raw ?? "").trim().replace(/\/$/, "");
    if (
      /^https?:\/\//i.test(clean) &&
      !/localhost|127\.0\.0\.1|0\.0\.0\.0/i.test(clean)
    ) {
      return clean;
    }
  }
  return PRODUCTION_APP_ORIGIN;
}

/**
 * The tracking pixel URL for one sent message.
 *
 * Path form: prefers the unique `trackingId` (UUID saved before send),
 * falling back to `messageId` for legacy sends. Never uses localhost.
 */
export function buildOpenPixelUrl(
  origin: string | null | undefined,
  params: { ownerId: string; messageId: string; trackingId?: string | null; leadId?: string | null },
): string {
  const base = resolveProductionAppUrl(origin);
  const token = (params.trackingId ?? params.messageId).trim();
  return `${base}/api/track/open/${encodeURIComponent(token)}`;
}

/**
 * Build the outbound RFC 2822 message.
 *
 * The MIME assembly (and the guarantee that no literal `[Label](url)` can reach
 * an inbox) lives in `formatOutboundEmailMime`, shared by every sender. Every
 * message carries BOTH a text/plain and a text/html part: a plain-only cold
 * email used to render the fallback instead of the clean hyperlink.
 */
export function buildRawEmail(input: RawEmailInput): string {
  return formatOutboundEmailMime(input);
}

export function encodeBase64Url(value: string): string {
  return b64url(new TextEncoder().encode(value));
}

/**
 * Deterministic RFC Message-ID derived only from the stored message id.
 * The same row always produces the same Message-ID across retries, so an
 * ambiguous send can be reconciled in Gmail with `rfc822msgid:` search and a
 * retry can never look like a brand-new message. (Previously embedded
 * Date.now(), which made reconciliation unreliable.)
 */
export function createRfcMessageId(messageId: string, senderEmail: string): string {
  const domain = (senderEmail.split("@")[1] || "outreach.local").trim().toLowerCase();
  const safeId = String(messageId ?? "").replace(/[^A-Za-z0-9._-]+/g, "-") || "message";
  return `<outreach.${safeId}@${domain}>`;
}

// ---------------------------------------------------------------------------
// Send Window & Rate Guards
// ---------------------------------------------------------------------------

export function getLocalSendParts(settings: Settings, nowMs = Date.now()) {
  const shifted = new Date(nowMs + settings.timezone_offset * 60_000);
  const day = shifted.getUTCDay() === 0 ? 7 : shifted.getUTCDay();
  const startOfLocalDayUtc =
    Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) -
    settings.timezone_offset * 60_000;
  return {
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    day,
    startOfLocalDayUtc,
  };
}

export interface WindowCheck {
  allowed: boolean;
  reason?: string;
  localTime: string;
}

export function checkSendWindow(settings: Settings, nowMs = Date.now()): WindowCheck {
  const { hour, minute, day } = getLocalSendParts(settings, nowMs);
  const localTime = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  const days = settings.send_days
    .split(",")
    .map((d) => Number(d.trim()))
    .filter((d) => d >= 1 && d <= 7);
  if (days.length && !days.includes(day)) {
    return {
      allowed: false,
      reason: `Today is outside the configured sending days (${settings.send_days}).`,
      localTime,
    };
  }
  if (hour < settings.send_window_start || hour >= settings.send_window_end) {
    return {
      allowed: false,
      reason: `Outside sending hours (${settings.send_window_start}:00-${settings.send_window_end}:00 local).`,
      localTime,
    };
  }
  return { allowed: true, localTime };
}

export function defaultCampaignConfig(settings: Settings): CampaignConfig {
  return {
    services: ["Website redesign"],
    target_industry: "any",
    objective: "Start a conversation about improving their digital presence",
    tone: "conversational and professional",
    min_score: settings.min_score,
    lead_count: 10,
    send_limit: settings.campaign_limit,
    interval_seconds: settings.interval_seconds,
    followup_days: [4, 9],
    auto_approve_initial: false,
    auto_approve_followups: false,
    require_approval: true,
    identity: "company",
    extra_instructions: "",
  };
}

// ---------------------------------------------------------------------------
// URL Guard & Analytics / Follow-up Pure Aggregators
// ---------------------------------------------------------------------------

const BLOCKED_HOSTS =
  /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/i;

export function isFetchableUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return false;
    return !BLOCKED_HOSTS.test(parsed.hostname);
  } catch {
    return false;
  }
}

export interface FollowupCandidate {
  lead: Lead;
  campaign: Campaign;
  config: CampaignConfig;
  step: number;
  daysSince: number;
}

import { isBounceOrDaemonMessage } from "./gmail-bounce";

export function isNonBounceReply(reply: Pick<Reply, "classification" | "from_email" | "subject" | "snippet" | "body">): boolean {
  if (String(reply.classification ?? "").toLowerCase() === "bounce") return false;
  return !isBounceOrDaemonMessage({
    from: reply.from_email,
    subject: reply.subject,
    snippet: reply.snippet,
    body: reply.body,
  });
}

export function findFollowupCandidatesFromData(input: {
  leads: Lead[];
  campaigns: Campaign[];
  messages: Message[];
  replies: Reply[];
  nowMs?: number;
  limit?: number;
}): FollowupCandidate[] {
  const nowMs = input.nowMs ?? Date.now();
  const limit = input.limit ?? 50;
  const campaignMap = new Map(input.campaigns.map((c) => [c.id, c]));
  const realReplies = input.replies.filter(isNonBounceReply);
  const replyLeadIds = new Set(realReplies.map((r) => r.lead_id).filter(Boolean) as string[]);

  const eligibleLeads = input.leads
    .filter((l) => (l.status === "sent" || l.status === "followup_pending") && Boolean(l.last_contacted_at))
    .sort((a, b) => (a.last_contacted_at ?? "").localeCompare(b.last_contacted_at ?? ""));

  const out: FollowupCandidate[] = [];
  for (const lead of eligibleLeads) {
    if (!lead.campaign_id) continue;
    if (replyLeadIds.has(lead.id)) continue;
    const campaign = campaignMap.get(lead.campaign_id);
    if (!campaign || campaign.status === "paused" || campaign.status === "archived") continue;
    const config = campaign.config;
    const leadMessages = input.messages.filter((m) => m.lead_id === lead.id);
    const sentMessages = leadMessages
      .filter((m) => m.status === "sent")
      .sort((a, b) => (b.sent_at ?? "").localeCompare(a.sent_at ?? ""));
    const step = sentMessages.length;
    if (step === 0) continue;
    const gaps = config.followup_days?.length ? config.followup_days : [4, 9];
    if (step > gaps.length) continue;
    const hasPending = leadMessages.some(
      (m) => m.status === "pending_approval" || m.status === "approved" || m.status === "sending",
    );
    if (hasPending) continue;
    const lastSentAt = sentMessages[0]?.sent_at;
    if (!lastSentAt) continue;
    const days = (nowMs - new Date(lastSentAt).getTime()) / 86_400_000;
    const gap = gaps[step - 1] ?? gaps[gaps.length - 1];
    if (days >= gap) {
      out.push({ lead, campaign, config, step: step + 1, daysSince: Math.floor(days) });
      if (out.length >= limit) break;
    }
  }
  return out;
}

const POSITIVE_CLASSES = new Set(["interested", "more_info", "pricing"]);

export function computeDashboardStats(input: {
  leads: Lead[];
  campaigns: Campaign[];
  messages: Message[];
  replies: Reply[];
  sendLogs: SendLog[];
  auditLogs: AuditLog[];
  opens?: EmailOpen[];
}) {
  const byStatus: Record<string, number> = {};
  for (const lead of input.leads) {
    byStatus[lead.status] = (byStatus[lead.status] ?? 0) + 1;
  }

  // One shared definition (lib/lead-counts): buckets partition all leads.
  const buckets = countLeadBuckets(input.leads);
  const researched = buckets.researched;
  const qualified = buckets.qualified;
  const disqualified = byStatus.disqualified ?? 0;

  const verifiedSent = input.messages.filter((m) => isVerifiedSent(m));
  const emails = {
    // Funnel "Drafted" is first-touch outreach only: follow-up and reply
    // rows are not new drafts entering the pipeline.
    generated: input.messages.filter((m) => isInitialOutreachMessage(m)).length,
    pending: input.messages.filter((m) => m.status === "pending_approval").length,
    // sent = every Gmail send (initial + follow-ups + replies): daily-cap basis.
    sent: verifiedSent.length,
    sentInitial: verifiedSent.filter((m) => isInitialOutreachMessage(m)).length,
    sentFollowups: verifiedSent.filter((m) => m.kind === "followup").length,
    sentReplies: verifiedSent.filter((m) => m.kind === "reply").length,
    failed: input.messages.filter((m) => m.status === "failed").length,
    held: input.messages.filter((m) => m.gatekeeper_status === "held" || m.gatekeeper_status === "blocked").length,
  };

  const realReplies = input.replies.filter(isNonBounceReply);
  const replyByType: Record<string, number> = {};
  let positive = 0;
  let positiveUnhandled = 0;
  for (const r of realReplies) {
    replyByType[r.classification] = (replyByType[r.classification] ?? 0) + 1;
    if (POSITIVE_CLASSES.has(r.classification)) {
      positive += 1;
      if (!r.handled) positiveUnhandled += 1;
    }
  }

  const followupsDue = findFollowupCandidatesFromData({
    leads: input.leads,
    campaigns: input.campaigns,
    messages: input.messages,
    replies: realReplies,
  }).length;

  const sendsMap = new Map<string, number>();
  const cutoff = Date.now() - 14 * 86_400_000;
  // Same definition as emails.sent (Gmail-confirmed messages) so the daily
  // series can never exceed the all-time total. Send logs also record
  // follow-ups and retries, which made "6 today" sit beside "4 sent in total".
  for (const m of input.messages) {
    if (!isVerifiedSent(m) || !m.sent_at) continue;
    const ts = new Date(m.sent_at).getTime();
    if (Number.isNaN(ts) || ts < cutoff) continue;
    const day = m.sent_at.slice(0, 10);
    sendsMap.set(day, (sendsMap.get(day) ?? 0) + 1);
  }
  const sends = Array.from(sendsMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, c]) => ({ day, c }));

  const campaigns = input.campaigns.slice(0, 12).map((c) => {
    const campLeads = input.leads.filter((l) => l.campaign_id === c.id);
    const campMsgs = input.messages.filter((m) => m.campaign_id === c.id);
    const campLeadIds = new Set(campLeads.map((l) => l.id));
    const campReplies = realReplies.filter((r) => r.lead_id && campLeadIds.has(r.lead_id));
    return {
      id: c.id,
      name: c.name,
      status: c.status,
      leads: campLeads.length,
      sent: campMsgs.filter((m) => isVerifiedSent(m) && isInitialOutreachMessage(m)).length,
      pending: campMsgs.filter((m) => m.status === "pending_approval").length,
      replies: campReplies.length,
    };
  });

  const activity = input.auditLogs.slice(0, 12).map((a) => ({
    action: a.action,
    entity: a.entity,
    created_at: a.created_at,
    detail: a.detail ? JSON.stringify(a.detail) : null,
  }));

  // Engagement from the same dataset as emails.sent: unique opens are
  // intersected with verified-sent ids and capped, so the open rate can
  // never exceed 100%; total opens (repeats included) stay separate.
  const engagement = summarizeOpens(
    verifiedSent.map((m) => m.id),
    emails.sent,
    input.opens ?? [],
  );

  return {
    engagement,
    leads: {
      total: input.leads.length,
      byStatus,
      researched,
      qualified,
      disqualified,
      // Same gate definition as Research/Leads (unverified + eligible
      // status), not status alone — dashboard said 284 vs Research 304.
      needsContact: countEmailGate(input.leads).needsContact,
    },
    emails,
    replies: {
      total: realReplies.length,
      positive,
      positiveUnhandled,
      byType: replyByType,
    },
    followupsDue,
    sends,
    campaigns,
    // The list above is capped for display; totals must cover every campaign.
    campaignTotals: {
      total: input.campaigns.length,
      active: input.campaigns.filter((c) => c.status === "running").length,
    },
    activity,
  };
}

export function computeAnalyticsMetrics(input: {
  leads: Lead[];
  campaigns: Campaign[];
  messages: Message[];
  replies: Reply[];
}) {
  const realReplies = input.replies.filter(isNonBounceReply);
  const buckets = countLeadBuckets(input.leads);
  // Funnel stages count distinct leads, never messages/replies: one lead
  // with three sends and two replies is still one contacted, replied lead.
  const contactedLeadIds = new Set(
    input.messages
      .filter((m) => isVerifiedSent(m) && isInitialOutreachMessage(m) && m.lead_id)
      .map((m) => m.lead_id),
  );
  const repliedLeadIds = new Set(realReplies.map((r) => r.lead_id).filter(Boolean) as string[]);
  const funnel: Record<string, number> = {
    researched: buckets.researched,
    qualified: buckets.qualified,
    contacted: contactedLeadIds.size,
    replied: repliedLeadIds.size,
    converted: input.leads.filter((l) => l.status === "converted").length,
  };

  const replyTypes: Record<string, number> = {};
  let positive = 0;
  for (const r of realReplies) {
    replyTypes[r.classification] = (replyTypes[r.classification] ?? 0) + 1;
    if (POSITIVE_CLASSES.has(r.classification)) positive += 1;
  }

  const delivery = {
    sent: input.messages.filter((m) => isVerifiedSent(m)).length,
    sentInitial: input.messages.filter((m) => isVerifiedSent(m) && isInitialOutreachMessage(m)).length,
    sentFollowups: input.messages.filter((m) => isVerifiedSent(m) && m.kind === "followup").length,
    sentReplies: input.messages.filter((m) => isVerifiedSent(m) && m.kind === "reply").length,
    failed: input.messages.filter((m) => m.status === "failed").length,
    pending: input.messages.filter((m) => m.status === "pending_approval").length,
  };

  const sendsByDayMap = new Map<string, number>();
  for (const m of input.messages) {
    if (!isVerifiedSent(m) || !m.sent_at) continue;
    const day = m.sent_at.slice(0, 10);
    sendsByDayMap.set(day, (sendsByDayMap.get(day) ?? 0) + 1);
  }
  const sendsByDay = Array.from(sendsByDayMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, c]) => ({ day, c }));

  const replyLeadIds = new Set(realReplies.map((r) => r.lead_id).filter(Boolean) as string[]);
  const sentLeadIds = contactedLeadIds;

  const campaigns = input.campaigns.map((c) => {
    const campLeads = input.leads.filter((l) => l.campaign_id === c.id);
    const campLeadIds = new Set(campLeads.map((l) => l.id));
    const campMsgs = input.messages.filter((m) => m.campaign_id === c.id && isVerifiedSent(m) && isInitialOutreachMessage(m));
    const campReplies = realReplies.filter((r) => r.lead_id && campLeadIds.has(r.lead_id));
    return {
      id: c.id,
      name: c.name,
      status: c.status,
      leads: campLeads.length,
      sent: campMsgs.length,
      // Distinct replied leads, so reply rate can never exceed 100%.
      replies: new Set(campReplies.map((r) => r.lead_id)).size,
      positive: new Set(
        campReplies.filter((r) => POSITIVE_CLASSES.has(r.classification)).map((r) => r.lead_id),
      ).size,
    };
  });

  const industryMap = new Map<string, { leads: number; contacted: number; replied: number }>();
  for (const l of input.leads) {
    const key = l.industry?.trim() || "Unspecified";
    const row = industryMap.get(key) ?? { leads: 0, contacted: 0, replied: 0 };
    row.leads += 1;
    if (sentLeadIds.has(l.id)) row.contacted += 1;
    if (replyLeadIds.has(l.id)) row.replied += 1;
    industryMap.set(key, row);
  }
  const industries = Array.from(industryMap.entries())
    .map(([industry, counts]) => ({ industry, ...counts }))
    .sort((a, b) => b.leads - a.leads)
    .slice(0, 15);

  const angleMap = new Map<string, { sent: number; replied: number }>();
  const angleLeadSeen = new Set<string>();
  for (const m of input.messages) {
    if (!isVerifiedSent(m) || !m.angle || !isInitialOutreachMessage(m)) continue;
    const row = angleMap.get(m.angle) ?? { sent: 0, replied: 0 };
    row.sent += 1;
    const key = `${m.angle}:${m.lead_id}`;
    if (m.lead_id && replyLeadIds.has(m.lead_id) && !angleLeadSeen.has(key)) {
      angleLeadSeen.add(key);
      row.replied += 1;
    }
    angleMap.set(m.angle, row);
  }
  const angles = Array.from(angleMap.entries())
    .map(([angle, counts]) => ({ angle, ...counts }))
    .sort((a, b) => b.sent - a.sent)
    .slice(0, 15);

  const replyRate = Math.round(cappedRate(repliedLeadIds.size, contactedLeadIds.size));

  return {
    funnel,
    sendsByDay,
    replyTypes,
    campaigns,
    industries,
    angles,
    delivery,
    totals: {
      leads: input.leads.length,
      campaigns: input.campaigns.length,
      replies: realReplies.length,
      replyRate,
      positive,
    },
  };
}
