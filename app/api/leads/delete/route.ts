import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { DeleteLeadError, permanentlyDeleteLead } from "@/lib/delete-lead-server";
import { verifyRequest } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Permanently delete one prospect with its emails, scheduled follow-ups,
 * replies and history. The owner is resolved from the verified session;
 * nothing in the body can point the delete at another account.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as { leadId?: unknown };
    const leadId = typeof body.leadId === "string" ? body.leadId.trim() : "";
    if (!leadId) {
      return NextResponse.json(
        { error: "A prospect id is required to delete it." },
        { status: 400 },
      );
    }

    const result = await permanentlyDeleteLead({ ownerId: user.ownerId, leadId });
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
