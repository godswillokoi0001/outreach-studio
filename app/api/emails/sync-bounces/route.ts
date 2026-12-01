import { NextRequest, NextResponse } from "next/server";
import { extractWorkspaceToken, handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { reconcileSentMessagesWithGmail, type DetectedBounceNoticeInput } from "@/lib/scheduler-server";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Reconcile Sent vs Failed strictly against Gmail (`gmail_id` + `in:anywhere`
 * bounce notices) and purge any false bounce entries from Conversations/Replies.
 *
 * Server-throttled to at most once every 90s per owner unless `detectedBounces`
 * or `force: true` is supplied.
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
      force?: boolean;
    };
    const summary = await reconcileSentMessagesWithGmail(user.ownerId, {
      gmailToken,
      detectedBounces: Array.isArray(body.detectedBounces) ? body.detectedBounces : undefined,
      force: Boolean(body.force),
    });
    return NextResponse.json(
      { ok: true, ...summary },
      { headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  } catch (err) {
    return handleApiError(err);
  }
}
