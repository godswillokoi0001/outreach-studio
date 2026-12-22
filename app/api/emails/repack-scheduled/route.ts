import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { repackScheduledMessagesForOwner } from "@/lib/scheduler-server";
import { verifyRequest } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Tightens genuinely unsent `status = 'scheduled'` rows (with `gmail_id IS NULL`)
 * for the authenticated owner by separating same-minute collisions into
 * 1-minute gaps. Never moves an email earlier than its stored
 * `scheduled_for` prime-window instant.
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
