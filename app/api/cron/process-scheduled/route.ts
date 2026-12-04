import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "@/lib/crypto";
import { hasDueScheduledMessages, processScheduledBatch } from "@/lib/scheduler-server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
export const runtime = "nodejs";

/**
 * Scheduled-send worker.
 *
 * Vercel Hobby rejects sub-daily crons at deploy time, so this route is not
 * wired into vercel.json. Call it every 10 minutes from GitHub Actions or every
 * 2 minutes from cron-job.org (see Admin → Scheduled sends), always with
 * `Authorization: Bearer $CRON_SECRET`.
 *
 * GET is accepted for services that can only issue a GET, with the exact same
 * secret check. There is no unauthenticated path.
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

  const requested = Number(req.nextUrl.searchParams.get("limit"));
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 20) : 5;

  try {
    const now = new Date();
    const hasDue = await hasDueScheduledMessages(now);
    if (!hasDue) {
      return NextResponse.json(
        { ok: true, processed: 0, skippedReason: "no_due_messages", at: now.toISOString() },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    const summary = await processScheduledBatch({ limit, now });
    return NextResponse.json(
      { ok: true, ...summary, at: new Date().toISOString() },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("[cron/process-scheduled] failed:", error);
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
