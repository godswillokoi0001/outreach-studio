import { NextRequest, NextResponse } from "next/server";
import { verifyRequest } from "@/lib/server-auth";
import { processScheduledBatch } from "@/lib/scheduler-server";
import { supabaseServer } from "@/lib/supabase-server";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Authenticated, owner-scoped due-send trigger used by visible dashboards. */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const payload = (await req.json().catch(() => ({}))) as { limit?: unknown };
    const requested = Number(payload.limit);
    const limit = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 6) : 6;
    const summary = await processScheduledBatch({ ownerId: user.ownerId, limit });
    let nextDueAt: string | null = null;
    if (supabaseServer) {
      const { data } = await supabaseServer
        .from("messages")
        .select("scheduled_for")
        .eq("owner_id", user.ownerId)
        .eq("status", "scheduled")
        .not("scheduled_for", "is", null)
        .order("scheduled_for", { ascending: true })
        .limit(1);
      nextDueAt = (data?.[0] as { scheduled_for?: string | null } | undefined)?.scheduled_for ?? null;
    }
    const dailyCapReached = summary.errors.some((error) => /daily send cap|daily send limit/i.test(error));
    return NextResponse.json({
      ok: summary.errors.length === 0 || summary.sent > 0,
      processed: summary.claimed,
      sentCount: summary.sent,
      skippedReason: summary.errors[0] ?? null,
      dailyCapReached,
      nextDueAt,
      errors: summary.errors,
    }, { headers: { "Cache-Control": "private, no-store, max-age=0" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ ok: false, processed: 0, sentCount: 0, skippedReason: message, dailyCapReached: false, nextDueAt: null, errors: [message] }, { status: 500 });
  }
}
