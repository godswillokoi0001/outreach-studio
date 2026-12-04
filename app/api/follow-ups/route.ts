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

      const { error } = await supabaseServer
        .from("scheduled_followups")
        .update(patch as never)
        .eq("owner_id", user.ownerId)
        .eq("id", targetId)
        .in("status", ["scheduled", "failed"]);
      if (error) throw new Error(error.message);

      const view = await buildAutoFollowUpsView(user.ownerId);
      return NextResponse.json({ ok: true, ...view });
    }

    if (body.action === "cancel" || body.action === "pause") {
      if (!targetId) {
        return NextResponse.json({ error: "followUpId is required." }, { status: 400 });
      }
      const { error } = await supabaseServer
        .from("scheduled_followups")
        .update({
          status: "cancelled",
          scheduled_for: null,
          processing_started_at: null,
          last_send_error: CANCELLED_MANUAL_MARKER,
          updated_at: nowIso,
        } as never)
        .eq("owner_id", user.ownerId)
        .eq("id", targetId)
        .in("status", ["scheduled", "failed"]);
      if (error) throw new Error(error.message);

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

      const { error: upErr } = await supabaseServer
        .from("scheduled_followups")
        .update({
          status: "scheduled",
          scheduled_for: scheduledFor,
          ...(scheduleTimezone ? { schedule_timezone: scheduleTimezone } : {}),
          schedule_reason: scheduleReason,
          processing_started_at: null,
          last_send_error: null,
          updated_at: nowIso,
        } as never)
        .eq("owner_id", user.ownerId)
        .eq("id", targetId)
        .in("status", ["failed", "cancelled", "scheduled"]);
      if (upErr) throw new Error(upErr.message);

      const view = await buildAutoFollowUpsView(user.ownerId);
      return NextResponse.json({ ok: true, ...view });
    }

    if (body.action === "stop") {
      const leadId = typeof body.leadId === "string" ? body.leadId.trim() : "";
      if (!leadId) {
        return NextResponse.json({ error: "leadId is required." }, { status: 400 });
      }

      await supabaseServer
        .from("leads")
        .update({ status: "suppressed", updated_at: nowIso } as never)
        .eq("owner_id", user.ownerId)
        .eq("id", leadId);

      await supabaseServer
        .from("scheduled_followups")
        .update({
          status: "cancelled",
          scheduled_for: null,
          processing_started_at: null,
          last_send_error: STOPPED_MANUAL_MARKER,
          updated_at: nowIso,
        } as never)
        .eq("owner_id", user.ownerId)
        .eq("lead_id", leadId)
        .in("status", ["scheduled", "sending", "failed"]);

      const view = await buildAutoFollowUpsView(user.ownerId);
      return NextResponse.json({ ok: true, ...view });
    }

    return NextResponse.json({ error: "Unsupported follow-up action." }, { status: 400 });
  } catch (err) {
    return handleApiError(err, "/api/follow-ups");
  }
}
