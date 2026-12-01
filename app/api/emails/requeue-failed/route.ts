import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { requeueFailedAndHeld } from "@/lib/scheduler-server";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * "Auto-Fix & Re-Queue Failed (N)".
 *
 * Repairs the owner's failed and Gatekeeper-held rows with the same rules a
 * live send uses, then queues the ones that now pass for their prime window.
 * Rows that still cannot pass are left held with their exact reason.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const summary = await requeueFailedAndHeld(user.ownerId);
    return NextResponse.json(
      { ok: true, ...summary },
      { headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  } catch (err) {
    return handleApiError(err);
  }
}
