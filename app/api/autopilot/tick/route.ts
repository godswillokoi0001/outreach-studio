import { NextRequest, NextResponse } from "next/server";
import { extractErrorMessage, handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { processAutopilotTick } from "@/lib/autopilot/worker";
import {
  clearAutopilotFailures,
  getAutopilotMission,
  recordAutopilotFatalError,
} from "@/lib/autopilot/queue";
import { isFatalTickError } from "@/lib/autopilot/plan";
import type { AutopilotTickResult } from "@/lib/autopilot/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Browser driver: the Review page nudges the mission while it is open. The cron
 * route drives the same worker so a closed tab never stops the mission.
 *
 * A fatal crash inside a tick is answered with 200 and a paused mission instead
 * of an error status: the page shows one inline message with Retry/Stop, and the
 * shared request helper never fires a "Something went wrong" toast every 5s.
 */
export async function POST(req: NextRequest) {
  let user: Awaited<ReturnType<typeof verifyRequest>>;
  try {
    user = await verifyRequest(req);
  } catch (err) {
    return handleApiError(err);
  }

  let missionId: string | undefined;
  try {
    const body = (await req.json().catch(() => ({}))) as { missionId?: unknown; maxItems?: unknown };
    missionId = typeof body.missionId === "string" && body.missionId.trim() ? body.missionId.trim() : undefined;
    const requested = Number(body.maxItems);
    const maxItems = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 3) : 2;
    const result = await processAutopilotTick({ ownerId: user.ownerId, missionId, maxItems });

    let mission = null;
    if (missionId) {
      mission = await getAutopilotMission(user.ownerId, missionId).catch(() => null);
      if (result.ok && mission) {
        // Streak reset: one clean tick means the crash is gone.
        await clearAutopilotFailures(user.ownerId, mission).catch(() => undefined);
      }
    }
    return NextResponse.json(
      { ...result, mission },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    if (missionId && isFatalTickError(err)) {
      const message = extractErrorMessage(err);
      const paused = await recordAutopilotFatalError({
        ownerId: user.ownerId,
        missionId,
        error: message,
      }).catch(() => null);
      const result: AutopilotTickResult = {
        ok: false,
        missions: [missionId],
        processed: 0,
        completed: 0,
        held: 0,
        failed: 0,
        autoRepaired: 0,
        coolingDown: false,
        message,
        error: message,
        paused: paused?.status === "paused",
      };
      return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
    }
    return handleApiError(err);
  }
}
