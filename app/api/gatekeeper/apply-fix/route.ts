import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { applyGatekeeperFixes } from "@/lib/gatekeeper/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Apply the Gatekeeper's suggested fix (or the user's edited copy), re-run the
 * full inspection, and return only the emails that now pass. The caller then
 * performs the intended send/schedule for those exact ids.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as {
      messageIds?: unknown;
      intent?: unknown;
      customEdits?: unknown;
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
    const rawEdits =
      body.customEdits && typeof body.customEdits === "object"
        ? (body.customEdits as Record<string, { subject?: unknown; body?: unknown }>)
        : {};
    const customEdits: Record<string, { subject?: string; body?: string }> = {};
    for (const [id, edit] of Object.entries(rawEdits)) {
      if (!edit || typeof edit !== "object") continue;
      customEdits[id] = {
        ...(typeof edit.subject === "string" ? { subject: edit.subject } : {}),
        ...(typeof edit.body === "string" ? { body: edit.body } : {}),
      };
    }

    const result = await applyGatekeeperFixes({
      ownerId: user.ownerId,
      messageIds,
      intent,
      customEdits,
    });
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return handleApiError(err);
  }
}
