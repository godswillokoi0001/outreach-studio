/**
 * Open-tracking persistence.
 *
 * The pixel is public, so everything here is deliberately narrow: one row is
 * looked up with an explicit column list (never `select('*')`, which would pull
 * the whole stored body on every image load) and a valid open writes exactly
 * three counters on that row.
 *
 * `opened_at` is the first real open, `last_opened_at` the most recent one and
 * `open_count` the number of valid hits. A false self-open never reaches this
 * module — `decideOpen` filters those before any write.
 */

import { supabaseServer } from "./supabase-server";

export interface TrackedMessage {
  id: string;
  owner_id: string;
  lead_id: string | null;
  sent_at: string | null;
  sender_ip_hash: string | null;
  opened_at: string | null;
  open_count: number;
}

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function toTracked(row: Row): TrackedMessage {
  return {
    id: str(row.id),
    owner_id: str(row.owner_id),
    lead_id: row.lead_id ? str(row.lead_id) : null,
    sent_at: row.sent_at ? str(row.sent_at) : null,
    sender_ip_hash: row.sender_ip_hash ? str(row.sender_ip_hash) : null,
    opened_at: row.opened_at ? str(row.opened_at) : null,
    open_count: Number.isFinite(Number(row.open_count)) ? Number(row.open_count) : 0,
  };
}

/**
 * Resolve one message for the pixel.
 *
 * New pixels carry a `trackingId` path segment; pixels already sitting in
 * inboxes carry `owner`/`message` query params. `tracking_id` is written at
 * send time, but a row from before that column existed still resolves by id.
 */
export async function findTrackedMessage(input: {
  trackingId?: string | null;
  ownerId?: string | null;
  messageId?: string | null;
}): Promise<TrackedMessage | null> {
  if (!supabaseServer) return null;
  const columns = "id, owner_id, lead_id, sent_at, sender_ip_hash, opened_at, open_count";
  try {
    if (input.ownerId && input.messageId) {
      const { data } = await supabaseServer
        .from("messages")
        .select(columns)
        .eq("owner_id", input.ownerId)
        .eq("id", input.messageId)
        .maybeSingle();
      if (data) return toTracked(data as Row);
    }
    const trackingId = input.trackingId?.trim();
    if (!trackingId) return null;
    const byTracking = await supabaseServer
      .from("messages")
      .select(columns)
      .eq("tracking_id", trackingId)
      .limit(1);
    const tracked = ((byTracking.data ?? []) as Row[])[0];
    if (tracked) return toTracked(tracked);
    const byId = await supabaseServer
      .from("messages")
      .select(columns)
      .eq("id", trackingId)
      .limit(1);
    const legacy = ((byId.data ?? []) as Row[])[0];
    return legacy ? toTracked(legacy) : null;
  } catch {
    return null;
  }
}

/**
 * Record one valid prospect open.
 *
 * `opened_at` is coalesced (the first open survives), `last_opened_at` moves and
 * `open_count` increments. The `email_opens` event row is still written for the
 * per-open history, but only after the counters succeed.
 */
export async function recordTrackedOpen(
  message: TrackedMessage,
  userAgent: string | null,
): Promise<boolean> {
  if (!supabaseServer) return false;
  const nowIso = new Date().toISOString();
  const { error } = await supabaseServer
    .from("messages")
    .update({
      opened_at: message.opened_at ?? nowIso,
      last_opened_at: nowIso,
      open_count: Math.max(0, message.open_count) + 1,
      updated_at: nowIso,
    } as never)
    .eq("id", message.id);
  if (error) {
    console.warn("[track/open] could not record open:", error.message);
    return false;
  }

  const bytes = crypto.getRandomValues(new Uint8Array(12));
  try {
    await supabaseServer.from("email_opens").insert({
      id: `opn_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`,
      owner_id: message.owner_id,
      message_id: message.id,
      lead_id: message.lead_id,
      opened_at: nowIso,
      user_agent: userAgent ? userAgent.slice(0, 400) : null,
    } as never);
  } catch {
    /* the counters are the source of truth; the event log is best-effort */
  }

  return true;
}
