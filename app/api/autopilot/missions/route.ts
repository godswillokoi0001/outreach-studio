import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { listAutopilotMissions } from "@/lib/autopilot/queue";
import { createAutopilotMission } from "@/lib/autopilot/queue";
import { AUTOPILOT_GOALS, defaultMissionTitle, isAutopilotGoal } from "@/lib/autopilot/plan";
import type { AutopilotGoal } from "@/lib/autopilot/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const missions = await listAutopilotMissions(user.ownerId, 5);
    return NextResponse.json({ missions }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return handleApiError(err);
  }
}

/**
 * Start a mission. The caller either names emails or gives a status/campaign and
 * the queue snapshots every eligible email into durable items.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as {
      goal?: unknown;
      campaignId?: unknown;
      sourceStatus?: unknown;
      messageIds?: unknown;
      title?: unknown;
    };
    const goal: AutopilotGoal = isAutopilotGoal(body.goal) ? body.goal : "full_to_approved";
    if (!(AUTOPILOT_GOALS as string[]).includes(goal)) {
      return NextResponse.json({ error: "Choose a valid mission goal." }, { status: 400 });
    }
    const messageIds = Array.isArray(body.messageIds)
      ? body.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean)
      : [];
    const campaignId = typeof body.campaignId === "string" && body.campaignId.trim() ? body.campaignId.trim() : null;
    const sourceStatus =
      typeof body.sourceStatus === "string" && body.sourceStatus.trim() ? body.sourceStatus.trim() : "pending_approval";

    const { mission, itemCount } = await createAutopilotMission({
      ownerId: user.ownerId,
      goal,
      campaignId,
      sourceStatus,
      messageIds,
      title: typeof body.title === "string" ? body.title : undefined,
    });

    return NextResponse.json(
      {
        mission,
        itemCount,
        title: mission.title || defaultMissionTitle(goal, itemCount),
        message: `On it — ${itemCount} email${itemCount === 1 ? "" : "s"} queued. You can close this tab; the mission keeps going.`,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return handleApiError(err);
  }
}
