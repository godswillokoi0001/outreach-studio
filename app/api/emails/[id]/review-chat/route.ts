import { NextRequest, NextResponse } from "next/server";
import { Type } from "@google/genai";
import { handleApiError } from "@/lib/api-helpers";
import { buildOrchestratedSystemPrompt } from "@/lib/ai/orchestrator";
import { LLMGateway } from "@/lib/llm/gateway";
import { verifyRequest } from "@/lib/server-auth";
import { supabaseServer } from "@/lib/supabase-server";
import {
  buildReviewChatPrompt,
  buildReviewChatSnapshot,
  honestyNotice,
  reviewLeadFromRow,
  sanitizeProposedDraft,
  sanitizeReviewChatHistory,
  unverifiedClaims,
} from "@/lib/review-chat";
import type { ResearchResult } from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Review Co-Pilot: answers questions about ONE stored email using only its
 * message row, lead row and stored research/provenance. It may propose an edit,
 * but it never applies or approves anything by itself.
 */
export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await verifyRequest(req);
    if (!supabaseServer) {
      return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
    }
    const { id } = await context.params;
    if (!id) return NextResponse.json({ error: "Missing email id." }, { status: 400 });

    const payload = (await req.json().catch(() => ({}))) as { message?: unknown; history?: unknown };
    const history = sanitizeReviewChatHistory(payload.history);
    const question = typeof payload.message === "string" ? payload.message.trim().slice(0, 2000) : "";
    if (!question) return NextResponse.json({ error: "Ask a question about this email first." }, { status: 400 });

    const { data: messageRow, error: messageError } = await supabaseServer
      .from("messages")
      .select("id, lead_id, subject, body, status, kind")
      .eq("owner_id", user.ownerId)
      .eq("id", id)
      .maybeSingle();
    if (messageError) throw new Error(messageError.message);
    if (!messageRow) return NextResponse.json({ error: "Email not found." }, { status: 404 });
    const message = messageRow as unknown as {
      id: string;
      lead_id: string;
      subject: string | null;
      body: string | null;
      status: string;
      kind: string;
    };

    const { data: leadRow, error: leadError } = await supabaseServer
      .from("leads")
      .select("business, contact_name, role, email, phone, website, location, research, research_at")
      .eq("owner_id", user.ownerId)
      .eq("id", message.lead_id)
      .maybeSingle();
    if (leadError) throw new Error(leadError.message);
    const lead = leadRow as unknown as Record<string, unknown> | null;
    const research = (lead?.research ?? null) as ResearchResult | null;
    const snapshot = buildReviewChatSnapshot({
      message: { subject: message.subject ?? "", body: message.body ?? "" },
      lead: reviewLeadFromRow(lead),
      research,
      researchAt: typeof lead?.research_at === "string" ? lead.research_at : null,
    });

    const notice = honestyNotice(snapshot, snapshot.body);
    const draftClaims = unverifiedClaims(snapshot, snapshot.body);

    const taskInstructions = [
      "You are the Email & Research Co-Pilot inside an email review drawer.",
      "Answer ONLY from the EVIDENCE below for this exact email and lead. Never invent URLs, quotes, names, titles or issues.",
      "When asked how you know something, cite the exact stored source_url and exact_quote. If the evidence has no structured provenance, say that plainly.",
      "If the current draft contains a name, title or fact that is not in the evidence, admit it is unverified and recommend a clean greeting instead of defending it.",
      "When the user asks for an edit, keep the same email intent, stay concise and human, and return proposed_draft only if it changes the subject/body.",
      "Never include unresolved placeholders, and never say an email was approved, sent or applied — only the user can do that.",
      "Keep the plain answer under 120 words.",
    ].join("\n");

    // Strict <= 3,000-token diet: the Co-Pilot answers about ONE email, so the
    // Global Brain prefix and tenant knowledge are capped instead of dumping a
    // 6-8k-token prompt that no free-tier provider would accept.
    const orchestrated = await buildOrchestratedSystemPrompt({
      workflow: "draft_outreach",
      ownerId: user.ownerId,
      taskInstructions,
      maxStaticPrefixChars: 1_400,
      maxKnowledgeChars: 1_800,
    });
    const prompt = buildReviewChatPrompt({
      system: orchestrated.system,
      snapshot,
      question,
      history,
    });

    const { data } = await LLMGateway.completeJSON<{
      answer?: unknown;
      proposed_draft?: { subject?: unknown; body?: unknown } | null;
    }>({
      ownerId: user.ownerId,
      taskType: "fast",
      feature: "review_chat",
      systemPrompt: prompt.systemPrompt,
      messages: prompt.messages,
      schema: {
        type: Type.OBJECT,
        properties: {
          answer: { type: Type.STRING },
          proposed_draft: {
            type: Type.OBJECT,
            nullable: true,
            properties: { subject: { type: Type.STRING }, body: { type: Type.STRING } },
          },
        },
        required: ["answer"],
      },
      maxTokens: 900,
    });

    let answer = typeof data?.answer === "string" ? data.answer.trim().slice(0, 4000) : "";
    if (!answer) answer = "I don't have stored evidence that answers that for this email.";
    if (notice && !answer.includes(notice)) answer = `${notice}\n\n${answer}`;

    return NextResponse.json({
      answer,
      unverified_claims: draftClaims,
      proposed_draft: sanitizeProposedDraft(snapshot, data?.proposed_draft),
      evidence_count: snapshot.provenance.length,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
