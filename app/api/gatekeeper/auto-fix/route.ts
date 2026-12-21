import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { applyGatekeeperFixes } from "@/lib/gatekeeper/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * The "Auto-Fix Now" fallback. A held email whose first fix attempt timed out
 * is rebuilt here from the verified research, verified through Layer 1 and
 * Layer 2, applied, and only returned when it genuinely passes.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as {
      messageIds?: unknown;
      intent?: unknown;
    };
    const messageIds = Array.isArray(body.messageIds)
      ? body.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean)
      : [];
    const intent = body.intent === "schedule" || body.intent === "approve" ? body.intent : "send";
    if (messageIds.length > 50) {
      return NextResponse.json(
        { error: "Check at most 50 emails at a time so each one gets a full Gatekeeper inspection." },
        { status: 400 },
      );
    }
    if (messageIds.length === 0) {
      return NextResponse.json({ error: "Select at least one held email." }, { status: 400 });
    }

    // One repair pass only. This route used to run a full inspection AND
    // then apply-fix in the same 60s request; the pair routinely timed out,
    // the client retried, and attempts never incremented because apply was
    // never reached. applyGatekeeperFixes generates a verified fix itself
    // when no stored suggestion passes, and records the attempt first.
    const result = await applyGatekeeperFixes({ ownerId: user.ownerId, messageIds, intent });
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return handleApiError(err);
  }
}
