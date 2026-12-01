import { NextRequest, NextResponse } from "next/server";
import { Type } from "@google/genai";
import { handleApiError } from "@/lib/api-helpers";
import { buildOrchestratedSystemPrompt, stripUnresolvedPlaceholders } from "@/lib/ai/orchestrator";
import { LLMGateway } from "@/lib/llm/gateway";
import { validateAndNormalizeSubject } from "@/lib/outreach-rules";
import { verifyRequest } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_BODY = 8_000;

function cleanSubject(raw: unknown, business?: string): string {
  if (typeof raw !== "string") return "";
  const cleaned = stripUnresolvedPlaceholders(
    raw
      .replace(/^\s*(subject|re)\s*:\s*/i, "")
      .replace(/^["'“”]+|["'“”]+$/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  ).slice(0, 120);
  const verdict = validateAndNormalizeSubject(cleaned, { companyName: business });
  if (verdict.soundsGenerated || !verdict.normalizedSubject) return "";
  return verdict.normalizedSubject;
}

/**
 * Suggests subject lines grounded in the Global Knowledge Subject Line Architecture
 * (Module 3 Section 2) and the supplied body text.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const payload = (await req.json().catch(() => ({}))) as {
      body?: unknown;
      kind?: unknown;
      originalSubject?: unknown;
      business?: unknown;
    };

    const text = typeof payload.body === "string" ? payload.body.trim().slice(0, MAX_BODY) : "";
    const isReply = payload.kind === "reply";
    const original = typeof payload.originalSubject === "string" ? payload.originalSubject.trim().slice(0, 200) : "";
    const business = typeof payload.business === "string" ? payload.business.trim().slice(0, 200) : "";

    if (!text) {
      return NextResponse.json(
        { error: "Write the message first — subjects come from what you actually say." },
        { status: 400 },
      );
    }

    const taskInstructions = [
      "Suggest exactly three short, natural, human subject lines (3-7 words, max 60 chars) in Sentence Case: capitalize the FIRST word and proper nouns (church/company/person name) ONLY.",
      "Sound like a real neighbor or colleague, never a marketer or AI. Good examples: 'Ascension sermon archive', 'Quick question about Grace Fellowship', 'Homepage idea for St. Luke'.",
      "FORBIDDEN: lowercase starters ('quick note on...'), raw domain slugs ('ascension-pca.org'), AI pitch templates ('A fresh homepage concept for...', 'A smoother way for...'), emojis, exclamation marks, or ALL CAPS.",
      isReply
        ? "This is a reply to a prospect, so keep the subject conversational and thread-native."
        : "This is a cold or follow-up email: never fake Re:/Fwd: prefixes on a new cold touch.",
      original ? `Their original subject was: ${original}` : "",
      business ? `The prospect is: ${business}.` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const orchestrated = await buildOrchestratedSystemPrompt({
      workflow: isReply ? "handle_reply" : "draft_outreach",
      ownerId: user.ownerId,
      taskInstructions,
    });

    const { data: result } = await LLMGateway.completeJSON<{ subjects?: unknown }>({
      ownerId: user.ownerId,
      taskType: "fast",
      feature: "subject",
      systemPrompt: orchestrated.system,
      messages: [{ role: "user", content: `MESSAGE\n${text.slice(0, 4_000)}` }],
      schema: {
        type: Type.OBJECT,
        properties: {
          subjects: { type: Type.ARRAY, items: { type: Type.STRING } },
        },
        required: ["subjects"],
      },
      maxTokens: 500,
    });

    const seen = new Set<string>();
    const subjects: string[] = [];
    for (const raw of Array.isArray(result.subjects) ? result.subjects : []) {
      const value = cleanSubject(raw, business);
      const key = value.toLowerCase();
      if (!value || seen.has(key)) continue;
      seen.add(key);
      subjects.push(value);
      if (subjects.length === 3) break;
    }

    if (subjects.length === 0) {
      return NextResponse.json(
        { error: "The model did not return a usable subject. Try again or pick another model." },
        { status: 502 },
      );
    }
    return NextResponse.json({ subjects });
  } catch (err) {
    return handleApiError(err);
  }
}
