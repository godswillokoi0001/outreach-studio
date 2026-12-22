import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import {
  SCHEDULED_FOLLOWUP_COLUMNS,
  scheduledFollowUpFromRow,
  triggerAutoFollowUpAfterSend,
} from "@/lib/followups/auto-sequence";
import {
  followUpGatekeeperRefusal,
  loadGoogleAccessToken,
  loadOwnerContext,
  repairedFollowUpBody,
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
      .in("status", ["scheduled", "failed", "held", "blocked_auth"])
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
        .eq("id", followUpId)
        .in("status", ["scheduled", "failed", "held", "blocked_auth"]);
      return NextResponse.json({ ok: false, error: stop.reason }, { status: 409 });
    }

    const repairedBody = repairedFollowUpBody(followUp, lead);
    if (repairedBody !== followUp.body) {
      const { data: repairedRow, error: repairError } = await supabaseServer
        .from("scheduled_followups")
        .update({ body: repairedBody, updated_at: new Date().toISOString() } as never)
        .eq("owner_id", user.ownerId)
        .eq("id", followUpId)
        .eq("body", followUp.body)
        .in("status", ["scheduled", "failed", "held", "blocked_auth"])
        .select("id")
        .maybeSingle();
      if (repairError || !repairedRow) {
        return NextResponse.json(
          { ok: false, error: "Greeting repair could not be saved, so this follow-up was not sent." },
          { status: 409 },
        );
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
      await supabaseServer
        .from("scheduled_followups")
        .update({
          status: "held",
          scheduled_for: null,
          processing_started_at: null,
          last_send_error: gateRefusal,
          updated_at: new Date().toISOString(),
        } as never)
        .eq("owner_id", user.ownerId)
        .eq("id", followUpId)
        .in("status", ["scheduled", "failed", "held", "blocked_auth"]);
      return NextResponse.json({ ok: false, error: gateRefusal, code: "GATEKEEPER_HELD" }, { status: 409 });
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
      .in("status", ["scheduled", "failed", "held", "blocked_auth"])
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
          status: "blocked_auth",
          processing_started_at: null,
          last_send_error: error,
          updated_at: new Date().toISOString(),
        } as never)
        .eq("owner_id", user.ownerId)
        .eq("id", followUpId)
        .eq("status", "sending");
      return NextResponse.json({ ok: false, blockedReason: error, error }, { status: 409 });
    }

    // Send via Lane 2 helper after the deterministic follow-up Gatekeeper above.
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
      const nextStatus =
        outcome.kind === "auth"
          ? "blocked_auth"
          : outcome.kind === "ambiguous" || outcome.gmailId
            ? "send_unknown"
            : outcome.retryable
              ? "scheduled"
              : "failed";
      await supabaseServer
        .from("scheduled_followups")
        .update({
          status: nextStatus,
          scheduled_for:
            nextStatus === "scheduled"
              ? new Date(Date.now() + 10 * 60_000).toISOString()
              : nextStatus === "blocked_auth"
                ? followUp.scheduled_for
                : null,
          processing_started_at: null,
          last_send_error: error,
          ...(outcome.gmailId ? { gmail_id: outcome.gmailId } : {}),
          send_attempts: followUp.send_attempts + 1,
          updated_at: new Date().toISOString(),
        } as never)
        .eq("owner_id", user.ownerId)
        .eq("id", followUpId)
        .eq("status", "sending");
      return NextResponse.json(
        { ok: false, error, code: nextStatus === "send_unknown" ? "SEND_UNKNOWN" : undefined, status: nextStatus },
        { status: 502 },
      );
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
        {
          ok: false,
          code: "SEND_UNKNOWN",
          error:
            "Gmail sent the message, but the database did not confirm it as sent. It is parked for reconciliation — do not resend.",
        },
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
