import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { resolveAndPromote, type PromoteItemInput, type PromoteTargetStatus } from "@/lib/promote-server";
import { MAX_PROCESS_ATTEMPTS } from "@/lib/resilience/policy";
import { verifyRequest } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Chunk-safe, self-healing promotion endpoint.
 *
 * The Studio sends 2-3 items per request. Each item is repaired, protocol
 * checked, re-researched and rewritten as needed, then saved as `approved` or
 * `scheduled`. Items that need another pass come back in `needsAnotherPass` and
 * the client calls this route again with just those ids — zero manual clicks.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as {
      items?: Array<{ messageId?: unknown; subject?: unknown; body?: unknown }>;
      targetStatus?: unknown;
      attempt?: unknown;
      maxAttempts?: unknown;
    };

    const targetStatus: PromoteTargetStatus =
      body.targetStatus === "scheduled" ? "scheduled" : "approved";
    const items: PromoteItemInput[] = (Array.isArray(body.items) ? body.items : [])
      .map((item) => ({
        messageId: String(item?.messageId ?? "").trim(),
        subject: typeof item?.subject === "string" ? item.subject : undefined,
        body: typeof item?.body === "string" ? item.body : undefined,
      }))
      .filter((item) => Boolean(item.messageId))
      .slice(0, 5);

    if (items.length === 0) {
      return NextResponse.json(
        { error: "Select at least one email to save or schedule.", code: "protocol_unscoped" },
        { status: 400 },
      );
    }

    const attempt = Number.isFinite(Number(body.attempt)) ? Number(body.attempt) : 1;
    // One flat 8-attempt self-healing budget, shared with the Studio's loop.
    const maxAttempts = Number.isFinite(Number(body.maxAttempts))
      ? Math.min(MAX_PROCESS_ATTEMPTS, Math.max(1, Math.floor(Number(body.maxAttempts))))
      : MAX_PROCESS_ATTEMPTS;

    const result = await resolveAndPromote({
      ownerId: user.ownerId,
      items,
      targetStatus,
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
