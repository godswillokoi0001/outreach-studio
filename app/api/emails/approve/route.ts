import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { approveMessagesServer, ApprovalError } from "@/lib/approval-server";
import type { BulkApproveScope } from "@/lib/approval";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Bulk approval with three distinct scopes:
 * - selected: exactly the ids the user ticked (no campaign required)
 * - view:     the ids in the current filtered view (no campaign required)
 * - campaign: every awaiting-approval email in one campaign (server-derived)
 * Only Gatekeeper-passed, fully-researched emails are approved; every other
 * email comes back in `skipped` with its reason and accurate counts.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as {
      scope?: unknown;
      ids?: unknown;
      campaignId?: unknown;
    };
    const scope: BulkApproveScope =
      body.scope === "view" || body.scope === "campaign" ? body.scope : "selected";
    const ids = Array.isArray(body.ids)
      ? body.ids.map((id) => String(id ?? "").trim()).filter(Boolean)
      : [];
    const campaignId =
      typeof body.campaignId === "string" && body.campaignId.trim() ? body.campaignId.trim() : null;
    const result = await approveMessagesServer(user.ownerId, { scope, ids, campaignId });
    return NextResponse.json(
      { ok: true, ...result },
      { headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  } catch (err) {
    if (err instanceof ApprovalError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return handleApiError(err);
  }
}
