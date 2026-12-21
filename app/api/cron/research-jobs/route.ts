import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "@/lib/crypto";
import { driveDueResearchJobs } from "@/lib/research-jobs-server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
export const runtime = "nodejs";

/**
 * Server-side research-job continuation: drives queued/running durable
 * research jobs so a batch finishes even after the tab closes. Same
 * CRON_SECRET auth as /api/cron/process-scheduled. Paused and cancelled
 * jobs are never touched. Point an external scheduler (cron-job.org) at
 * this URL every few minutes; the daily Vercel cron is only a backstop.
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
      {
        error:
          "Unauthorized. Set CRON_SECRET on the deployment and send it as `Authorization: Bearer <secret>`.",
      },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  }
  try {
    const summary = await driveDueResearchJobs();
    return NextResponse.json(
      { ok: summary.errors.length === 0, ...summary, at: new Date().toISOString() },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("[cron/research-jobs] failed:", error);
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

export async function GET(req: NextRequest) {
  return handle(req);
}

export async function POST(req: NextRequest) {
  return handle(req);
}
