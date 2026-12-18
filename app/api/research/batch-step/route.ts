import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { RESEARCH_BATCH_CHUNK_SIZE } from "@/lib/research-batch";
import { RESEARCH_JOB_MAX_ITEMS } from "@/lib/research-jobs";
import {
  cancelResearchJob,
  claimAndProcessResearchJob,
  createOrResumeResearchJob,
  getResearchJobStatus,
  pauseResearchJob,
} from "@/lib/research-jobs-server";
import { researchBatchStep } from "@/lib/research-batch-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Durable bulk research endpoint.
 *
 * Actions:
 *   start / resume  create or resume a job and add the requested leads
 *   step            claim up to 3 due leads with a lease and process them
 *   status          persisted job progress + failed/skipped leads
 *   pause / stop    stop claiming work; queued leads stay for resume
 *   cancel          cancel the job and every unprocessed lead in it
 *
 * Legacy `{ leadIds }` calls without an action still work and now run through
 * a durable job too.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as {
      action?: unknown;
      jobId?: unknown;
      campaignId?: unknown;
      leadIds?: unknown;
      limit?: unknown;
    };
    const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
    const jobId = typeof body.jobId === "string" ? body.jobId.trim() : "";
    const campaignId = typeof body.campaignId === "string" ? body.campaignId.trim() : "";
    const leadIds = Array.isArray(body.leadIds)
      ? body.leadIds.map((id) => String(id ?? "").trim()).filter(Boolean)
      : [];
    const requestedLimit = Number(body.limit);
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(Math.floor(requestedLimit), RESEARCH_BATCH_CHUNK_SIZE)
      : RESEARCH_BATCH_CHUNK_SIZE;

    if (leadIds.length > RESEARCH_BATCH_CHUNK_SIZE && (action === "" || action === "step")) {
      return NextResponse.json(
        { error: `Send at most ${RESEARCH_BATCH_CHUNK_SIZE} leads per batch step.` },
        { status: 400 },
      );
    }
    if (leadIds.length > RESEARCH_JOB_MAX_ITEMS) {
      return NextResponse.json(
        { error: `A research job can hold at most ${RESEARCH_JOB_MAX_ITEMS} leads.` },
        { status: 400 },
      );
    }

    if (action === "status") {
      if (!jobId) return NextResponse.json({ error: "jobId is required." }, { status: 400 });
      const status = await getResearchJobStatus({ ownerId: user.ownerId, jobId });
      return NextResponse.json(status, { headers: { "Cache-Control": "no-store" } });
    }

    if (action === "pause" || action === "stop") {
      if (!jobId) return NextResponse.json({ error: "jobId is required." }, { status: 400 });
      const job = await pauseResearchJob({ ownerId: user.ownerId, jobId });
      return NextResponse.json({ job }, { headers: { "Cache-Control": "no-store" } });
    }

    if (action === "cancel") {
      if (!jobId) return NextResponse.json({ error: "jobId is required." }, { status: 400 });
      const job = await cancelResearchJob({ ownerId: user.ownerId, jobId });
      return NextResponse.json({ job }, { headers: { "Cache-Control": "no-store" } });
    }

    if (action === "start" || action === "resume") {
      if (!jobId && leadIds.length === 0) {
        return NextResponse.json({ error: "Select at least one lead to research." }, { status: 400 });
      }
      const started = await createOrResumeResearchJob({
        ownerId: user.ownerId,
        campaignId: campaignId || null,
        leadIds,
        jobId: jobId || null,
      });
      return NextResponse.json(started, { headers: { "Cache-Control": "no-store" } });
    }

    if (action === "step" || jobId) {
      if (!jobId) return NextResponse.json({ error: "jobId is required." }, { status: 400 });
      const step = await claimAndProcessResearchJob({
        ownerId: user.ownerId,
        jobId,
        limit,
        signal: req.signal,
      });
      return NextResponse.json(step, { headers: { "Cache-Control": "no-store" } });
    }

    // Legacy chunk path without an explicit action.
    if (leadIds.length === 0) {
      return NextResponse.json({ error: "Select at least one lead to research." }, { status: 400 });
    }
    if (leadIds.length > RESEARCH_BATCH_CHUNK_SIZE) {
      return NextResponse.json(
        { error: `Send at most ${RESEARCH_BATCH_CHUNK_SIZE} leads per batch step.` },
        { status: 400 },
      );
    }
    const outcome = await researchBatchStep({
      ownerId: user.ownerId,
      leadIds,
      campaignId: campaignId || null,
      signal: req.signal,
    });
    return NextResponse.json(outcome, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return handleApiError(err);
  }
}
