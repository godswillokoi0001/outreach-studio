import { NextRequest, NextResponse } from "next/server";
import { extractWorkspaceToken, handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { syncGmailBounces, type DetectedBounceNoticeInput } from "@/lib/scheduler-server";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Reconcile Gmail's delivery-failure notices with the sent list and purge any
 * false bounce entries from Conversations/Replies.
 *
 * Called when `/sent` or `/conversations` loads, during inbox reply sync, and
 * by the scheduled worker before every batch. A bounced message moves straight
 * to `failed` with a clear reason & recommended action, and only the bounced
 * email address is blacklisted so recovery can still find a real email.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    let gmailToken: string | null = null;
    try {
      gmailToken = extractWorkspaceToken(req);
    } catch {
      gmailToken = null;
    }
    const body = (await req.json().catch(() => ({}))) as {
      detectedBounces?: DetectedBounceNoticeInput[];
    };
    const summary = await syncGmailBounces(user.ownerId, {
      gmailToken,
      detectedBounces: Array.isArray(body.detectedBounces) ? body.detectedBounces : undefined,
    });
    return NextResponse.json(
      { ok: true, ...summary },
      { headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  } catch (err) {
    return handleApiError(err);
  }
}
