import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "@/lib/crypto";
import { processAutopilotTick } from "@/lib/autopilot/worker";
import { listRunnableMissions } from "@/lib/autopilot/queue";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
export const runtime = "nodejs";

/**
 * Cron driver for autopilot missions. Point cron-job.org (or GitHub Actions) at
 * this route every 2 minutes with `Authorization: Bearer $CRON_SECRET`. It keeps
 * sleeping missions moving while the user's browser is closed, and each call
 * processes one short tick per runnable mission.
 */
function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET?.trim() ?? "";
  if (!secret) return false;
  const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  const header = (req.headers.get("x-cron-secret") ?? "").trim();
  return Boolean(
    (bearer && timingSafeEqual(bearer, secret)) || (header && timingSafeEqual(header, secret)),
  );
}

async function handle(req: NextRequest) {
  if (!authorized(req)) {
    return NextResponse.json(
      { error: "Unauthorized. Set CRON_SECRET and send it as `Authorization: Bearer <secret>`." },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  }
  try {
    const missions = await listRunnableMissions(3);
    const results = [];
    for (const mission of missions) {
      results.push(await processAutopilotTick({ missionId: mission.id, maxItems: 2 }));
    }
    return NextResponse.json(
      { ok: true, missions: missions.length, results, at: new Date().toISOString() },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("[cron/autopilot] failed:", error);
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

export async function POST(req: NextRequest) {
  return handle(req);
}

export async function GET(req: NextRequest) {
  return handle(req);
}
