import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { loadGoogleAccessToken, loadOwnerContext, scheduledStopReason, sendWithGmail } from "@/lib/scheduler-server";
import { triggerAutoFollowUpAfterSend } from "@/lib/followups/auto-sequence";
import { verifyRequest } from "@/lib/server-auth";
import { supabaseServer } from "@/lib/supabase-server";
import type { Message } from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const MESSAGE_COLUMNS = "id, lead_id, campaign_id, step, kind, subject, body, angle, rationale, service, status, gmail_id, thread_id, rfc_message_id, sent_at, error, approved_at, scheduled_for, schedule_timezone, schedule_reason, processing_started_at, send_attempts, last_send_error, to_email, tracking_id, opened_at, last_opened_at, open_count, gatekeeper_status, gatekeeper_score, gatekeeper_report, gatekeeper_checked_at, created_at, updated_at";

export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    if (!supabaseServer) throw new Error("Server database unavailable.");
    const body = (await req.json().catch(() => ({}))) as { messageId?: unknown };
    const messageId = typeof body.messageId === "string" ? body.messageId.trim() : "";
    if (!messageId) return NextResponse.json({ ok: false, error: "messageId is required." }, { status: 400 });

    const { data: row, error: readError } = await supabaseServer
      .from("messages")
      .select(MESSAGE_COLUMNS)
      .eq("owner_id", user.ownerId)
      .eq("id", messageId)
      .eq("kind", "followup")
      .in("status", ["approved", "scheduled"])
      .maybeSingle();
    if (readError) throw new Error(readError.message);
    if (!row) return NextResponse.json({ ok: false, error: "That follow-up is no longer sendable." }, { status: 409 });

    const message = row as unknown as Message;
    const context = await loadOwnerContext(user.ownerId);
    const lead = context.leads.find((item) => item.id === message.lead_id);
    if (!lead) return NextResponse.json({ ok: false, error: "Prospect record not found." }, { status: 409 });
    const stopReason = scheduledStopReason(context, message);
    if (stopReason) return NextResponse.json({ ok: false, error: stopReason }, { status: 409 });

    const { data: claimed, error: claimError } = await supabaseServer
      .from("messages")
      .update({ status: "sending", processing_started_at: new Date().toISOString(), error: null, last_send_error: null } as never)
      .eq("owner_id", user.ownerId)
      .eq("id", messageId)
      .eq("kind", "followup")
      .in("status", ["approved", "scheduled"])
      .select("id, status")
      .maybeSingle();
    if (claimError) throw new Error(claimError.message);
    const claimedRow = claimed as unknown as { id?: string; status?: string } | null;
    if (!claimedRow || claimedRow.status !== "sending") {
      return NextResponse.json({ ok: false, error: "That follow-up is already being sent or has changed." }, { status: 409 });
    }

    let accessToken = req.headers.get("x-google-token")?.trim() || null;
    if (!accessToken) accessToken = await loadGoogleAccessToken(user.ownerId);
    if (!accessToken) {
      const error = "Google Workspace is not connected. Reconnect Gmail before sending this follow-up.";
      await supabaseServer.from("messages").update({ status: "scheduled", processing_started_at: null, last_send_error: error, error } as never).eq("owner_id", user.ownerId).eq("id", messageId);
      return NextResponse.json({ ok: false, blockedReason: error, error }, { status: 409 });
    }

    const campaign = message.campaign_id ? context.campaigns.find((item) => item.id === message.campaign_id) ?? null : null;
    const outcome = await sendWithGmail({ ownerId: user.ownerId, accessToken, message: { ...message, status: "sending" }, lead, campaign, settings: context.settings, context });
    if (!outcome.sent || !outcome.gmailId) {
      const error = outcome.error || "Gmail did not confirm this follow-up.";
      await supabaseServer.from("messages").update({ status: "failed", processing_started_at: null, last_send_error: error, error } as never).eq("owner_id", user.ownerId).eq("id", messageId);
      return NextResponse.json({ ok: false, error }, { status: 502 });
    }

    const { data: confirmed, error: confirmError } = await supabaseServer
      .from("messages")
      .select("id, status, gmail_id, sent_at")
      .eq("owner_id", user.ownerId)
      .eq("id", messageId)
      .maybeSingle();
    if (confirmError) throw new Error(confirmError.message);
    const confirmedRow = confirmed as unknown as { status?: string; gmail_id?: string | null } | null;
    if (!confirmedRow || confirmedRow.status !== "sent" || !confirmedRow.gmail_id) {
      return NextResponse.json({ ok: false, error: "Gmail sent the message, but the database did not confirm it as sent." }, { status: 502 });
    }

    const next = await triggerAutoFollowUpAfterSend({ ownerId: user.ownerId, sentMessageId: messageId });
    return NextResponse.json({ ok: true, processed: 1, gmailId: confirmedRow.gmail_id, next });
  } catch (error) {
    return handleApiError(error, "/api/follow-ups/send-now");
  }
}
