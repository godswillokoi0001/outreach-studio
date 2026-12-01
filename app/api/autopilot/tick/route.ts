import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { processAutopilotTick } from "@/lib/autopilot/worker";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Browser driver: the Review page nudges the mission while it is open. The cron
 * route drives the same worker so a closed tab never stops the mission.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as { missionId?: unknown; maxItems?: unknown };
    const missionId = typeof body.missionId === "string" && body.missionId.trim() ? body.missionId.trim() : undefined;
    const requested = Number(body.maxItems);
    const maxItems = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 3) : 2;
    const result = await processAutopilotTick({ ownerId: user.ownerId, missionId, maxItems });
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return handleApiError(err);
  }
}
