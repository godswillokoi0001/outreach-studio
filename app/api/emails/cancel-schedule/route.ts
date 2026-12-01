import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { cancelScheduledOrCancelledMessages } from "@/lib/cancel-schedule-server";
import { verifyRequest } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Cancel single or bulk scheduled emails (and recover any legacy `cancelled`
 * rows) cleanly back to `approved` with schedule metadata cleared and
 * verified `subject`, `body`, and `to_email` preserved.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as {
      messageIds?: unknown;
      recoverAllCancelled?: unknown;
    };

    const messageIds = Array.isArray(body.messageIds)
      ? body.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean)
      : undefined;
    const recoverAllCancelled = body.recoverAllCancelled === true;

    const result = await cancelScheduledOrCancelledMessages({
      ownerId: user.ownerId,
      messageIds,
      recoverAllCancelled,
    });

    return NextResponse.json(result, {
      headers: { "Cache-Control": "private, no-store, max-age=0" },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
