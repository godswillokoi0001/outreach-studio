import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import {
  buildAutoFollowUpsView,
  getAutoFollowUpSettings,
  PAUSED_REASON_MARKER,
  saveAutoFollowUpSettings,
  type AutoFollowUpSettings,
} from "@/lib/followups/auto-sequence";
import { verifyRequest } from "@/lib/server-auth";
import { supabaseServer } from "@/lib/supabase-server";

export const dynamic = "force-dynamic";
export const maxDuration = 20;

export async function GET(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const settings = await getAutoFollowUpSettings(user.ownerId);
    return NextResponse.json(
      { ok: true, settings },
      { headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  } catch (err) {
    return handleApiError(err, "/api/follow-ups/settings");
  }
}

export async function PUT(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const patch = (await req.json().catch(() => ({}))) as Partial<AutoFollowUpSettings>;
    const settings = await saveAutoFollowUpSettings(user.ownerId, patch);

    if (supabaseServer && settings.autoFollowUpEnabled === false) {
      await supabaseServer
        .from("messages")
        .update({
          status: "approved",
          scheduled_for: null,
          schedule_timezone: null,
          schedule_reason: PAUSED_REASON_MARKER,
          processing_started_at: null,
          updated_at: new Date().toISOString(),
        } as never)
        .eq("owner_id", user.ownerId)
        .eq("kind", "followup")
        .eq("status", "scheduled");
    }

    const view = await buildAutoFollowUpsView(user.ownerId);
    return NextResponse.json({
      ok: true,
      settings,
      view,
    });
  } catch (err) {
    return handleApiError(err, "/api/follow-ups/settings");
  }
}

export const POST = PUT;
