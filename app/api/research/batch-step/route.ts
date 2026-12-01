import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { RESEARCH_BATCH_CHUNK_SIZE } from "@/lib/research-batch";
import { researchBatchStep } from "@/lib/research-batch-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * One micro-chunk of a batch research run (at most 3 leads). The client sends
 * the next chunk when this returns, so a 100-lead campaign never has to fit in
 * a single serverless request and progress is saved lead by lead.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as { leadIds?: unknown };
    const leadIds = Array.isArray(body.leadIds)
      ? body.leadIds.map((id) => String(id ?? "").trim()).filter(Boolean)
      : [];
    if (leadIds.length === 0) {
      return NextResponse.json({ error: "Select at least one lead to research." }, { status: 400 });
    }
    if (leadIds.length > RESEARCH_BATCH_CHUNK_SIZE) {
      return NextResponse.json(
        { error: `Send at most ${RESEARCH_BATCH_CHUNK_SIZE} leads per batch step.` },
        { status: 400 },
      );
    }
    const outcome = await researchBatchStep({ ownerId: user.ownerId, leadIds });
    return NextResponse.json(outcome, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return handleApiError(err);
  }
}
