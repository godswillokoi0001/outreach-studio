/**
 * Open-tracking persistence.
 *
 * The pixel is public, so everything here is deliberately narrow: one row is
 * looked up with an explicit column list (never `select('*')`, which would pull
 * the whole stored body on every image load) and a valid open writes exactly
 * the open counters on that row plus an `email_opened` alert event.
 *
 * `opened_at` is coalesced (the first real open survives), `last_opened_at`
 * moves on every valid open, and `open_count` increments atomically.
 */

import { supabaseServer } from "./supabase-server";
import {
  getActiveOwnerFingerprints,
  getActiveSenderIpHashes,
  isDuplicateOpen,
  recordActiveOwnerFingerprint,
  recordActiveSenderIpHash,
  SENDER_IP_TTL_MS,
  type OwnerFingerprint,
} from "./tracking-guard";

export interface TrackedMessage {
  id: string;
  owner_id: string;
  lead_id: string | null;
  subject: string | null;
  sent_at: string | null;
  sender_ip_hash: string | null;
  opened_at: string | null;
  last_opened_at?: string | null;
  open_count: number;
}

type Row = Record<string, unknown>;

export interface OpenTrackingDeps {
  findMessage: (input: {
    trackingId?: string | null;
    ownerId?: string | null;
    messageId?: string | null;
  }) => Promise<TrackedMessage | null>;
  recordOpen: (message: TrackedMessage, userAgent: string | null) => Promise<boolean>;
  resolveCookieOwnerId?: (cookies: { name: string; value: string }[]) => Promise<string | null>;
  loadSenderIpHashes?: (ownerId: string) => Promise<string[]>;
  loadOwnerFingerprints?: (ownerId: string) => Promise<OwnerFingerprint[]>;
}

let testDeps: Partial<OpenTrackingDeps> | null = null;

export function __configureOpenTrackingDepsForTests(deps: Partial<OpenTrackingDeps> | null): void {
  testDeps = deps;
}

const persistedIpWrittenAt = new Map<string, number>();

function senderIpDocId(ownerId: string): string {
  return `system_sender_ips_${ownerId}`;
}

/**
 * Persist an owner's active hashed IP in existing `knowledge` JSON storage
 * (24h TTL, max 10 recent entries) — no new database columns needed.
 */
export async function persistActiveSenderIpHash(
  ownerId: string,
  ipHash: string | null | undefined,
  uaHash?: string | null,
): Promise<void> {
  if (!ownerId || !ipHash) return;
  const nowMs = Date.now();
  recordActiveSenderIpHash(ownerId, ipHash, nowMs);
  recordActiveOwnerFingerprint(ownerId, ipHash, uaHash ?? null, nowMs);

  const throttleKey = `${ownerId}:${ipHash}:${uaHash ?? ""}`;
  const lastWritten = persistedIpWrittenAt.get(throttleKey) ?? 0;
  if (nowMs - lastWritten < 60 * 60 * 1000) return;
  persistedIpWrittenAt.set(throttleKey, nowMs);

  if (!supabaseServer) return;
  try {
    const { data } = await supabaseServer
      .from("knowledge")
      .select("content")
      .eq("id", senderIpDocId(ownerId))
      .eq("owner_id", ownerId)
      .maybeSingle();

    const parsed: { hash: string; uaHash?: string | null; expiresAt: number }[] = [];
    const raw = (data as { content?: string } | null)?.content;
    if (raw) {
      const list = JSON.parse(raw) as unknown;
      if (Array.isArray(list)) {
        for (const item of list) {
          if (
            item &&
            typeof item === "object" &&
            typeof (item as { hash?: unknown }).hash === "string" &&
            typeof (item as { expiresAt?: unknown }).expiresAt === "number" &&
            (item as { expiresAt: number }).expiresAt > nowMs
          ) {
            parsed.push({
              hash: (item as { hash: string }).hash,
              uaHash:
                typeof (item as { uaHash?: unknown }).uaHash === "string"
                  ? (item as { uaHash: string }).uaHash
                  : null,
              expiresAt: (item as { expiresAt: number }).expiresAt,
            });
          }
        }
      }
    }

    const filtered = parsed.filter((e) => !(e.hash === ipHash && (e.uaHash ?? null) === (uaHash ?? null)));
    filtered.push({ hash: ipHash, uaHash: uaHash ?? null, expiresAt: nowMs + SENDER_IP_TTL_MS });
    const bounded = filtered.slice(-10);

    await supabaseServer.from("knowledge").upsert(
      {
        id: senderIpDocId(ownerId),
        owner_id: ownerId,
        category: "system_sender_ips",
        title: "Active Sender IP Hashes",
        content: JSON.stringify(bounded),
        sort: 998,
        is_master: false,
        updated_at: new Date(nowMs).toISOString(),
      } as never,
      { onConflict: "id" },
    );
  } catch {
    /* best-effort cache */
  }
}

export async function loadActiveSenderIpHashes(ownerId: string): Promise<string[]> {
  if (testDeps?.loadSenderIpHashes) {
    return testDeps.loadSenderIpHashes(ownerId);
  }
  const nowMs = Date.now();
  const hashes = new Set<string>(getActiveSenderIpHashes(ownerId, nowMs));
  if (!supabaseServer || !ownerId) return Array.from(hashes);

  try {
    const { data } = await supabaseServer
      .from("knowledge")
      .select("content")
      .eq("id", senderIpDocId(ownerId))
      .eq("owner_id", ownerId)
      .maybeSingle();
    const raw = (data as { content?: string } | null)?.content;
    if (!raw) return Array.from(hashes);
    const list = JSON.parse(raw) as unknown;
    if (Array.isArray(list)) {
      for (const item of list) {
        if (
          item &&
          typeof item === "object" &&
          typeof (item as { hash?: unknown }).hash === "string" &&
          typeof (item as { expiresAt?: unknown }).expiresAt === "number" &&
          (item as { expiresAt: number }).expiresAt > nowMs
        ) {
          const h = (item as { hash: string }).hash;
          hashes.add(h);
          recordActiveSenderIpHash(ownerId, h, nowMs);
          recordActiveOwnerFingerprint(
            ownerId,
            h,
            typeof (item as { uaHash?: unknown }).uaHash === "string"
              ? (item as { uaHash: string }).uaHash
              : null,
            nowMs,
          );
        }
      }
    }
  } catch {
    /* non-blocking */
  }
  return Array.from(hashes);
}

export async function loadActiveOwnerFingerprints(ownerId: string): Promise<OwnerFingerprint[]> {
  if (testDeps?.loadOwnerFingerprints) return testDeps.loadOwnerFingerprints(ownerId);
  const nowMs = Date.now();
  const byKey = new Map<string, OwnerFingerprint>();
  for (const fp of getActiveOwnerFingerprints(ownerId, nowMs)) {
    byKey.set(`${fp.ipHash}:${fp.uaHash ?? ""}`, fp);
  }
  // Reuse the persisted sender-IP document (now carrying uaHash per entry).
  await loadActiveSenderIpHashes(ownerId).catch(() => []);
  for (const fp of getActiveOwnerFingerprints(ownerId, nowMs)) {
    byKey.set(`${fp.ipHash}:${fp.uaHash ?? ""}`, fp);
  }
  if (!supabaseServer || !ownerId) return Array.from(byKey.values());
  try {
    const { data } = await supabaseServer
      .from("knowledge")
      .select("content")
      .eq("id", senderIpDocId(ownerId))
      .eq("owner_id", ownerId)
      .maybeSingle();
    const raw = (data as { content?: string } | null)?.content;
    const list = raw ? (JSON.parse(raw) as unknown) : null;
    if (Array.isArray(list)) {
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const rec = item as { hash?: unknown; uaHash?: unknown; expiresAt?: unknown };
        if (typeof rec.hash !== "string" || typeof rec.expiresAt !== "number" || rec.expiresAt <= nowMs) continue;
        const fp: OwnerFingerprint = {
          ipHash: rec.hash,
          uaHash: typeof rec.uaHash === "string" ? rec.uaHash : null,
          expiresAt: rec.expiresAt,
        };
        byKey.set(`${fp.ipHash}:${fp.uaHash ?? ""}`, fp);
        recordActiveOwnerFingerprint(ownerId, fp.ipHash, fp.uaHash, nowMs);
      }
    }
  } catch {
    /* non-blocking */
  }
  return Array.from(byKey.values());
}

export function getOpenTrackingTestCookieResolver(): OpenTrackingDeps["resolveCookieOwnerId"] | undefined {
  return testDeps?.resolveCookieOwnerId;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function toTracked(row: Row): TrackedMessage {
  return {
    id: str(row.id),
    owner_id: str(row.owner_id),
    lead_id: row.lead_id ? str(row.lead_id) : null,
    subject: row.subject ? str(row.subject) : null,
    sent_at: row.sent_at ? str(row.sent_at) : null,
    sender_ip_hash: row.sender_ip_hash ? str(row.sender_ip_hash) : null,
    opened_at: row.opened_at ? str(row.opened_at) : null,
    last_opened_at: row.last_opened_at ? str(row.last_opened_at) : null,
    open_count: Number.isFinite(Number(row.open_count)) ? Number(row.open_count) : 0,
  };
}

/**
 * Resolve one message for the pixel.
 *
 * New pixels carry a `trackingId` path segment; pixels already sitting in
 * inboxes carry `owner`/`message` query params. `tracking_id` is written at
 * send time, and legacy rows resolve by `id`.
 */
/** Retry a pixel lookup without `sender_ip_hash` when the column is missing. */
async function selectTrackedMessage(
  columns: string,
  fallbackColumns: string,
  run: (cols: string) => PromiseLike<{ data: unknown; error?: { message?: string; code?: string } | null }>,
): Promise<Row[]> {
  const first = await run(columns);
  if (!first.error) return ((first.data ?? []) as Row[]);
  const message = String(first.error.message ?? "");
  if (!/sender_ip_hash/.test(message) && first.error.code !== "42703") {
    return ((first.data ?? []) as Row[]);
  }
  const second = await run(fallbackColumns);
  return ((second.data ?? []) as Row[]);
}

export async function findTrackedMessage(input: {
  trackingId?: string | null;
  ownerId?: string | null;
  messageId?: string | null;
}): Promise<TrackedMessage | null> {
  if (testDeps?.findMessage) {
    return testDeps.findMessage(input);
  }
  if (!supabaseServer) return null;
  const client = supabaseServer;
  // `sender_ip_hash` is an optional column: a database that has not run that
  // migration must still answer the pixel instead of failing with a 400. The
  // fallback projection omits it and the row is treated as "no stored IP".
  const columns = "id, owner_id, lead_id, subject, sent_at, sender_ip_hash, opened_at, last_opened_at, open_count";
  const fallbackColumns = "id, owner_id, lead_id, subject, sent_at, opened_at, last_opened_at, open_count";
  try {
    if (input.ownerId && input.messageId) {
      const rows = await selectTrackedMessage(columns, fallbackColumns, (cols) =>
        client
          .from("messages")
          .select(cols)
          .eq("owner_id", input.ownerId as string)
          .eq("id", input.messageId as string)
          .limit(1),
      );
      if (rows[0]) return toTracked(rows[0]);
    }
    const trackingId = input.trackingId?.trim();
    if (!trackingId) return null;
    const byTracking = await selectTrackedMessage(columns, fallbackColumns, (cols) =>
      client
        .from("messages")
        .select(cols)
        .eq("tracking_id", trackingId)
        .limit(1),
    );
    const tracked = byTracking[0];
    if (tracked) return toTracked(tracked);
    const byId = await selectTrackedMessage(columns, fallbackColumns, (cols) =>
      client
        .from("messages")
        .select(cols)
        .eq("id", trackingId)
        .limit(1),
    );
    const legacy = byId[0];
    return legacy ? toTracked(legacy) : null;
  } catch {
    return null;
  }
}

/**
 * Record one valid prospect open.
 *
 * `opened_at` is coalesced (the first open survives), `last_opened_at` moves and
 * `open_count` increments. Also writes an `email_opens` event and an
 * `email_opened` alert row in `audit_logs` so notifications surface reliably.
 */
export async function recordTrackedOpen(
  message: TrackedMessage,
  userAgent: string | null,
): Promise<boolean> {
  if (testDeps?.recordOpen) {
    return testDeps.recordOpen(message, userAgent);
  }
  if (!supabaseServer) return false;
  const nowIso = new Date().toISOString();

  // Re-read the latest counter to avoid clobbering concurrent proxy hits.
  let latestOpenedAt = message.opened_at;
  let latestCount = Math.max(0, message.open_count);
  try {
    const { data: fresh } = await supabaseServer
      .from("messages")
      .select("opened_at, open_count")
      .eq("id", message.id)
      .maybeSingle();
    if (fresh) {
      const row = fresh as Row;
      if (row.opened_at) latestOpenedAt = str(row.opened_at);
      if (Number.isFinite(Number(row.open_count))) {
        latestCount = Math.max(latestCount, Number(row.open_count));
      }
    }
  } catch {
    /* keep caller snapshot */
  }

  // Dedupe: the same mail client / image proxy re-rendering inside 30
  // minutes is one open. Without this, proxy retries and the owner
  // re-opening a sent email inflated open_count repeatedly.
  try {
    const { data: lastOpen } = await supabaseServer
      .from("email_opens")
      .select("opened_at, user_agent")
      .eq("owner_id", message.owner_id)
      .eq("message_id", message.id)
      .order("opened_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const lo = lastOpen as Row | null;
    if (
      lo &&
      isDuplicateOpen({
        lastOpenedAt: lo.opened_at ? str(lo.opened_at) : null,
        lastUserAgent: lo.user_agent ? str(lo.user_agent) : null,
        userAgent,
      })
    ) {
      return false;
    }
  } catch {
    /* dedupe is best-effort; counters below are conditional */
  }

  const nextCount = latestCount + 1;
  const firstOpenedAt = latestOpenedAt ?? nowIso;

  // Conditional on the counter we read: a concurrent proxy hit that already
  // recorded this open wins, and this hit writes nothing (no double count,
  // no duplicate event/alert).
  const { data: updatedRows, error } = await supabaseServer
    .from("messages")
    .update({
      opened_at: firstOpenedAt,
      last_opened_at: nowIso,
      open_count: nextCount,
      updated_at: nowIso,
    } as never)
    .eq("id", message.id)
    .eq("open_count", latestCount)
    .select("id");
  if (error) {
    console.warn("[track/open] could not record open:", error.message);
    return false;
  }
  if (!updatedRows || updatedRows.length === 0) return false;

  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

  try {
    await supabaseServer.from("email_opens").insert({
      id: `opn_${hex}`,
      owner_id: message.owner_id,
      message_id: message.id,
      lead_id: message.lead_id,
      opened_at: nowIso,
      user_agent: userAgent ? userAgent.slice(0, 400) : null,
    } as never);
  } catch {
    /* the counters are the source of truth; the event log is best-effort */
  }

  try {
    let prospectName: string | null = null;
    if (message.lead_id) {
      const { data: leadRow } = await supabaseServer
        .from("leads")
        .select("business, contact_name, email")
        .eq("owner_id", message.owner_id)
        .eq("id", message.lead_id)
        .maybeSingle();
      const lr = leadRow as Row | null;
      prospectName =
        (lr?.business ? str(lr.business) : "") ||
        (lr?.contact_name ? str(lr.contact_name) : "") ||
        (lr?.email ? str(lr.email) : "") ||
        null;
    }
    await supabaseServer.from("audit_logs").insert({
      id: `aud_open_${hex}`,
      owner_id: message.owner_id,
      action: "email_opened",
      entity: "message",
      entity_id: message.id,
      detail: {
        message_id: message.id,
        lead_id: message.lead_id,
        prospect_name: prospectName,
        subject: message.subject ?? null,
        open_count: nextCount,
        opened_at: nowIso,
      },
      created_at: nowIso,
    } as never);
  } catch {
    /* non-blocking: alerts endpoint also reads directly from public.messages */
  }

  return true;
}
