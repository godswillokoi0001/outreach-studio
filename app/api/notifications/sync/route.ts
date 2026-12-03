import { NextRequest, NextResponse } from "next/server";
import { extractWorkspaceToken, handleApiError } from "@/lib/api-helpers";
import { syncGmailRepliesForOwner } from "@/lib/gmail-reply-sync";
import { verifyRequest } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Throttled (>= 60s) Gmail reply & bounce sync for the signed-in owner.
 * Runs automatically when the user's browser tab is visible so new prospect
 * replies surface in the Notification Bell without waiting for manual clicks.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    let accessToken: string | null = null;
    try {
      accessToken = extractWorkspaceToken(req);
    } catch {
      accessToken = null;
    }
    const body = (await req.json().catch(() => ({}))) as { force?: boolean };
    const result = await syncGmailRepliesForOwner(user.ownerId, {
      accessToken,
      force: Boolean(body.force),
    });
    return NextResponse.json(
      { ok: true, ...result },
      { headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  } catch (err) {
    return handleApiError(err, "/api/notifications/sync");
  }
}
