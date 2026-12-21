import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { inspectGatekeeperBatch } from "@/lib/gatekeeper/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** At most 4 emails per request: fast enough for any free provider tier. */
const MAX_PER_CHUNK = 4;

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
    if (messageIds.length === 0) {
      return NextResponse.json({ error: "Select at least one email to check." }, { status: 400 });
    }
    if (messageIds.length > MAX_PER_CHUNK) {
      return NextResponse.json(
        { error: `Send at most ${MAX_PER_CHUNK} emails per Gatekeeper chunk.` },
        { status: 400 },
      );
    }
    const result = await inspectGatekeeperBatch({
      ownerId: user.ownerId,
      messageIds,
      intent,
    });
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return handleApiError(err);
  }
}
