import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { supabaseServer } from "@/lib/supabase-server";
import {
  assertStopContactApplied,
  findStopContactCancellations,
  resolveStopContactTargets,
  StopContactError,
  summarizeStopContactResult,
  type StopContactLead,
  type StopContactMessage,
  type StopContactReply,
} from "@/lib/stop-contact";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * One verified operation instead of three best-effort client writes:
 * mark every matching lead stopped, suppress the address, and cancel all
 * unsent drafts/approved/scheduled messages so the scheduler and follow-up
 * board can never email this prospect again.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    if (!supabaseServer) {
      return NextResponse.json(
        { error: "Supabase is not configured on this deployment." },
        { status: 503 },
      );
    }

    const body = (await req.json().catch(() => ({}))) as {
      leadId?: string;
      replyId?: string;
      threadId?: string;
      email?: string;
    };
    const leadId = text(body.leadId);
    const replyId = text(body.replyId);
    const threadId = text(body.threadId);
    const email = text(body.email);

    if (!leadId && !replyId && !threadId && !email) {
      return NextResponse.json(
        { error: "A lead, reply, conversation or email address is required to stop contact." },
        { status: 400 },
      );
    }

    // Resolve the conversation being stopped: reply id when the UI has one,
    // otherwise the thread id.
    let replies: StopContactReply[] = [];
    if (replyId) {
      const { data } = await supabaseServer
        .from("replies")
        .select("id, lead_id, thread_id, from_email")
        .eq("owner_id", user.ownerId)
        .eq("id", replyId)
        .limit(1);
      replies = (data ?? []) as StopContactReply[];
    } else if (threadId) {
      const { data } = await supabaseServer
        .from("replies")
        .select("id, lead_id, thread_id, from_email")
        .eq("owner_id", user.ownerId)
        .eq("thread_id", threadId)
        .limit(20);
      replies = (data ?? []) as StopContactReply[];
    }

    // Small projection of every lead for this owner: resolves by id, by reply,
    // and by case-insensitive address without a lossy LIKE pattern.
    const { data: leadRows, error: leadReadError } = await supabaseServer
      .from("leads")
      .select("id, email, email_norm")
      .eq("owner_id", user.ownerId)
      .limit(5000);
    if (leadReadError) {
      throw new Error(`Could not read leads: ${leadReadError.message}`);
    }

    const { leadIds, emails } = resolveStopContactTargets({
      leadId,
      threadId,
      email,
      leads: (leadRows ?? []) as StopContactLead[],
      replies,
    });

    if (leadIds.length === 0 && emails.length === 0) {
      return NextResponse.json(
        {
          error:
            "No prospect record matched that email, lead or conversation, so nothing was stopped.",
        },
        { status: 404 },
      );
    }

    const nowIso = new Date().toISOString();

    let leadsUpdated = 0;
    if (leadIds.length > 0) {
      const { data, error } = await supabaseServer
        .from("leads")
        .update({ status: "suppressed", updated_at: nowIso } as never)
        .eq("owner_id", user.ownerId)
        .in("id", leadIds)
        .select("id");
      if (error) throw new Error(`Could not stop the lead record: ${error.message}`);
      leadsUpdated = (data ?? []).length;
    }

    let suppressions = 0;
    for (const address of emails) {
      const { error } = await supabaseServer.from("suppressions").upsert(
        {
          id: `sup_${address.replace(/[^a-z0-9_-]/g, "_").slice(0, 96)}`,
          owner_id: user.ownerId,
          email: address,
          reason: "Stopped from Conversations",
          updated_at: nowIso,
        } as never,
        { onConflict: "id" },
      );
      if (error) throw new Error(`Could not suppress ${address}: ${error.message}`);
      suppressions += 1;
    }

    let cancelled = 0;
    if (leadIds.length > 0) {
      const { data: messageRows, error: messageReadError } = await supabaseServer
        .from("messages")
        .select("id, lead_id, status")
        .eq("owner_id", user.ownerId)
        .in("lead_id", leadIds)
        .limit(5000);
      if (messageReadError) {
        throw new Error(`Could not read unsent messages: ${messageReadError.message}`);
      }
      const cancellableIds = findStopContactCancellations(
        (messageRows ?? []) as StopContactMessage[],
        leadIds,
      );
      if (cancellableIds.length > 0) {
        const { data, error } = await supabaseServer
          .from("messages")
          .update({
            status: "cancelled",
            scheduled_for: null,
            schedule_timezone: null,
            schedule_reason: null,
            processing_started_at: null,
            error: "Stopped manually from Conversations",
            updated_at: nowIso,
          } as never)
          .eq("owner_id", user.ownerId)
          .in("id", cancellableIds)
          .select("id");
        if (error) throw new Error(`Could not cancel unsent emails: ${error.message}`);
        cancelled = (data ?? []).length;
      }
    }

    // The reply that triggered the stop is handled by definition.
    if (replies.length > 0) {
      await supabaseServer
        .from("replies")
        .update({ handled: true, updated_at: nowIso } as never)
        .eq("owner_id", user.ownerId)
        .in(
          "id",
          replies.map((reply) => reply.id),
        );
    }

    const receipt = { leads: leadsUpdated, cancelled, suppressions };
    assertStopContactApplied(receipt);

    return NextResponse.json({
      ok: true,
      stopped: true,
      leadIds,
      emails,
      ...receipt,
      message: summarizeStopContactResult(receipt),
    });
  } catch (err) {
    if (err instanceof StopContactError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      );
    }
    return handleApiError(err);
  }
}
