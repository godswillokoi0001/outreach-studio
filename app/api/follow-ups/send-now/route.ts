import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import {
  SCHEDULED_FOLLOWUP_COLUMNS,
  scheduledFollowUpFromRow,
  triggerAutoFollowUpAfterSend,
} from "@/lib/followups/auto-sequence";
import {
  loadGoogleAccessToken,
  loadOwnerContext,
  scheduledFollowUpStopReason,
  sendFollowUpWithGmail,
} from "@/lib/scheduler-server";
import { verifyRequest } from "@/lib/server-auth";
import { supabaseServer } from "@/lib/supabase-server";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    if (!supabaseServer) throw new Error("Server database unavailable.");
    const body = (await req.json().catch(() => ({}))) as {
      followUpId?: unknown;
      messageId?: unknown;
    };
    const followUpId = String(body.followUpId ?? body.messageId ?? "").trim();
    if (!followUpId) {
      return NextResponse.json({ ok: false, error: "followUpId is required." }, { status: 400 });
    }

    const { data: row, error: readError } = await supabaseServer
      .from("scheduled_followups")
      .select(SCHEDULED_FOLLOWUP_COLUMNS)
      .eq("owner_id", user.ownerId)
      .eq("id", followUpId)
      .in("status", ["scheduled", "failed"])
      .maybeSingle();
    if (readError) throw new Error(readError.message);
    if (!row) {
      return NextResponse.json(
        { ok: false, error: "That follow-up is no longer sendable." },
        { status: 409 },
      );
    }

    const followUp = scheduledFollowUpFromRow(row as unknown as Record<string, unknown>);
    const context = await loadOwnerContext(user.ownerId);
    const lead = context.leads.find((item) => item.id === followUp.lead_id);
    if (!lead) {
      return NextResponse.json({ ok: false, error: "Prospect record not found." }, { status: 409 });
    }

    const stop = scheduledFollowUpStopReason(context, followUp);
    if (stop) {
      await supabaseServer
        .from("scheduled_followups")
        .update({
          status: stop.stopStatus,
          scheduled_for: null,
          processing_started_at: null,
          last_send_error: stop.reason,
          updated_at: new Date().toISOString(),
        } as never)
        .eq("owner_id", user.ownerId)
        .eq("id", followUpId);
      return NextResponse.json({ ok: false, error: stop.reason }, { status: 409 });
    }

    const { data: claimed, error: claimError } = await supabaseServer
      .from("scheduled_followups")
      .update({
        status: "sending",
        processing_started_at: new Date().toISOString(),
        last_send_error: null,
      } as never)
      .eq("owner_id", user.ownerId)
      .eq("id", followUpId)
      .in("status", ["scheduled", "failed"])
      .select("id, status")
      .maybeSingle();
    if (claimError) throw new Error(claimError.message);
    const claimedRow = claimed as unknown as { id?: string; status?: string } | null;
    if (!claimedRow || claimedRow.status !== "sending") {
      return NextResponse.json(
        { ok: false, error: "That follow-up is already being sent or has changed." },
        { status: 409 },
      );
    }

    let accessToken = req.headers.get("x-google-token")?.trim() || null;
    if (!accessToken) accessToken = await loadGoogleAccessToken(user.ownerId);
    if (!accessToken) {
      const error = "Google Workspace is not connected. Reconnect Gmail before sending this follow-up.";
      await supabaseServer
        .from("scheduled_followups")
        .update({
          status: "scheduled",
          processing_started_at: null,
          last_send_error: error,
        } as never)
        .eq("owner_id", user.ownerId)
        .eq("id", followUpId);
      return NextResponse.json({ ok: false, blockedReason: error, error }, { status: 409 });
    }

    // Send verbatim via Lane 2 helper — never passes through initial-email Rewrite/Gatekeeper.
    const outcome = await sendFollowUpWithGmail({
      ownerId: user.ownerId,
      accessToken,
      followUp: { ...followUp, status: "sending" },
      lead,
      settings: context.settings,
      context,
    });
    if (!outcome.sent || !outcome.gmailId) {
      const error = outcome.error || "Gmail did not confirm this follow-up.";
      await supabaseServer
        .from("scheduled_followups")
        .update({
          status: "failed",
          scheduled_for: null,
          processing_started_at: null,
          last_send_error: error,
          send_attempts: followUp.send_attempts + 1,
          updated_at: new Date().toISOString(),
        } as never)
        .eq("owner_id", user.ownerId)
        .eq("id", followUpId);
      return NextResponse.json({ ok: false, error }, { status: 502 });
    }

    const { data: confirmed, error: confirmError } = await supabaseServer
      .from("scheduled_followups")
      .select("id, status, gmail_id, sent_at")
      .eq("owner_id", user.ownerId)
      .eq("id", followUpId)
      .maybeSingle();
    if (confirmError) throw new Error(confirmError.message);
    const confirmedRow = confirmed as unknown as { status?: string; gmail_id?: string | null } | null;
    if (!confirmedRow || confirmedRow.status !== "sent" || !confirmedRow.gmail_id) {
      return NextResponse.json(
        { ok: false, error: "Gmail sent the message, but the database did not confirm it as sent." },
        { status: 502 },
      );
    }

    const next = await triggerAutoFollowUpAfterSend({
      ownerId: user.ownerId,
      sentFollowUpId: followUpId,
    });
    return NextResponse.json({ ok: true, processed: 1, gmailId: confirmedRow.gmail_id, next });
  } catch (error) {
    return handleApiError(error, "/api/follow-ups/send-now");
  }
}
