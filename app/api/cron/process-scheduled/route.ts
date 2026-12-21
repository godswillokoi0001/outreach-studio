import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "@/lib/crypto";
import { hasDueScheduledWork, processScheduledBatch } from "@/lib/scheduler-server";
import { workerSummaryHealth } from "@/lib/send-safety";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
export const runtime = "nodejs";

/**
 * Scheduled-send worker (two strictly isolated lanes behind the single URL):
 *   - Lane 1 (`processDueInitialEmails`): initial emails in `public.messages`
 *   - Lane 2 (`processDueFollowUps`): follow-ups in `public.scheduled_followups`
 *
 * Uses the same `/api/cron/process-scheduled` URL and `CRON_SECRET` auth so
 * `cron-job.org` needs zero changes.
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
    const work = await hasDueScheduledWork(now);
    if (!work.anyDue) {
      return NextResponse.json(
        {
          ok: true,
          initialProcessed: 0,
          followupsProcessed: 0,
          processed: 0,
          skippedReason: "no_due_items",
          at: now.toISOString(),
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    const summary = await processScheduledBatch({
      limit,
      now,
      deps: {
        hasDueWork: async () => work,
      },
    });
    // Honest health: ok only when nothing failed/errored/blocked. A run
    // with failures reports ok:false (partial when some sends succeeded)
    // and a 500 so cron monitoring alerts instead of showing green.
    const health = workerSummaryHealth(summary);
    return NextResponse.json(
      {
        ...summary,
        ok: health.ok,
        partial: health.partial,
        initialProcessed: summary.initialProcessed ?? 0,
        followupsProcessed: summary.followupsProcessed ?? 0,
        processed: summary.claimed,
        at: new Date().toISOString(),
      },
      { status: health.ok ? 200 : 500, headers: { "Cache-Control": "no-store" } },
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
