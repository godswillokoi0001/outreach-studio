import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { approveRewrittenMessages, rewriteEmailsForOperator } from "@/lib/email-rewrite-server";
import {
  buildOperatorBatchPlan,
  OPERATOR_BATCH_STAGGER_MS,
  type OperatorBatchStepOutcome,
} from "@/lib/operator-batch";
import { addOperatorLeadsToCampaign, setOperatorMessageStatuses } from "@/lib/operator-batch-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * One micro-chunk of an Operator bulk job (at most 3 ids, enforced by the
 * plan). Keeping each request short is what lets a 50-email research/rewrite
 * finish without hitting the serverless timeout or a provider rate limit.
 *
 * Every item is persisted before the next one starts, a failed item is retried
 * once and then reported as skipped, and the batch keeps going.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as {
      jobType?: unknown;
      itemIds?: unknown;
      keepInStatus?: unknown;
      targetStatus?: unknown;
      campaignId?: unknown;
      instruction?: unknown;
      chunkSize?: unknown;
    };

    let plan;
    try {
      plan = buildOperatorBatchPlan({
        jobType: body.jobType,
        itemIds: body.itemIds,
        keepInStatus: body.keepInStatus ?? body.targetStatus,
        campaignId: body.campaignId,
        instruction: body.instruction,
        chunkSize: body.chunkSize,
      });
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Invalid batch plan." },
        { status: 400 },
      );
    }

    if (plan.itemIds.length > 3) {
      return NextResponse.json(
        { error: "Send at most 3 items per batch step." },
        { status: 400 },
      );
    }

    if (plan.jobType === "update_status") {
      const outcome = await setOperatorMessageStatuses({
        ownerId: user.ownerId,
        messageIds: plan.itemIds,
        status: plan.keepInStatus === "approved" ? "approved" : "pending_approval",
      });
      return NextResponse.json({ ...outcome, done: true }, { headers: { "Cache-Control": "no-store" } });
    }

    if (plan.jobType === "add_leads_to_campaign") {
      const outcome = await addOperatorLeadsToCampaign({
        ownerId: user.ownerId,
        leadIds: plan.itemIds,
        campaignId: plan.campaignId ?? "",
      });
      return NextResponse.json({ ...outcome, done: true }, { headers: { "Cache-Control": "no-store" } });
    }

    // research_and_rewrite: one item at a time with a short stagger, retried
    // once (the gateway itself rotates across up to four providers per call).
    const rewritten: string[] = [];
    const failures: { id: string; error: string }[] = [];

    for (let index = 0; index < plan.itemIds.length; index++) {
      if (index > 0) await sleep(OPERATOR_BATCH_STAGGER_MS);
      const messageId = plan.itemIds[index];
      let lastError = "";
      let ok = false;
      for (let attempt = 0; attempt < 2 && !ok; attempt++) {
        try {
          const result = await rewriteEmailsForOperator({
            ownerId: user.ownerId,
            messageIds: [messageId],
            instruction: plan.instruction || undefined,
          });
          const item = result.items[0];
          ok = Boolean(item?.ok);
          lastError = item?.error ?? "Rewrite did not complete.";
        } catch (err) {
          lastError = err instanceof Error ? err.message : "Rewrite error";
        }
      }
      if (ok) rewritten.push(messageId);
      else failures.push({ id: messageId, error: lastError });
    }

    let processed = rewritten;
    const failed = [...failures];

    if (rewritten.length > 0 && plan.keepInStatus === "approved") {
      // Approve through the verified Studio path so the rewritten copy (not the
      // old body) is what lands in the Approved tab.
      const approval = await approveRewrittenMessages({
        ownerId: user.ownerId,
        messageIds: rewritten,
      });
      const approved = new Set(approval.approvedIds);
      processed = rewritten.filter((id) => approved.has(id));
      for (const id of rewritten) {
        if (!approved.has(id)) {
          failed.push({ id, error: "Rewrite finished but the approval did not persist." });
        }
      }
    } else if (rewritten.length > 0) {
      // Strictly keep them in Awaiting Approval; this write never sends and
      // never approves.
      const kept = await setOperatorMessageStatuses({
        ownerId: user.ownerId,
        messageIds: rewritten,
        status: "pending_approval",
      });
      processed = kept.processed;
      failed.push(...kept.failed);
    }

    const outcome: OperatorBatchStepOutcome & { done: true } = {
      processed,
      failed,
      done: true,
    };
    return NextResponse.json(outcome, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return handleApiError(err);
  }
}
