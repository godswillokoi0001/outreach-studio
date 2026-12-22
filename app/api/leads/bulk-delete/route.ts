import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { bulkDeleteCleanupLeads } from "@/lib/bulk-delete-leads-server";
import { DeleteLeadError } from "@/lib/delete-lead-server";
import { verifyRequest } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Bulk delete proven disqualified / suppressed / invalid prospects.
 * Owner comes from the verified session; the server re-classifies every
 * proposed id before deleting, so only proven-unfit records can go.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as { leadIds?: unknown };
    const result = await bulkDeleteCleanupLeads({
      ownerId: user.ownerId,
      leadIds: body.leadIds,
    });
    return NextResponse.json(result, {
      headers: { "Cache-Control": "private, no-store, max-age=0" },
    });
  } catch (err) {
    if (err instanceof DeleteLeadError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return handleApiError(err);
  }
}
