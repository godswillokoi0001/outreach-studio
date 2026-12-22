import { NextRequest, NextResponse } from "next/server";
import { verifyRequest } from "@/lib/server-auth";
import { processScheduledBatch } from "@/lib/scheduler-server";
import { supabaseServer } from "@/lib/supabase-server";
import { workerSummaryHealth } from "@/lib/send-safety";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Authenticated, owner-scoped due-send trigger used by visible dashboards (both isolated lanes). */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const payload = (await req.json().catch(() => ({}))) as { limit?: unknown };
    const requested = Number(payload.limit);
    const limit = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 8) : 5;
    const sessionGoogleToken = req.headers.get("x-google-token")?.trim() || null;
    const summary = await processScheduledBatch({
      ownerId: user.ownerId,
      limit,
      sessionAccessToken: sessionGoogleToken,
    });
    let nextDueAt: string | null = null;
    if (supabaseServer) {
      const [nextMsgRes, nextFuRes] = await Promise.all([
        supabaseServer
          .from("messages")
          .select("scheduled_for")
          .eq("owner_id", user.ownerId)
          .eq("status", "scheduled")
          .eq("kind", "initial")
          .not("scheduled_for", "is", null)
          .order("scheduled_for", { ascending: true })
          .limit(1),
        supabaseServer
          .from("scheduled_followups")
          .select("scheduled_for")
          .eq("owner_id", user.ownerId)
          .eq("status", "scheduled")
          .not("scheduled_for", "is", null)
          .order("scheduled_for", { ascending: true })
          .limit(1),
      ]);
      const msgDue = (nextMsgRes.data?.[0] as { scheduled_for?: string | null } | undefined)?.scheduled_for ?? null;
      const fuDue = (nextFuRes.data?.[0] as { scheduled_for?: string | null } | undefined)?.scheduled_for ?? null;
      if (msgDue && fuDue) nextDueAt = msgDue < fuDue ? msgDue : fuDue;
      else nextDueAt = msgDue ?? fuDue;
    }
    const dailyCapReached =
      Boolean(summary.dailyCapReached) ||
      summary.errors.some((error) => /daily send cap|daily send limit/i.test(error));
    const blockedReason = summary.blockedReason ?? null;
    return NextResponse.json(
      {
        ok: workerSummaryHealth(summary).ok,
        partial: workerSummaryHealth(summary).partial,
        failed: summary.failed,
        skipped: summary.skipped,
        processed: summary.claimed,
        sentCount: summary.sent,
        initialProcessed: summary.initialProcessed ?? 0,
        followupsProcessed: summary.followupsProcessed ?? 0,
        skippedReason: summary.errors[0] ?? null,
        blockedReason,
        dailyCapReached,
        campaignCapReached: Boolean(summary.campaignCapReached),
        dailyCap: summary.dailyCap ?? null,
        sentToday: summary.sentToday ?? null,
        deferred: summary.deferred ?? summary.rescheduled ?? 0,
        rescheduled: summary.rescheduled,
        nextEligibleAt: summary.nextEligibleAt ?? nextDueAt,
        nextDueAt,
        errors: summary.errors,
      },
      { headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json(
      {
        ok: false,
        processed: 0,
        sentCount: 0,
        skippedReason: message,
        blockedReason: message,
        dailyCapReached: false,
        campaignCapReached: false,
        dailyCap: null,
        sentToday: null,
        deferred: 0,
        rescheduled: 0,
        nextEligibleAt: null,
        nextDueAt: null,
        errors: [message],
      },
      { status: 500 },
    );
  }
}
