import { NextRequest, NextResponse } from "next/server";
import { extractWorkspaceToken, handleApiError } from "@/lib/api-helpers";
import { fixAndRerunFailedMessages } from "@/lib/fix-and-rerun-server";
import { verifyRequest } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Smart "Fix & Re-run" endpoint for failed/bounced emails.
 *
 * Accepts `{ messageIds: string[] }` (supports single email OR chunked bulk
 * "Fix & Re-run All Failed"):
 *   1. Diagnoses the exact failure & excludes previously bounced addresses.
 *   2. Automatically searches for and replaces invalid/bounced/guessed emails.
 *   3. Repairs greeting/sign-off/copy issues to pass the 5-stage protocol.
 *   4. Sends immediately if inside the prospect's local prime window (and under
 *      daily cap), OR schedules into their next non-colliding prime window.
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
      messageIds?: unknown;
      mode?: unknown;
      attempt?: unknown;
      maxAttempts?: unknown;
    };

    const messageIds = Array.isArray(body.messageIds)
      ? body.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean).slice(0, 10)
      : undefined;
    const mode = body.mode === "approve_only" ? "approve_only" : "send_or_schedule";
    const attempt = Number.isFinite(Number(body.attempt)) ? Number(body.attempt) : 1;
    const maxAttempts = Number.isFinite(Number(body.maxAttempts)) ? Number(body.maxAttempts) : 8;

    const result = await fixAndRerunFailedMessages({
      ownerId: user.ownerId,
      messageIds,
      gmailToken,
      mode,
      attempt,
      maxAttempts,
    });

    return NextResponse.json(result, {
      headers: { "Cache-Control": "private, no-store, max-age=0" },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
