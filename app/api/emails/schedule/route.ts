import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { scheduleEmailsForBestWindows } from "@/lib/scheduler-server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Schedule approved emails into each prospect's next local prime window.
 *
 * Runs `verifyOrRecoverRealEmail` on every target first so guessed, invalid,
 * or bounced emails are replaced with a verified live-site address before a
 * slot is booked.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as {
      campaignId?: string;
      messageIds?: string[];
      limit?: number;
    };

    const result = await scheduleEmailsForBestWindows(user.ownerId, {
      campaignId: typeof body.campaignId === "string" && body.campaignId.trim() ? body.campaignId.trim() : undefined,
      messageIds: Array.isArray(body.messageIds)
        ? body.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean)
        : undefined,
      limit: typeof body.limit === "number" && Number.isFinite(body.limit) ? body.limit : undefined,
    });

    return NextResponse.json(
      { ok: true, ...result },
      { headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  } catch (err) {
    return handleApiError(err);
  }
}
