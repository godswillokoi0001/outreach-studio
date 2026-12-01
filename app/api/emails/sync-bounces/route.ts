import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { syncGmailBounces } from "@/lib/scheduler-server";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Reconcile Gmail's delivery-failure notices with the sent list.
 *
 * Called when `/sent` loads (and by the scheduled worker before every batch).
 * A bounced message stops being `sent`, and its lead becomes do-not-contact.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const summary = await syncGmailBounces(user.ownerId);
    return NextResponse.json(
      { ok: true, ...summary },
      { headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  } catch (err) {
    return handleApiError(err);
  }
}
