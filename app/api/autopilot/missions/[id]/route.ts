import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { controlAutopilotMission, getAutopilotMission } from "@/lib/autopilot/queue";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, { params }: Params) {
  try {
    const user = await verifyRequest(req);
    const { id } = await params;
    const mission = await getAutopilotMission(user.ownerId, id);
    if (!mission) return NextResponse.json({ error: "Mission not found." }, { status: 404 });
    return NextResponse.json({ mission }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest, { params }: Params) {
  try {
    const user = await verifyRequest(req);
    const { id } = await params;
    const body = (await req.json().catch(() => ({}))) as { action?: unknown };
    const action = body.action === "pause" || body.action === "resume" || body.action === "stop" ? body.action : null;
    if (!action) {
      return NextResponse.json({ error: "Choose pause, resume or stop." }, { status: 400 });
    }
    const mission = await controlAutopilotMission({ ownerId: user.ownerId, missionId: id, action });
    return NextResponse.json({ mission }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return handleApiError(err);
  }
}
