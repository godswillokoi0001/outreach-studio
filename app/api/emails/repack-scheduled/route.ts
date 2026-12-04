import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { repackScheduledMessagesForOwner } from "@/lib/scheduler-server";
import { verifyRequest } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Re-packs all genuinely unsent `status = 'scheduled'` rows (with `gmail_id IS NULL`)
 * for the authenticated owner into clean 1-minute intervals starting at now + 1 minute.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const result = await repackScheduledMessagesForOwner({ ownerId: user.ownerId });
    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
