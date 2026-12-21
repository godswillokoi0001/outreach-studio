import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { verifyContactsChunk } from "@/lib/verify-contacts-server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Bulk Verify contacts: one bounded chunk (default 5 prospects) of
 * SMTP/MX + deep-hunt verification for needs-contact leads. The client
 * loops chunks with progress/cancel; each chunk saves as it goes.
 * Owner comes from the verified session only.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as {
      campaignId?: unknown;
      leadIds?: unknown;
      limit?: unknown;
    };
    const result = await verifyContactsChunk({
      ownerId: user.ownerId,
      campaignId: typeof body.campaignId === "string" && body.campaignId ? body.campaignId : null,
      leadIds: Array.isArray(body.leadIds)
        ? body.leadIds.filter((id): id is string => typeof id === "string").slice(0, 50)
        : undefined,
      limit: typeof body.limit === "number" ? body.limit : undefined,
    });
    return NextResponse.json(result, {
      headers: { "Cache-Control": "private, no-store, max-age=0" },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
