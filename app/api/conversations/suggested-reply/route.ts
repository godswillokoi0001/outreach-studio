import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { supabaseServer, getSupabaseSettingsServer } from "@/lib/supabase-server";
import { generateSuggestedReplyServer, suggestedReplyNeedsRegeneration } from "@/lib/suggested-reply";
import { classifyReplyContext } from "@/lib/reply-context";
import type { Lead, Message } from "@/lib/types";

export const maxDuration = 60;

/**
 * Generate (or regenerate) the suggested reply for one synced reply and
 * persist it on the reply row, so Conversations always shows an editable
 * suggestion — including replies synced before suggestions were generated
 * on sync. AI first with provider failover; deterministic fallback if every
 * provider is unavailable, so this never returns an empty suggestion.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    if (!supabaseServer) {
      return NextResponse.json({ error: "Database is not configured." }, { status: 503 });
    }
    const body = (await req.json().catch(() => ({}))) as {
      replyId?: string;
      force?: boolean;
    };
    const replyId = String(body.replyId ?? "").trim();
    if (!replyId) {
      return NextResponse.json({ error: "replyId is required." }, { status: 400 });
    }

    const { data: replyRow } = await supabaseServer
      .from("replies")
      .select("id, owner_id, lead_id, subject, snippet, body, classification, draft_reply, summary, recommended_action")
      .eq("owner_id", user.ownerId)
      .eq("id", replyId)
      .maybeSingle();
    const reply = replyRow as Record<string, unknown> | null;
    if (!reply) {
      return NextResponse.json({ error: "Reply not found." }, { status: 404 });
    }
    const existing = typeof reply.draft_reply === "string" ? reply.draft_reply.trim() : "";
    // A stored pitch for an out-of-office / auto-reply / job application is
    // stale and wrong: regenerate it as a wait/thank suggestion instead of
    // serving it back.
    const context = classifyReplyContext({
      subject: typeof reply.subject === "string" ? reply.subject : null,
      body: String(reply.body ?? reply.snippet ?? ""),
      classification: typeof reply.classification === "string" ? reply.classification : null,
    });
    if (existing && !body.force && !context && !suggestedReplyNeedsRegeneration(existing, {})) {
      return NextResponse.json({ suggestedReply: existing, source: "existing" });
    }

    const leadId = typeof reply.lead_id === "string" ? reply.lead_id : null;
    const [leadRes, settings, threadRes] = await Promise.all([
      leadId
        ? supabaseServer
            .from("leads")
            .select("id, business, contact_name, contact_name_verified, contact_name_evidence, email, email_norm, status, industry, role")
            .eq("owner_id", user.ownerId)
            .eq("id", leadId)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      getSupabaseSettingsServer(user.ownerId).catch(() => null),
      leadId
        ? supabaseServer
            .from("messages")
            .select("id, owner_id, lead_id, campaign_id, step, kind, subject, body, status, sent_at, created_at, updated_at")
            .eq("owner_id", user.ownerId)
            .eq("lead_id", leadId)
            .order("created_at", { ascending: true })
            .limit(20)
        : Promise.resolve({ data: [] }),
    ]);

    const lead = (leadRes.data as Partial<Lead> | null) ?? { id: leadId ?? replyId };
    const generated = await generateSuggestedReplyServer({
      ownerId: user.ownerId,
      replyText: String(reply.body ?? reply.snippet ?? ""),
      subject: typeof reply.subject === "string" ? reply.subject : null,
      classification: typeof reply.classification === "string" ? reply.classification : null,
      lead: { ...lead, id: String(lead.id ?? leadId ?? replyId) },
      settings,
      threadMessages: ((threadRes.data ?? []) as Message[]) ?? [],
    });

    const nowIso = new Date().toISOString();
    const { error } = await supabaseServer
      .from("replies")
      .update({
        draft_reply: generated.suggestedReply,
        classification: generated.classification,
        ...(generated.summary ? { summary: generated.summary } : {}),
        ...(generated.recommendedAction
          ? { recommended_action: generated.recommendedAction }
          : {}),
        updated_at: nowIso,
      } as never)
      .eq("owner_id", user.ownerId)
      .eq("id", replyId);
    if (error) {
      return NextResponse.json(
        { error: `Could not save the suggested reply: ${error.message}` },
        { status: 500 },
      );
    }

    return NextResponse.json({
      suggestedReply: generated.suggestedReply,
      classification: generated.classification,
      summary: generated.summary,
      recommendedAction: generated.recommendedAction,
      source: generated.source,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
