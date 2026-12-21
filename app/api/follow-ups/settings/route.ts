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
      {
        ok: !settings.settingsUnavailable,
        settings,
        ...(settings.settingsUnavailable
          ? { warning: "Follow-up settings could not be read; automatic follow-ups are paused until they can be." }
          : {}),
      },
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

    let legacyPaused = 0;
    let followupsHeldByToggle = 0;
    if (settings.autoFollowUpEnabled === false) {
      if (!supabaseServer) throw new Error("Server database unavailable.");
      const { data: pausedRows, error: pauseError } = await supabaseServer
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
        .eq("status", "scheduled")
        .select("id");
      if (pauseError) throw new Error(`Could not pause legacy follow-ups: ${pauseError.message}`);
      legacyPaused = Array.isArray(pausedRows) ? pausedRows.length : 0;
      // Lane 2 rows stay scheduled but the worker checks the toggle before
      // claiming, so they will not send while disabled and resume cleanly
      // when re-enabled. Count them so the response is honest about scope.
      const { count, error: countError } = await supabaseServer
        .from("scheduled_followups")
        .select("id", { count: "exact", head: true })
        .eq("owner_id", user.ownerId)
        .eq("status", "scheduled");
      if (countError) throw new Error(`Could not count scheduled follow-ups: ${countError.message}`);
      followupsHeldByToggle = count ?? 0;
    }

    const view = await buildAutoFollowUpsView(user.ownerId);
    return NextResponse.json({
      ok: true,
      settings,
      legacyPaused,
      followupsHeldByToggle,
      view,
    });
  } catch (err) {
    return handleApiError(err, "/api/follow-ups/settings");
  }
}

export const POST = PUT;
