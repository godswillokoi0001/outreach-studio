import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { supabaseServer } from "@/lib/supabase-server";

export const dynamic = "force-dynamic";
export const maxDuration = 20;

function isMissingColumnErr(err: unknown): boolean {
  const msg = String((err as { message?: string } | null)?.message ?? "").toLowerCase();
  const code = String((err as { code?: string } | null)?.code ?? "").toLowerCase();
  return code === "42703" || code === "pgrst204" || (msg.includes("column") && msg.includes("does not exist"));
}

export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as { messageId?: string };
    const messageId = typeof body.messageId === "string" ? body.messageId.trim() : "";
    if (!messageId) {
      return NextResponse.json({ error: "messageId is required." }, { status: 400 });
    }
    if (!supabaseServer) {
      return NextResponse.json({ error: "Server database unavailable." }, { status: 500 });
    }

    const nowIso = new Date().toISOString();

    // 1. Clear open counters on public.messages (safe fallback if last_opened_at is absent).
    const fullReset = {
      opened_at: null,
      last_opened_at: null,
      open_count: 0,
      updated_at: nowIso,
    };
    const { error } = await supabaseServer
      .from("messages")
      .update(fullReset as never)
      .eq("owner_id", user.ownerId)
      .eq("id", messageId);
    if (error) {
      if (!isMissingColumnErr(error)) throw new Error(error.message);
      const retry = await supabaseServer
        .from("messages")
        .update({ opened_at: null, open_count: 0, updated_at: nowIso } as never)
        .eq("owner_id", user.ownerId)
        .eq("id", messageId);
      if (retry.error) throw new Error(retry.error.message);
    }

    // 2. Remove persisted email_opens rows for this message.
    await supabaseServer
      .from("email_opens")
      .delete()
      .eq("owner_id", user.ownerId)
      .eq("message_id", messageId);

    // 3. Remove persisted email_opened alert events in audit_logs for this message.
    await supabaseServer
      .from("audit_logs")
      .delete()
      .eq("owner_id", user.ownerId)
      .eq("action", "email_opened")
      .eq("entity_id", messageId);

    return NextResponse.json({ ok: true, messageId });
  } catch (err) {
    return handleApiError(err, "/api/emails/reset-open");
  }
}
