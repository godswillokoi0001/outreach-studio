import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import {
  buildAutoFollowUpsView,
  buildSameThreadSubject,
  getAutoFollowUpSettings,
  PAUSED_REASON_MARKER,
  STOPPED_MANUAL_MARKER,
  triggerAutoFollowUpAfterSend,
} from "@/lib/followups/auto-sequence";
import { enforceSingleCanonicalSignOff } from "@/lib/outreach-rules";
import { snapFollowupToPrimeWindow } from "@/lib/scheduler-plan";
import { verifyRequest } from "@/lib/server-auth";
import { supabaseServer } from "@/lib/supabase-server";
import type { Campaign, Lead, Settings } from "@/lib/types";
import { DEFAULT_SETTINGS } from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

function isMissingColumnErr(err: unknown): boolean {
  const msg = String((err as { message?: string } | null)?.message ?? "").toLowerCase();
  const code = String((err as { code?: string } | null)?.code ?? "").toLowerCase();
  return code === "42703" || code === "pgrst204" || (msg.includes("column") && msg.includes("does not exist"));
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
      action?: "on_send" | "update_message" | "pause" | "resume" | "stop";
      messageId?: string;
      leadId?: string;
      subject?: string;
      body?: string;
    };

    if (body.action === "on_send") {
      if (!body.messageId) {
        return NextResponse.json({ error: "messageId is required." }, { status: 400 });
      }
      const result = await triggerAutoFollowUpAfterSend({
        ownerId: user.ownerId,
        sentMessageId: body.messageId,
      });
      return NextResponse.json({ ok: true, result });
    }

    if (!supabaseServer) {
      return NextResponse.json({ error: "Server database unavailable." }, { status: 500 });
    }

    const nowIso = new Date().toISOString();

    if (body.action === "update_message") {
      const messageId = typeof body.messageId === "string" ? body.messageId.trim() : "";
      const nextBodyRaw = typeof body.body === "string" ? body.body.trim() : "";
      const nextSubjectRaw = typeof body.subject === "string" ? body.subject.trim() : "";
      if (!messageId || !nextBodyRaw) {
        return NextResponse.json({ error: "messageId and non-empty body are required." }, { status: 400 });
      }

      const { data: settingsRow } = await supabaseServer
        .from("settings")
        .select("sender_name, sender_company, sender_role")
        .eq("owner_id", user.ownerId)
        .maybeSingle();
      const settings: Settings = {
        ...DEFAULT_SETTINGS,
        ...((settingsRow as Partial<Settings> | null) ?? {}),
      };
      const cleanBody = enforceSingleCanonicalSignOff(nextBodyRaw, settings.sender_name || "", {
        company: settings.sender_company,
        role: settings.sender_role,
      });
      const cleanSubject = nextSubjectRaw ? buildSameThreadSubject(nextSubjectRaw) : undefined;

      const patch: Record<string, unknown> = {
        body: cleanBody,
        updated_at: nowIso,
      };
      if (cleanSubject) patch.subject = cleanSubject;

      const { error } = await supabaseServer
        .from("messages")
        .update(patch as never)
        .eq("owner_id", user.ownerId)
        .eq("id", messageId)
        .in("status", ["scheduled", "approved", "pending_approval"]);
      if (error) throw new Error(error.message);

      const view = await buildAutoFollowUpsView(user.ownerId);
      return NextResponse.json({ ok: true, ...view });
    }

    if (body.action === "pause") {
      const messageId = typeof body.messageId === "string" ? body.messageId.trim() : "";
      if (!messageId) {
        return NextResponse.json({ error: "messageId is required." }, { status: 400 });
      }

      const basePatch = {
        status: "approved",
        scheduled_for: null,
        schedule_timezone: null,
        schedule_reason: PAUSED_REASON_MARKER,
        processing_started_at: null,
        updated_at: nowIso,
      };
      const { error } = await supabaseServer
        .from("messages")
        .update({ ...basePatch, gatekeeper_report: { autoFollowUpPaused: true } } as never)
        .eq("owner_id", user.ownerId)
        .eq("id", messageId)
        .eq("kind", "followup")
        .in("status", ["scheduled", "approved"]);
      if (error) {
        if (!isMissingColumnErr(error)) throw new Error(error.message);
        const retry = await supabaseServer
          .from("messages")
          .update(basePatch as never)
          .eq("owner_id", user.ownerId)
          .eq("id", messageId)
          .eq("kind", "followup")
          .in("status", ["scheduled", "approved"]);
        if (retry.error) throw new Error(retry.error.message);
      }

      const view = await buildAutoFollowUpsView(user.ownerId);
      return NextResponse.json({ ok: true, ...view });
    }

    if (body.action === "resume") {
      const messageId = typeof body.messageId === "string" ? body.messageId.trim() : "";
      if (!messageId) {
        return NextResponse.json({ error: "messageId is required." }, { status: 400 });
      }

      const { data: msgRow, error: msgErr } = await supabaseServer
        .from("messages")
        .select("id, lead_id, campaign_id, step")
        .eq("owner_id", user.ownerId)
        .eq("id", messageId)
        .eq("kind", "followup")
        .maybeSingle();
      if (msgErr) throw new Error(msgErr.message);
      if (!msgRow) {
        return NextResponse.json({ error: "Follow-up message not found." }, { status: 404 });
      }

      const leadId = String((msgRow as { lead_id?: string }).lead_id ?? "");
      const campaignId = (msgRow as { campaign_id?: string | null }).campaign_id ?? null;
      const step = Number((msgRow as { step?: number }).step ?? 2);

      const [leadRes, campRes, sentRes, autoSettings] = await Promise.all([
        supabaseServer
          .from("leads")
          .select("id, business, location, category, tags, status")
          .eq("owner_id", user.ownerId)
          .eq("id", leadId)
          .maybeSingle(),
        campaignId
          ? supabaseServer
              .from("campaigns")
              .select("id, send_window_start, send_window_end, send_days")
              .eq("owner_id", user.ownerId)
              .eq("id", campaignId)
              .maybeSingle()
          : Promise.resolve({ data: null }),
        supabaseServer
          .from("messages")
          .select("sent_at")
          .eq("owner_id", user.ownerId)
          .eq("lead_id", leadId)
          .eq("status", "sent")
          .not("gmail_id", "is", null)
          .order("sent_at", { ascending: false })
          .limit(1),
        getAutoFollowUpSettings(user.ownerId),
      ]);

      const lead = (leadRes.data ?? { id: leadId }) as Lead;
      const campaign = (campRes.data ?? null) as Campaign | null;
      const latestSentAt = (sentRes.data?.[0] as { sent_at?: string } | undefined)?.sent_at ?? "";
      const followupIdx = Math.max(0, step - 2);
      const gapDays = autoSettings.cadenceDays[followupIdx] ?? 3;
      const baseMs = Date.parse(latestSentAt);
      const earliestDueMs = Number.isFinite(baseMs)
        ? Math.max(Date.now() + 2 * 60_000, baseMs + gapDays * 86_400_000)
        : Date.now() + 2 * 60_000;

      const snap = snapFollowupToPrimeWindow({
        lead,
        campaign,
        earliestDueMs,
        now: new Date(),
      });

      const resumePatch = {
        status: "scheduled",
        scheduled_for: snap.scheduledFor,
        schedule_timezone: snap.timeZone,
        schedule_reason: snap.reason,
        processing_started_at: null,
        error: null,
        updated_at: nowIso,
      };
      const { error: upErr } = await supabaseServer
        .from("messages")
        .update({ ...resumePatch, gatekeeper_report: null } as never)
        .eq("owner_id", user.ownerId)
        .eq("id", messageId);
      if (upErr) {
        if (!isMissingColumnErr(upErr)) throw new Error(upErr.message);
        const retry = await supabaseServer
          .from("messages")
          .update(resumePatch as never)
          .eq("owner_id", user.ownerId)
          .eq("id", messageId);
        if (retry.error) throw new Error(retry.error.message);
      }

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
        .from("messages")
        .update({
          status: "failed",
          scheduled_for: null,
          schedule_timezone: null,
          schedule_reason: null,
          processing_started_at: null,
          error: STOPPED_MANUAL_MARKER,
          updated_at: nowIso,
        } as never)
        .eq("owner_id", user.ownerId)
        .eq("lead_id", leadId)
        .eq("kind", "followup")
        .in("status", ["pending_approval", "approved", "scheduled", "sending"]);

      const view = await buildAutoFollowUpsView(user.ownerId);
      return NextResponse.json({ ok: true, ...view });
    }

    return NextResponse.json({ error: "Unsupported follow-up action." }, { status: 400 });
  } catch (err) {
    return handleApiError(err, "/api/follow-ups");
  }
}
