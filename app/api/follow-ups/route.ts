import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import {
  buildAutoFollowUpsView,
  buildSameThreadSubject,
  CANCELLED_MANUAL_MARKER,
  getAutoFollowUpSettings,
  STOPPED_MANUAL_MARKER,
  triggerAutoFollowUpAfterSend,
} from "@/lib/followups/auto-sequence";
import { snapFollowupToPrimeWindow } from "@/lib/scheduler-plan";
import { verifyRequest } from "@/lib/server-auth";
import { supabaseServer } from "@/lib/supabase-server";
import type { Campaign, Lead } from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Conditional follow-up update that confirms a row actually changed.
 * Returns an error response for nonexistent (404) or wrong-status (409)
 * targets instead of the old unconditional ok:true.
 */
async function confirmedFollowUpUpdate(input: {
  ownerId: string;
  targetId: string;
  patch: Record<string, unknown>;
  allowedStatuses: string[];
  actionLabel: string;
}): Promise<NextResponse | null> {
  const { data, error } = await supabaseServer!
    .from("scheduled_followups")
    .update(input.patch as never)
    .eq("owner_id", input.ownerId)
    .eq("id", input.targetId)
    .in("status", input.allowedStatuses)
    .select("id");
  if (error) throw new Error(error.message);
  if (Array.isArray(data) && data.length > 0) return null;
  const { data: existing } = await supabaseServer!
    .from("scheduled_followups")
    .select("id, status")
    .eq("owner_id", input.ownerId)
    .eq("id", input.targetId)
    .maybeSingle();
  if (!existing) {
    return NextResponse.json({ error: "Scheduled follow-up not found." }, { status: 404 });
  }
  const status = String((existing as { status?: string }).status ?? "unknown");
  return NextResponse.json(
    {
      error:
        status === "send_unknown"
          ? "This follow-up's send outcome is unknown and must be reconciled against Gmail before it can be changed or resent."
          : `This follow-up is ${status.replace(/_/g, " ")}, so it cannot be ${input.actionLabel}.`,
      code: status === "send_unknown" ? "SEND_UNKNOWN" : "INVALID_STATUS",
      status,
    },
    { status: 409 },
  );
}

export async function GET(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const view = await buildAutoFollowUpsView(user.ownerId);
    return NextResponse.json(
      { ok: true, ...view },
      { headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  } catch (err) {
    return handleApiError(err, "/api/follow-ups");
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as {
      action?: "on_send" | "update_message" | "cancel" | "retry" | "pause" | "resume" | "stop";
      messageId?: string;
      followUpId?: string;
      leadId?: string;
      subject?: string;
      body?: string;
      scheduledFor?: string;
    };

    if (body.action === "on_send") {
      if (!body.messageId && !body.followUpId) {
        return NextResponse.json({ error: "messageId or followUpId is required." }, { status: 400 });
      }
      const result = await triggerAutoFollowUpAfterSend({
        ownerId: user.ownerId,
        sentMessageId: body.messageId,
        sentFollowUpId: body.followUpId,
      });
      return NextResponse.json({ ok: true, result });
    }

    if (!supabaseServer) {
      return NextResponse.json({ error: "Server database unavailable." }, { status: 500 });
    }

    const nowIso = new Date().toISOString();
    const targetId = String(body.followUpId ?? body.messageId ?? "").trim();

    if (body.action === "update_message") {
      const nextBodyRaw = typeof body.body === "string" ? body.body.trim() : "";
      const nextSubjectRaw = typeof body.subject === "string" ? body.subject.trim() : "";
      if (!targetId || !nextBodyRaw) {
        return NextResponse.json({ error: "followUpId and non-empty body are required." }, { status: 400 });
      }

      // Follow-up edits are stored VERBATIM in `public.scheduled_followups`
      // and sent as saved — never rewritten or altered by initial-email rules.
      const patch: Record<string, unknown> = {
        body: nextBodyRaw,
        updated_at: nowIso,
      };
      if (nextSubjectRaw) {
        patch.subject = buildSameThreadSubject(nextSubjectRaw);
      }
      if (typeof body.scheduledFor === "string" && body.scheduledFor.trim()) {
        const parsedMs = Date.parse(body.scheduledFor);
        if (Number.isFinite(parsedMs)) {
          patch.scheduled_for = new Date(parsedMs).toISOString();
        }
      }

      const refusal = await confirmedFollowUpUpdate({
        ownerId: user.ownerId,
        targetId,
        patch,
        allowedStatuses: ["scheduled", "failed", "held", "blocked_auth"],
        actionLabel: "edited",
      });
      if (refusal) return refusal;

      const view = await buildAutoFollowUpsView(user.ownerId);
      return NextResponse.json({ ok: true, ...view });
    }

    if (body.action === "cancel" || body.action === "pause") {
      if (!targetId) {
        return NextResponse.json({ error: "followUpId is required." }, { status: 400 });
      }
      const refusal = await confirmedFollowUpUpdate({
        ownerId: user.ownerId,
        targetId,
        patch: {
          status: "cancelled",
          scheduled_for: null,
          processing_started_at: null,
          last_send_error: CANCELLED_MANUAL_MARKER,
          updated_at: nowIso,
        },
        allowedStatuses: ["scheduled", "failed", "held", "blocked_auth"],
        actionLabel: "cancelled",
      });
      if (refusal) return refusal;

      const view = await buildAutoFollowUpsView(user.ownerId);
      return NextResponse.json({ ok: true, ...view });
    }

    if (body.action === "retry" || body.action === "resume") {
      if (!targetId) {
        return NextResponse.json({ error: "followUpId is required." }, { status: 400 });
      }

      const { data: fuRow, error: fuErr } = await supabaseServer
        .from("scheduled_followups")
        .select("id, lead_id, campaign_id, followup_step, status")
        .eq("owner_id", user.ownerId)
        .eq("id", targetId)
        .maybeSingle();
      if (fuErr) throw new Error(fuErr.message);
      if (!fuRow) {
        return NextResponse.json({ error: "Scheduled follow-up not found." }, { status: 404 });
      }

      const fuStatus = String((fuRow as { status?: string }).status ?? "");
      if (!["failed", "cancelled", "scheduled", "held", "blocked_auth"].includes(fuStatus)) {
        return NextResponse.json(
          {
            error:
              fuStatus === "send_unknown"
                ? "This follow-up's send outcome is unknown and must be reconciled against Gmail before it can be resent."
                : `This follow-up is ${fuStatus.replace(/_/g, " ")}, so it cannot be retried.`,
            code: fuStatus === "send_unknown" ? "SEND_UNKNOWN" : "INVALID_STATUS",
            status: fuStatus,
          },
          { status: 409 },
        );
      }

      const leadId = String((fuRow as { lead_id?: string }).lead_id ?? "");
      const campaignId = (fuRow as { campaign_id?: string | null }).campaign_id ?? null;
      const step = Number((fuRow as { followup_step?: number }).followup_step ?? 1);
      const wasFailed = String((fuRow as { status?: string }).status ?? "") === "failed";

      let scheduledFor = new Date(Date.now() + 60_000).toISOString();
      let scheduleTimezone: string | null = null;
      let scheduleReason: string | null = "Retrying follow-up on next minute tick.";

      if (!wasFailed) {
        const [leadRes, campRes, autoSettings] = await Promise.all([
          supabaseServer
            .from("leads")
            .select("id, business, location, industry, status")
            .eq("owner_id", user.ownerId)
            .eq("id", leadId)
            .maybeSingle(),
          campaignId
            ? supabaseServer
                .from("campaigns")
                .select("id, config")
                .eq("owner_id", user.ownerId)
                .eq("id", campaignId)
                .maybeSingle()
            : Promise.resolve({ data: null }),
          getAutoFollowUpSettings(user.ownerId),
        ]);
        const lead = (leadRes.data ?? { id: leadId }) as Lead;
        const campaign = (campRes.data ?? null) as Campaign | null;
        const gapDays = autoSettings.cadenceDays[Math.max(0, step - 1)] ?? 3;
        const snap = snapFollowupToPrimeWindow({
          lead,
          campaign,
          earliestDueMs: Math.max(Date.now() + 2 * 60_000, Date.now() + gapDays * 60_000),
          now: new Date(),
        });
        scheduledFor = snap.scheduledFor;
        scheduleTimezone = snap.timeZone;
        scheduleReason = snap.reason;
      }

      const refusal = await confirmedFollowUpUpdate({
        ownerId: user.ownerId,
        targetId,
        patch: {
          status: "scheduled",
          scheduled_for: scheduledFor,
          ...(scheduleTimezone ? { schedule_timezone: scheduleTimezone } : {}),
          schedule_reason: scheduleReason,
          processing_started_at: null,
          last_send_error: null,
          updated_at: nowIso,
        },
        allowedStatuses: ["failed", "cancelled", "scheduled", "held", "blocked_auth"],
        actionLabel: "retried",
      });
      if (refusal) return refusal;

      const view = await buildAutoFollowUpsView(user.ownerId);
      return NextResponse.json({ ok: true, ...view });
    }

    if (body.action === "stop") {
      const leadId = typeof body.leadId === "string" ? body.leadId.trim() : "";
      if (!leadId) {
        return NextResponse.json({ error: "leadId is required." }, { status: 400 });
      }

      // Duplicate prospect records for the same inbox (one row per role) each
      // carry their own sequence. Stopping only the clicked row left the
      // siblings sending to the very inbox the user just stopped, so stop
      // every lead row that shares the normalized recipient email.
      const { data: targetLead, error: targetErr } = await supabaseServer
        .from("leads")
        .select("id, email, email_norm")
        .eq("owner_id", user.ownerId)
        .eq("id", leadId)
        .maybeSingle();
      if (targetErr) throw new Error(targetErr.message);
      if (!targetLead) {
        return NextResponse.json({ error: "Lead not found." }, { status: 404 });
      }
      const targetEmail = String(
        (targetLead as { email_norm?: string | null; email?: string | null }).email_norm ??
          (targetLead as { email?: string | null }).email ??
          "",
      )
        .trim()
        .toLowerCase();

      let siblingIds = [leadId];
      if (targetEmail) {
        const [byNorm, byEmail] = await Promise.all([
          supabaseServer
            .from("leads")
            .select("id, email, email_norm")
            .eq("owner_id", user.ownerId)
            .eq("email_norm", targetEmail)
            .limit(200),
          supabaseServer
            .from("leads")
            .select("id, email, email_norm")
            .eq("owner_id", user.ownerId)
            .eq("email", targetEmail)
            .limit(200),
        ]);
        if (byNorm.error) throw new Error(byNorm.error.message);
        if (byEmail.error) throw new Error(byEmail.error.message);
        const siblings = [...(byNorm.data ?? []), ...(byEmail.data ?? [])];
        siblingIds = Array.from(
          new Set([
            leadId,
            ...(siblings as { id: string; email?: string | null; email_norm?: string | null }[])
              .filter(
                (row) =>
                  String(row.email_norm ?? row.email ?? "").trim().toLowerCase() === targetEmail,
              )
              .map((row) => row.id),
          ]),
        );
      }

      const { data: leadRows, error: leadErr } = await supabaseServer
        .from("leads")
        .update({ status: "suppressed", updated_at: nowIso } as never)
        .eq("owner_id", user.ownerId)
        .in("id", siblingIds)
        .select("id");
      if (leadErr) throw new Error(leadErr.message);
      if (!Array.isArray(leadRows) || leadRows.length === 0) {
        return NextResponse.json({ error: "Lead not found." }, { status: 404 });
      }

      // Cancelled rows are never claimed by the scheduler
      // (claim_scheduled_followups only takes status = 'scheduled'), so a
      // stopped sequence cannot send afterwards.
      const { data: cancelledRows, error: fuStopErr } = await supabaseServer
        .from("scheduled_followups")
        .update({
          status: "cancelled",
          scheduled_for: null,
          processing_started_at: null,
          last_send_error: STOPPED_MANUAL_MARKER,
          updated_at: nowIso,
        } as never)
        .eq("owner_id", user.ownerId)
        .in("lead_id", siblingIds)
        .in("status", ["scheduled", "failed", "held", "blocked_auth"])
        .select("id");
      if (fuStopErr) throw new Error(fuStopErr.message);

      const view = await buildAutoFollowUpsView(user.ownerId);
      return NextResponse.json({
        ok: true,
        ...view,
        stoppedLeadCount: siblingIds.length,
        cancelledFollowUpCount: Array.isArray(cancelledRows) ? cancelledRows.length : 0,
      });
    }

    return NextResponse.json({ error: "Unsupported follow-up action." }, { status: 400 });
  } catch (err) {
    return handleApiError(err, "/api/follow-ups");
  }
}
