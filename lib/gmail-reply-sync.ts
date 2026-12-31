/**
 * Server-side Gmail reply sync.
 *
 * Reads recent inbox messages using either the active workspace OAuth token or
 * the encrypted server-side Google refresh token (`google_connections`).
 *
 * - Strictly excludes bounce / NDR / daemon messages via `isBounceOrDaemonMessage`
 *   (routing them to bounce reconciliation instead of reply alerts).
 * - Matches genuine human replies by `thread_id` OR sender email against active
 *   leads.
 * - Immediately cancels any queued/scheduled/draft/approved follow-ups for that
 *   lead & thread, updates lead status, stores the reply, and records an
 *   `email_replied` alert event.
 */

import { fromB64url, randomId } from "./crypto";
import { normalizeEmail } from "./columns";
import { isBounceOrDaemonMessage } from "./gmail-bounce";
import { sanitizeId, clampReqStr, clampStr } from "./outreach-utils";
import { supabaseServer } from "./supabase-server";
import type { DetectedBounceNoticeInput } from "./scheduler-server";
import { fallbackSuggestedReply, generateSuggestedReplyServer, type GeneratedSuggestedReply } from "./suggested-reply";
import { getSupabaseSettingsServer } from "./supabase-server";
import { classifyReplyContext } from "./reply-context";
import type { Lead, Message } from "./types";

const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";
const GMAIL_TIMEOUT_MS = 18_000;
const SYNC_THROTTLE_MS = 60_000;

const lastReplySyncAt = new Map<string, number>();

type Row = Record<string, unknown>;

interface GmailPart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPart[];
}

interface GmailFullMessage {
  id: string;
  threadId: string;
  snippet?: string;
  internalDate?: string;
  labelIds?: string[];
  payload?: {
    mimeType?: string;
    headers?: { name: string; value: string }[];
    body?: { data?: string };
    parts?: GmailPart[];
  };
}

export interface ReplySyncLead {
  id: string;
  business: string | null;
  contact_name: string | null;
  contact_name_verified?: boolean;
  contact_name_evidence?: { quote?: string } | null;
  email: string | null;
  email_norm: string | null;
  status: string;
}

export interface ReplySyncMessage {
  id: string;
  lead_id: string;
  kind: string;
  status: string;
  thread_id: string | null;
  subject: string | null;
}

export interface ReplySyncDeps {
  loadAccessToken: (ownerId: string) => Promise<string | null>;
  gmailGet: <T>(token: string, path: string) => Promise<T | null>;
  loadOwnerEmail: (ownerId: string, token: string) => Promise<string | null>;
  loadLeads: (ownerId: string) => Promise<ReplySyncLead[]>;
  loadMessages: (ownerId: string) => Promise<ReplySyncMessage[]>;
  loadExistingReplyGmailIds: (ownerId: string) => Promise<Set<string>>;
  loadDismissedReplyIds: (ownerId: string) => Promise<Set<string>>;
  insertReply: (ownerId: string, row: Record<string, unknown>) => Promise<void>;
  cancelFollowups: (ownerId: string, leadId: string, messageIds: string[], reason: string, nowIso: string) => Promise<number>;
  stopScheduledFollowUps?: (
    ownerId: string,
    leadId: string,
    threadId: string | null,
    status: "stopped_replied" | "cancelled",
    reason: string,
    nowIso: string,
  ) => Promise<number>;
  updateLeadStatus: (ownerId: string, leadId: string, status: string, nowIso: string) => Promise<void>;
  upsertSuppression?: (ownerId: string, email: string, reason: string, nowIso: string) => Promise<void>;
  insertAuditLog: (ownerId: string, row: Record<string, unknown>) => Promise<void>;
  reconcileBounces: (ownerId: string, token: string, bounces: DetectedBounceNoticeInput[]) => Promise<void>;
  generateSuggestedReply?: (input: {
    ownerId: string;
    replyText: string;
    subject?: string | null;
    classification: string;
    lead: ReplySyncLead;
  }) => Promise<GeneratedSuggestedReply>;
  nowMs?: () => number;
}

let testReplySyncDeps: Partial<ReplySyncDeps> | null = null;

export function __configureReplySyncDepsForTests(deps: Partial<ReplySyncDeps> | null): void {
  testReplySyncDeps = deps;
  lastReplySyncAt.clear();
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function extractEmailAddress(header: string | undefined): string | null {
  if (!header) return null;
  const match = header.match(/[^\s<>]+@[^\s<>]+\.[a-z]{2,}/i);
  return match ? normalizeEmail(match[0]) : null;
}

function decodeGmailBody(payload?: GmailPart): string {
  if (!payload) return "";
  if (payload.mimeType === "text/plain" && payload.body?.data) {
    try {
      return new TextDecoder().decode(fromB64url(payload.body.data));
    } catch {
      return "";
    }
  }
  for (const part of payload.parts ?? []) {
    const plain = decodeGmailBody(part);
    if (plain) return plain;
  }
  if (payload.body?.data) {
    try {
      return new TextDecoder()
        .decode(fromB64url(payload.body.data))
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    } catch {
      return "";
    }
  }
  return "";
}

function headersMap(headers?: { name?: string; value?: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of headers ?? []) {
    const name = str(h.name).trim().toLowerCase();
    const value = str(h.value).trim();
    if (name && value) out[name] = value;
  }
  return out;
}

async function gmailGetJson<T>(token: string, path: string): Promise<T | null> {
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

export function classifyReplyFast(text: string): {
  classification: string;
  isOptOut: boolean;
} {
  const lower = text.toLowerCase();
  if (/\b(?:unsubscribe|remove me|stop emailing|take me off|opt out|do not contact|please stop)\b/.test(lower)) {
    return { classification: "unsubscribe", isOptOut: true };
  }
  // No-pitch contexts (out of office / auto-reply / job application) are
  // classified as what they are, never as interest, however warm the
  // automated wording sounds.
  const context = classifyReplyContext({ body: text });
  if (context) {
    return { classification: context.kind, isOptOut: false };
  }
  if (/\b(?:not interested|no thank|no thanks|we(?:'re| are) good|not at this time|pass for now)\b/.test(lower)) {
    return { classification: "not_interested", isOptOut: false };
  }
  if (/\b(?:price|pricing|cost|how much|rate|rates|budget|quote|estimate)\b/.test(lower)) {
    return { classification: "pricing", isOptOut: false };
  }
  if (/\b(?:interested|send it|love to see|take a look|sounds good|yes please|sure|happy to|let'?s talk|call me)\b/.test(lower)) {
    return { classification: "interested", isOptOut: false };
  }
  return { classification: "more_info", isOptOut: false };
}

function defaultDeps(): ReplySyncDeps {
  return {
    loadAccessToken: async (ownerId) => {
      const { loadGoogleAccessToken } = await import("./scheduler-server");
      return loadGoogleAccessToken(ownerId).catch(() => null);
    },
    gmailGet: gmailGetJson,
    loadOwnerEmail: async (ownerId, token) => {
      if (supabaseServer) {
        const { data } = await supabaseServer
          .from("google_connections")
          .select("email")
          .eq("owner_id", ownerId)
          .maybeSingle();
        const saved = str((data as Row | null)?.email).trim().toLowerCase();
        if (saved) return saved;
      }
      const profile = await gmailGetJson<{ emailAddress?: string }>(token, "/profile");
      return profile?.emailAddress ? profile.emailAddress.trim().toLowerCase() : null;
    },
    loadLeads: async (ownerId) => {
      if (!supabaseServer) return [];
      const { data } = await supabaseServer
        .from("leads")
        .select("id, business, contact_name, contact_name_verified, contact_name_evidence, email, email_norm, status")
        .eq("owner_id", ownerId)
        .limit(5000);
      return ((data ?? []) as Row[]).map((r) => ({
        id: str(r.id),
        business: r.business ? str(r.business) : null,
        contact_name: r.contact_name ? str(r.contact_name) : null,
        contact_name_verified: r.contact_name_verified === true,
        contact_name_evidence: (r.contact_name_evidence as { quote?: string } | null) ?? null,
        email: r.email ? str(r.email) : null,
        email_norm: r.email_norm ? str(r.email_norm) : null,
        status: str(r.status) || "new",
      }));
    },
    loadMessages: async (ownerId) => {
      if (!supabaseServer) return [];
      const { data } = await supabaseServer
        .from("messages")
        .select("id, lead_id, kind, status, thread_id, subject")
        .eq("owner_id", ownerId)
        .limit(5000);
      return ((data ?? []) as Row[]).map((r) => ({
        id: str(r.id),
        lead_id: str(r.lead_id),
        kind: str(r.kind) || "initial",
        status: str(r.status) || "draft",
        thread_id: r.thread_id ? str(r.thread_id) : null,
        subject: r.subject ? str(r.subject) : null,
      }));
    },
    loadExistingReplyGmailIds: async (ownerId) => {
      if (!supabaseServer) return new Set();
      const { data } = await supabaseServer
        .from("replies")
        .select("gmail_id")
        .eq("owner_id", ownerId)
        .limit(2000);
      return new Set(((data ?? []) as Row[]).map((r) => str(r.gmail_id)).filter(Boolean));
    },
    loadDismissedReplyIds: async (ownerId) => {
      if (!supabaseServer) return new Set();
      const { data } = await supabaseServer
        .from("audit_logs")
        .select("entity_id")
        .eq("owner_id", ownerId)
        .eq("action", "reply_deleted")
        .limit(1000);
      return new Set(((data ?? []) as Row[]).map((r) => str(r.entity_id)).filter(Boolean));
    },
    insertReply: async (_ownerId, row) => {
      if (!supabaseServer) return;
      await supabaseServer.from("replies").upsert(row as never, { onConflict: "id" });
    },
    cancelFollowups: async (ownerId, _leadId, messageIds, reason, nowIso) => {
      if (!supabaseServer || messageIds.length === 0) return 0;
      const { data } = await supabaseServer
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
        .in("id", messageIds)
        .select("id");
      return (data ?? []).length;
    },
    stopScheduledFollowUps: async (ownerId, leadId, threadId, status, reason, nowIso) => {
      if (!supabaseServer) return 0;
      let query = supabaseServer
        .from("scheduled_followups")
        .update({
          status,
          scheduled_for: null,
          processing_started_at: null,
          last_send_error: reason,
          updated_at: nowIso,
        } as never)
        .eq("owner_id", ownerId)
        .in("status", ["scheduled", "sending"]);
      query = threadId
        ? query.or(`lead_id.eq.${leadId},thread_id.eq.${threadId}`)
        : query.eq("lead_id", leadId);
      const { data } = await query.select("id");
      return (data ?? []).length;
    },
    updateLeadStatus: async (ownerId, leadId, status, nowIso) => {
      if (!supabaseServer) return;
      await supabaseServer
        .from("leads")
        .update({ status, updated_at: nowIso } as never)
        .eq("owner_id", ownerId)
        .eq("id", leadId);
    },
    insertAuditLog: async (ownerId, row) => {
      if (!supabaseServer) return;
      await supabaseServer.from("audit_logs").insert({ owner_id: ownerId, ...row } as never);
    },
    upsertSuppression: async (ownerId, email, reason, nowIso) => {
      if (!supabaseServer || !email) return;
      // Owner-scoped id: a bare sup_<email> id collides across owners and
      // the upsert would steal another account's suppression row.
      const supId = `sup_${ownerId.replace(/[^a-z0-9_-]/gi, "_").slice(0, 40)}_${email.replace(/[^a-z0-9_-]/g, "_").slice(0, 80)}`;
      await supabaseServer.from("suppressions").upsert(
        { id: supId, owner_id: ownerId, email, reason, updated_at: nowIso } as never,
        { onConflict: "id" },
      );
    },
    reconcileBounces: async (ownerId, token, bounces) => {
      if (bounces.length === 0) return;
      const { reconcileSentMessagesWithGmail } = await import("./scheduler-server");
      await reconcileSentMessagesWithGmail(ownerId, {
        gmailToken: token,
        detectedBounces: bounces,
        force: true,
      });
    },
    generateSuggestedReply: async ({ ownerId, replyText, subject, classification, lead }) => {
      const settings = await getSupabaseSettingsServer(ownerId).catch(() => null);
      return generateSuggestedReplyServer({
        ownerId,
        replyText,
        subject,
        classification,
        lead: {
          id: lead.id,
          business: lead.business,
          contact_name: lead.contact_name,
          email: lead.email,
          email_norm: lead.email_norm,
          status: lead.status,
        } as Partial<Lead> & { id: string },
        settings,
        threadMessages: [] as Message[],
      });
    },
    nowMs: () => Date.now(),
  };
}

export interface ReplySyncResult {
  checked: number;
  newReplies: number;
  cancelledFollowups: number;
  bouncesDetected: number;
  throttled?: boolean;
  replyIds: string[];
}

export async function syncGmailRepliesForOwner(
  ownerId: string,
  options: { accessToken?: string | null; force?: boolean; maxResults?: number } = {},
): Promise<ReplySyncResult> {
  const deps: ReplySyncDeps = { ...defaultDeps(), ...(testReplySyncDeps ?? {}) };
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const bypassThrottle = Boolean(options.force || testReplySyncDeps);
  const prevAt = lastReplySyncAt.get(ownerId) ?? 0;
  if (!bypassThrottle && nowMs - prevAt < SYNC_THROTTLE_MS) {
    return { checked: 0, newReplies: 0, cancelledFollowups: 0, bouncesDetected: 0, throttled: true, replyIds: [] };
  }
  lastReplySyncAt.set(ownerId, nowMs);

  const token = options.accessToken?.trim() || (await deps.loadAccessToken(ownerId));
  if (!token) {
    return { checked: 0, newReplies: 0, cancelledFollowups: 0, bouncesDetected: 0, replyIds: [] };
  }

  const maxResults = Math.max(10, Math.min(options.maxResults ?? 25, 40));
  const list = await deps.gmailGet<{ messages?: { id: string; threadId?: string }[] }>(
    token,
    `/messages?q=${encodeURIComponent("in:inbox newer_than:21d")}&maxResults=${maxResults}`,
  );
  const inboxItems = list?.messages ?? [];
  if (inboxItems.length === 0) {
    return { checked: 0, newReplies: 0, cancelledFollowups: 0, bouncesDetected: 0, replyIds: [] };
  }

  const [leads, messages, existingIds, dismissedIds, ownerEmail] = await Promise.all([
    deps.loadLeads(ownerId),
    deps.loadMessages(ownerId),
    deps.loadExistingReplyGmailIds(ownerId),
    deps.loadDismissedReplyIds(ownerId),
    deps.loadOwnerEmail(ownerId, token).catch(() => null),
  ]);

  const seen = new Set<string>([...existingIds, ...dismissedIds]);
  const leadMap = new Map(leads.map((l) => [l.id, l]));
  const leadByEmail = new Map<string, ReplySyncLead>();
  for (const lead of leads) {
    const email = (lead.email_norm || lead.email || "").trim().toLowerCase();
    if (email) leadByEmail.set(email, lead);
  }
  const leadByThread = new Map<string, ReplySyncLead>();
  for (const msg of messages) {
    if (msg.thread_id && msg.kind !== "reply" && (msg.status === "sent" || msg.status === "sending")) {
      const lead = leadMap.get(msg.lead_id);
      if (lead) leadByThread.set(msg.thread_id, lead);
    }
  }

  const detectedBounces: DetectedBounceNoticeInput[] = [];
  const replyIds: string[] = [];
  let checked = 0;
  let newReplies = 0;
  let cancelledFollowups = 0;

  for (const item of inboxItems) {
    if (!item.id || seen.has(item.id)) continue;
    checked += 1;

    const full = await deps.gmailGet<GmailFullMessage>(
      token,
      `/messages/${encodeURIComponent(item.id)}?format=full`,
    );
    if (!full) continue;

    const headers = headersMap(full.payload?.headers);
    const fromEmail = extractEmailAddress(headers.from);
    const bodyText = decodeGmailBody(full.payload);

    // Skip our own outbound messages that might appear in inbox/threads.
    if (ownerEmail && fromEmail && fromEmail === ownerEmail) {
      seen.add(item.id);
      continue;
    }

    // Strict bounce filter: NEVER treat bounces/NDRs as human replies or alerts.
    if (
      isBounceOrDaemonMessage({
        from: headers.from ?? fromEmail,
        subject: headers.subject,
        snippet: full.snippet ?? "",
        body: bodyText,
        headers,
      })
    ) {
      detectedBounces.push({
        gmailId: full.id,
        threadId: full.threadId ?? null,
        from: headers.from ?? fromEmail ?? null,
        subject: headers.subject ?? null,
        snippet: full.snippet ?? null,
        body: bodyText || null,
        headers,
      });
      seen.add(item.id);
      continue;
    }

    const matchedLead =
      (fromEmail ? leadByEmail.get(fromEmail) : undefined) ??
      (full.threadId ? leadByThread.get(full.threadId) : undefined);
    if (!matchedLead) continue;

    const nowIso = new Date(nowMs).toISOString();
    const receivedAt = new Date(Number(full.internalDate) || nowMs).toISOString();
    const replyId = sanitizeId(full.id, "rep");
    const snippet = (full.snippet ?? bodyText ?? "").replace(/\s+/g, " ").trim().slice(0, 1000);
    const fast = classifyReplyFast(`${headers.subject ?? ""}\n${bodyText || snippet}`);
    const isOptOut = fast.isOptOut;
    // Suggested reply is generated NOW (AI with provider failover, then a
    // deterministic fallback). Previously draft_reply was inserted null and,
    // because the row then counted as already-synced, no suggestion ever
    // appeared in Conversations. In tests without an injected generator we
    // use the pure fallback so no provider is called.
    let generated: GeneratedSuggestedReply;
    try {
      generated = deps.generateSuggestedReply && !(testReplySyncDeps && !testReplySyncDeps.generateSuggestedReply)
        ? await deps.generateSuggestedReply({
            ownerId,
            replyText: bodyText || snippet,
            subject: headers.subject ?? null,
            classification: fast.classification,
            lead: matchedLead,
          })
        : {
            suggestedReply: fallbackSuggestedReply({
              classification: fast.classification,
              subject: headers.subject ?? null,
              body: bodyText || snippet,
              business: matchedLead.business,
              contactName: matchedLead.contact_name,
              contactNameVerified: matchedLead.contact_name_verified === true && Boolean(matchedLead.contact_name_evidence?.quote?.trim()),
            }),
            classification: fast.classification,
            summary: null,
            recommendedAction: null,
            source: "fallback" as const,
          };
    } catch {
      generated = {
        suggestedReply: fallbackSuggestedReply({
          classification: fast.classification,
          subject: headers.subject ?? null,
          body: bodyText || snippet,
          business: matchedLead.business,
          contactName: matchedLead.contact_name,
              contactNameVerified: matchedLead.contact_name_verified === true && Boolean(matchedLead.contact_name_evidence?.quote?.trim()),
        }),
        classification: fast.classification,
        summary: null,
        recommendedAction: null,
        source: "fallback",
      };
    }
    const classification = generated.classification || fast.classification;
    // Stop/suppress on the FINAL classification: an AI-classified
    // unsubscribe/not-interested previously got no suppression (only the
    // fast regex set isOptOut), so a future campaign could re-email them.
    const finalClass = classification.toLowerCase();
    const isNotInterested = finalClass === "not_interested" || fast.classification === "not_interested";
    const stopPermanently = isOptOut || finalClass === "unsubscribe" || isNotInterested;

    await deps.insertReply(ownerId, {
      id: replyId,
      owner_id: ownerId,
      lead_id: matchedLead.id,
      thread_id: clampStr(full.threadId, 200),
      gmail_id: clampReqStr(full.id, 200, replyId),
      from_email: clampStr(fromEmail ?? matchedLead.email, 320),
      subject: clampStr(headers.subject ?? "", 300),
      snippet,
      body: clampStr(bodyText || snippet, 16000),
      received_at: receivedAt,
      classification,
      summary: generated.summary || snippet.slice(0, 240) || "Prospect replied.",
      recommended_action:
        generated.recommendedAction ||
        (isOptOut ? "Unsubscribe and keep stopped." : "Review and answer in Conversations."),
      draft_reply: generated.suggestedReply || null,
      handled: false,
      created_at: nowIso,
      updated_at: nowIso,
    });

    // Immediately cancel ALL unsent follow-ups for this lead / thread.
    const cancellableIds = messages
      .filter(
        (m) =>
          (m.lead_id === matchedLead.id || (full.threadId && m.thread_id === full.threadId)) &&
          m.kind === "followup" &&
          (m.status === "draft" ||
            m.status === "pending_approval" ||
            m.status === "approved" ||
            m.status === "scheduled" ||
            m.status === "sending"),
      )
      .map((m) => m.id);

    if (cancellableIds.length > 0) {
      cancelledFollowups += await deps.cancelFollowups(
        ownerId,
        matchedLead.id,
        cancellableIds,
        "Stopped automatically — prospect replied",
        nowIso,
      );
      for (const m of messages) {
        if (cancellableIds.includes(m.id)) m.status = "cancelled";
      }
    }

    if (deps.stopScheduledFollowUps) {
      cancelledFollowups += await deps.stopScheduledFollowUps(
        ownerId,
        matchedLead.id,
        full.threadId ?? null,
        stopPermanently ? "cancelled" : "stopped_replied",
        isOptOut || finalClass === "unsubscribe"
          ? "Stopped automatically — prospect opted out"
          : isNotInterested
            ? "Stopped automatically — prospect not interested"
            : "Stopped automatically — prospect replied",
        nowIso,
      ).catch(() => 0);
    }

    if (stopPermanently && deps.upsertSuppression) {
      const addr = (fromEmail || matchedLead.email_norm || matchedLead.email || "").trim().toLowerCase();
      if (addr) {
        await deps.upsertSuppression(
          ownerId,
          addr,
          isNotInterested && !isOptOut ? "Replied not interested — do not contact again" : "Opted out by reply",
          nowIso,
        ).catch(() => undefined);
      }
    }
    const nextStatus = isOptOut || finalClass === "unsubscribe" ? "unsubscribed" : "replied";
    await deps.updateLeadStatus(ownerId, matchedLead.id, nextStatus, nowIso);
    matchedLead.status = nextStatus;

    const prospectName =
      matchedLead.business?.trim() ||
      matchedLead.contact_name?.trim() ||
      fromEmail ||
      "Prospect";

    await deps.insertAuditLog(ownerId, {
      id: randomId("aud"),
      action: "email_replied",
      entity: "reply",
      entity_id: replyId,
      detail: {
        reply_id: replyId,
        lead_id: matchedLead.id,
        thread_id: full.threadId ?? null,
        from_email: fromEmail ?? matchedLead.email,
        prospect_name: prospectName,
        subject: headers.subject ?? "(no subject)",
        snippet: snippet.slice(0, 180),
        received_at: receivedAt,
      },
      created_at: nowIso,
    });

    seen.add(full.id);
    replyIds.push(replyId);
    newReplies += 1;
  }

  if (detectedBounces.length > 0) {
    await deps.reconcileBounces(ownerId, token, detectedBounces).catch(() => undefined);
  }

  return {
    checked,
    newReplies,
    cancelledFollowups,
    bouncesDetected: detectedBounces.length,
    replyIds,
  };
}
