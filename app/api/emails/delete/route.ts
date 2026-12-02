import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { permanentlyDeleteMessages } from "@/lib/delete-emails-server";
import { verifyRequest } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Permanently delete emails (and any autopilot_mission_items / open-tracking /
 * Studio workspace references) so unfixable or rejected rows never come back.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as {
      messageIds?: unknown;
      deleteUncontactableLead?: unknown;
    };

    const messageIds = Array.isArray(body.messageIds)
      ? body.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean).slice(0, 500)
      : [];

    if (messageIds.length === 0) {
      return NextResponse.json(
        { error: "Select at least one email to delete." },
        { status: 400 },
      );
    }

    const result = await permanentlyDeleteMessages({
      ownerId: user.ownerId,
      messageIds,
      deleteUncontactableLead: Boolean(body.deleteUncontactableLead),
    });

    return NextResponse.json(result, {
      headers: { "Cache-Control": "private, no-store, max-age=0" },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
