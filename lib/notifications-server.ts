/**
 * Slim user-facing alert feed (`email_opened` + `email_replied`).
 *
 * Reads BOTH persisted `audit_logs` alert events AND directly derives recent
 * opens from `public.messages` (`opened_at` / `last_opened_at` in last 7 days)
 * + genuine non-bounce replies from `public.replies` (`received_at` in last 7 days).
 *
 * Queries use explicit slim column lists only (never `SELECT *` on HTML or
 * research blobs) to protect Vercel Fast Origin Transfer.
 */

import { isBounceOrDaemonMessage } from "./gmail-bounce";
import { supabaseServer } from "./supabase-server";

export type UserAlertType = "email_opened" | "email_replied";

export interface UserAlertItem {
  id: string;
  type: UserAlertType;
  prospectName: string;
  subject: string;
  snippet: string | null;
  openCount: number;
  leadId: string | null;
  messageId: string | null;
  replyId: string | null;
  href: string;
  timestamp: string;
  read: boolean;
}

export interface AlertsReadState {
  lastReadAt: string | null;
  readIds: string[];
}

export interface AlertsFeedPayload {
  alerts: UserAlertItem[];
  unreadCount: number;
  lastReadAt: string | null;
  latestOpenAt: string;
  latestReplyAt: string;
}

export interface AlertMessageRow {
  id: string;
  lead_id: string | null;
  subject: string | null;
  opened_at: string | null;
  last_opened_at?: string | null;
  open_count?: number | null;
}

export interface AlertReplyRow {
  id: string;
  lead_id: string | null;
  thread_id?: string | null;
  from_email: string | null;
  subject: string | null;
  snippet: string | null;
  received_at: string | null;
  classification?: string | null;
  handled?: boolean;
}

export interface AlertLeadRow {
  id: string;
  business: string | null;
  contact_name: string | null;
  email: string | null;
}

export interface AlertAuditRow {
  id: string;
  action: string;
  entity_id: string;
  detail: Record<string, unknown> | null;
  created_at: string;
}

const SEVEN_DAYS_MS = 7 * 86_400_000;
type Row = Record<string, unknown>;

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function readStateDocId(ownerId: string): string {
  return `system_alerts_read_${ownerId}`;
}

function displayProspect(
  lead: AlertLeadRow | undefined,
  fallbackName?: string | null,
  fallbackEmail?: string | null,
): string {
  const b = lead?.business?.trim();
  const c = lead?.contact_name?.trim();
  if (b && c && c.toLowerCase() !== b.toLowerCase()) return `${c} (${b})`;
  if (b) return b;
  if (c) return c;
  if (fallbackName?.trim()) return fallbackName.trim();
  if (fallbackEmail?.trim()) return fallbackEmail.trim();
  if (lead?.email?.trim()) return lead.email.trim();
  return "Prospect";
}

export function buildUserAlerts(input: {
  messages: AlertMessageRow[];
  replies: AlertReplyRow[];
  leads: AlertLeadRow[];
  auditLogs?: AlertAuditRow[];
  readState?: AlertsReadState | null;
  nowMs?: number;
}): AlertsFeedPayload {
  const nowMs = input.nowMs ?? Date.now();
  const cutoffMs = nowMs - SEVEN_DAYS_MS;
  const leadMap = new Map(input.leads.map((l) => [l.id, l]));
  const lastReadAt = input.readState?.lastReadAt ?? null;
  const lastReadMs = lastReadAt ? Date.parse(lastReadAt) : Number.NaN;
  const readIdSet = new Set(input.readState?.readIds ?? []);

  const openByMsg = new Map<string, UserAlertItem>();
  const replyByKey = new Map<string, UserAlertItem>();

  const isWithinWindow = (isoStr: string | null | undefined): boolean => {
    if (!isoStr) return false;
    const ms = Date.parse(isoStr);
    return Number.isFinite(ms) && ms >= cutoffMs;
  };

  // 1. Persisted audit events (email_opened / email_replied)
  for (const log of input.auditLogs ?? []) {
    if (!isWithinWindow(log.created_at)) continue;
    const detail = (log.detail ?? {}) as Record<string, unknown>;
    if (log.action === "email_opened") {
      const messageId = str(detail.message_id) || str(log.entity_id);
      if (!messageId) continue;
      const leadId = detail.lead_id ? str(detail.lead_id) : null;
      const lead = leadId ? leadMap.get(leadId) : undefined;
      const ts = str(detail.opened_at) || log.created_at;
      const openCount = Math.max(1, Number(detail.open_count ?? 1) || 1);
      const existing = openByMsg.get(messageId);
      if (!existing || ts > existing.timestamp || openCount > existing.openCount) {
        openByMsg.set(messageId, {
          id: `open:${messageId}`,
          type: "email_opened",
          prospectName: displayProspect(lead, detail.prospect_name ? str(detail.prospect_name) : null),
          subject: str(detail.subject) || "(no subject)",
          snippet: null,
          openCount: Math.max(openCount, existing?.openCount ?? 1),
          leadId,
          messageId,
          replyId: null,
          href: "/sent",
          timestamp: existing && existing.timestamp > ts ? existing.timestamp : ts,
          read: false,
        });
      }
    } else if (log.action === "email_replied") {
      const replyId = str(detail.reply_id) || str(log.entity_id);
      if (!replyId) continue;
      const leadId = detail.lead_id ? str(detail.lead_id) : null;
      const lead = leadId ? leadMap.get(leadId) : undefined;
      const fromEmail = detail.from_email ? str(detail.from_email) : null;
      const ts = str(detail.received_at) || log.created_at;
      const snippet = detail.snippet ? str(detail.snippet) : null;
      const subject = str(detail.subject) || "(no subject)";
      if (isBounceOrDaemonMessage({ from: fromEmail, subject, snippet })) continue;
      replyByKey.set(replyId, {
        id: `reply:${replyId}`,
        type: "email_replied",
        prospectName: displayProspect(lead, detail.prospect_name ? str(detail.prospect_name) : null, fromEmail),
        subject,
        snippet,
        openCount: 1,
        leadId,
        messageId: null,
        replyId,
        href: "/conversations",
        timestamp: ts,
        read: false,
      });
    }
  }

  // 2. Directly derived opens from public.messages (`opened_at` / `last_opened_at`)
  for (const msg of input.messages) {
    const ts = msg.last_opened_at || msg.opened_at;
    if (!isWithinWindow(ts)) continue;
    const openCount = Math.max(1, Number(msg.open_count ?? 1) || 1);
    const lead = msg.lead_id ? leadMap.get(msg.lead_id) : undefined;
    const existing = openByMsg.get(msg.id);
    const bestTs = existing && existing.timestamp > ts! ? existing.timestamp : ts!;
    const bestCount = Math.max(openCount, existing?.openCount ?? 1);
    openByMsg.set(msg.id, {
      id: `open:${msg.id}`,
      type: "email_opened",
      prospectName: displayProspect(lead, existing?.prospectName),
      subject: msg.subject?.trim() || existing?.subject || "(no subject)",
      snippet: null,
      openCount: bestCount,
      leadId: msg.lead_id ?? existing?.leadId ?? null,
      messageId: msg.id,
      replyId: null,
      href: "/sent",
      timestamp: bestTs,
      read: false,
    });
  }

  // 3. Directly derived genuine non-bounce replies from public.replies
  for (const reply of input.replies) {
    if (!isWithinWindow(reply.received_at)) continue;
    if (String(reply.classification ?? "").toLowerCase() === "bounce") continue;
    if (
      isBounceOrDaemonMessage({
        from: reply.from_email,
        subject: reply.subject,
        snippet: reply.snippet,
      })
    ) {
      continue;
    }
    const lead = reply.lead_id ? leadMap.get(reply.lead_id) : undefined;
    const ts = reply.received_at!;
    replyByKey.set(reply.id, {
      id: `reply:${reply.id}`,
      type: "email_replied",
      prospectName: displayProspect(lead, null, reply.from_email),
      subject: reply.subject?.trim() || "(no subject)",
      snippet: reply.snippet ? reply.snippet.replace(/\s+/g, " ").trim().slice(0, 140) : null,
      openCount: 1,
      leadId: reply.lead_id ?? null,
      messageId: null,
      replyId: reply.id,
      href: "/conversations",
      timestamp: ts,
      read: false,
    });
  }

  const combined = [...openByMsg.values(), ...replyByKey.values()]
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    .slice(0, 40)
    .map((item) => {
      const itemMs = Date.parse(item.timestamp);
      const readByCutoff = Number.isFinite(lastReadMs) && Number.isFinite(itemMs) && itemMs <= lastReadMs;
      const readById = readIdSet.has(item.id);
      const readByHandled =
        item.type === "email_replied" &&
        Boolean(input.replies.find((r) => r.id === item.replyId)?.handled);
      return {
        ...item,
        read: readByCutoff || readById || readByHandled,
      };
    });

  let latestOpenAt = "";
  let latestReplyAt = "";
  let unreadCount = 0;
  for (const alert of combined) {
    if (!alert.read) unreadCount += 1;
    if (alert.type === "email_opened" && alert.timestamp > latestOpenAt) latestOpenAt = alert.timestamp;
    if (alert.type === "email_replied" && alert.timestamp > latestReplyAt) latestReplyAt = alert.timestamp;
  }

  return {
    alerts: combined,
    unreadCount,
    lastReadAt,
    latestOpenAt,
    latestReplyAt,
  };
}

export async function getAlertsReadState(ownerId: string): Promise<AlertsReadState> {
  if (!supabaseServer || !ownerId) return { lastReadAt: null, readIds: [] };
  try {
    const { data } = await supabaseServer
      .from("knowledge")
      .select("content")
      .eq("id", readStateDocId(ownerId))
      .eq("owner_id", ownerId)
      .maybeSingle();
    const raw = (data as { content?: string } | null)?.content;
    if (!raw) return { lastReadAt: null, readIds: [] };
    const parsed = JSON.parse(raw) as Partial<AlertsReadState>;
    return {
      lastReadAt: typeof parsed.lastReadAt === "string" ? parsed.lastReadAt : null,
      readIds: Array.isArray(parsed.readIds) ? parsed.readIds.map(String).slice(-100) : [],
    };
  } catch {
    return { lastReadAt: null, readIds: [] };
  }
}

export async function saveAlertsReadState(ownerId: string, state: AlertsReadState): Promise<AlertsReadState> {
  const safe: AlertsReadState = {
    lastReadAt: state.lastReadAt ?? null,
    readIds: Array.from(new Set(state.readIds)).slice(-100),
  };
  if (!supabaseServer || !ownerId) return safe;
  try {
    await supabaseServer.from("knowledge").upsert(
      {
        id: readStateDocId(ownerId),
        owner_id: ownerId,
        category: "system_alerts_read",
        title: "Notification Read State",
        content: JSON.stringify(safe),
        sort: 998,
        is_master: false,
        updated_at: new Date().toISOString(),
      } as never,
      { onConflict: "id" },
    );
  } catch {
    /* non-blocking */
  }
  return safe;
}

export async function loadUserAlerts(ownerId: string): Promise<AlertsFeedPayload> {
  if (!supabaseServer || !ownerId) {
    return { alerts: [], unreadCount: 0, lastReadAt: null, latestOpenAt: "", latestReplyAt: "" };
  }
  const sinceIso = new Date(Date.now() - SEVEN_DAYS_MS).toISOString();

  const [messagesRes, repliesRes, auditRes, readState] = await Promise.all([
    supabaseServer
      .from("messages")
      .select("id, lead_id, subject, opened_at, last_opened_at, open_count")
      .eq("owner_id", ownerId)
      .not("opened_at", "is", null)
      .order("opened_at", { ascending: false })
      .limit(80),
    supabaseServer
      .from("replies")
      .select("id, lead_id, thread_id, from_email, subject, snippet, received_at, classification, handled")
      .eq("owner_id", ownerId)
      .gte("received_at", sinceIso)
      .order("received_at", { ascending: false })
      .limit(80),
    supabaseServer
      .from("audit_logs")
      .select("id, action, entity_id, detail, created_at")
      .eq("owner_id", ownerId)
      .in("action", ["email_opened", "email_replied"])
      .gte("created_at", sinceIso)
      .order("created_at", { ascending: false })
      .limit(80),
    getAlertsReadState(ownerId),
  ]);

  const messages = ((messagesRes.data ?? []) as Row[]).map((r) => ({
    id: str(r.id),
    lead_id: r.lead_id ? str(r.lead_id) : null,
    subject: r.subject ? str(r.subject) : null,
    opened_at: r.opened_at ? str(r.opened_at) : null,
    last_opened_at: r.last_opened_at ? str(r.last_opened_at) : null,
    open_count: Number.isFinite(Number(r.open_count)) ? Number(r.open_count) : 0,
  }));

  const replies = ((repliesRes.data ?? []) as Row[]).map((r) => ({
    id: str(r.id),
    lead_id: r.lead_id ? str(r.lead_id) : null,
    thread_id: r.thread_id ? str(r.thread_id) : null,
    from_email: r.from_email ? str(r.from_email) : null,
    subject: r.subject ? str(r.subject) : null,
    snippet: r.snippet ? str(r.snippet) : null,
    received_at: r.received_at ? str(r.received_at) : null,
    classification: r.classification ? str(r.classification) : null,
    handled: Boolean(r.handled),
  }));

  const auditLogs = ((auditRes.data ?? []) as Row[]).map((r) => ({
    id: str(r.id),
    action: str(r.action),
    entity_id: str(r.entity_id),
    detail: (r.detail as Record<string, unknown> | null) ?? null,
    created_at: str(r.created_at),
  }));

  const leadIds = Array.from(
    new Set(
      [
        ...messages.map((m) => m.lead_id),
        ...replies.map((r) => r.lead_id),
        ...auditLogs.map((a) => (a.detail?.lead_id ? str(a.detail.lead_id) : null)),
      ].filter((id): id is string => Boolean(id)),
    ),
  );

  let leads: AlertLeadRow[] = [];
  if (leadIds.length > 0) {
    const { data: leadData } = await supabaseServer
      .from("leads")
      .select("id, business, contact_name, email")
      .eq("owner_id", ownerId)
      .in("id", leadIds.slice(0, 200));
    leads = ((leadData ?? []) as Row[]).map((r) => ({
      id: str(r.id),
      business: r.business ? str(r.business) : null,
      contact_name: r.contact_name ? str(r.contact_name) : null,
      email: r.email ? str(r.email) : null,
    }));
  }

  return buildUserAlerts({
    messages,
    replies,
    leads,
    auditLogs,
    readState,
  });
}
