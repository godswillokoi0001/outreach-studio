import { NextRequest, NextResponse } from "next/server";
import { Type } from "@google/genai";
import { handleApiError } from "@/lib/api-helpers";
import { buildOrchestratedSystemPrompt, stripUnresolvedPlaceholders } from "@/lib/ai/orchestrator";
import { LLMGateway } from "@/lib/llm/gateway";
import { validateEmailQuality } from "@/lib/compose";
import { runIndependentProspectResearch } from "@/lib/research";
import { stripTrailingSignOff } from "@/lib/signoff";
import type { Lead } from "@/lib/types";
import { verifyRequest } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_BODY = 14_000;
const MAX_INSTRUCTION = 400;

/**
 * Rewrites a message using the Global Copywriting/Reply Intelligence + strict
 * anti-fabrication & zero-placeholder guarantees.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const payload = (await req.json().catch(() => ({}))) as {
      body?: unknown;
      instruction?: unknown;
      kind?: unknown;
      lead?: Lead;
    };

    const text = typeof payload.body === "string" ? payload.body.trim().slice(0, MAX_BODY) : "";
    const instruction =
      typeof payload.instruction === "string" ? payload.instruction.trim().slice(0, MAX_INSTRUCTION) : "";
    const isReply = payload.kind === "reply";

    if (!text) {
      return NextResponse.json(
        { error: "Write or paste the message first, then refine it." },
        { status: 400 },
      );
    }
    if (!instruction) {
      return NextResponse.json(
        { error: "Say how the rewrite should change — a tone, or a concrete edit." },
        { status: 400 },
      );
    }

    // A rewrite makes fresh claims about the prospect: force independent live
    // research (multi-page site + web search) instead of trusting a stale record.
    let lead = payload.lead && typeof payload.lead === "object" ? payload.lead : null;
    if (lead) {
      const independent = await runIndependentProspectResearch(
        { ...lead, ownerId: lead.ownerId ?? user.ownerId },
        { ownerId: user.ownerId, forceFresh: true },
      );
      if (independent.needsManualResearch) {
        return NextResponse.json(
          {
            error:
              independent.manualResearchReason ??
              "No verifiable personalization facts were found for this prospect. Verify a hook manually before rewriting.",
            needs_manual_research: true,
          },
          { status: 422 },
        );
      }
      lead = { ...lead, research: independent.research };
    }
    const research = lead?.research ?? null;
    const researchContext = research
      ? `\n\nPROSPECT RESEARCH (${research.research_status ?? "stored"})\nSummary: ${research.summary}\nVerified decision maker (use for the greeting; never invent one): ${research.decision_maker ? `${research.decision_maker.name}${research.decision_maker.role ? ` (${research.decision_maker.role})` : ""}` : "(none found)"}\nVerified facts: ${(research.verified_facts ?? []).map((f) => f.fact).join(" | ") || "(none)"}\nAppreciation hooks (Beat 1 - open with genuine, specific appreciation of one of these BEFORE any gap): ${(research.appreciation_hooks ?? []).join(" | ") || "(none - do not invent praise)"}\nVerified issues (Beat 2 - mention at most one, only after the appreciation, with its real-world cost): ${(research.verified_site_issues ?? []).map((i) => `${i.issue} (fix: ${i.fix}; proof: ${i.proof})`).join(" | ") || (research.opportunity_findings ?? []).map((i) => `${i.issue} (proof: ${i.proof})`).join(" | ") || "(none)"}\nWebsite observations: ${(research.website_facts ?? []).join(" | ") || "(none)"}${
          research.research_status === "limited_public_info"
            ? "\nNo live website could be verified: never claim a website flaw or pretend you viewed the site."
            : ""
        }`
      : "";

    const orchestrated = await buildOrchestratedSystemPrompt({
      workflow: isReply ? "handle_reply" : "draft_outreach",
      ownerId: user.ownerId,
      taskInstructions:
        "Rewrite the supplied message faithfully according to the user's instruction without inventing claims or leaving placeholders. " +
        "Follow the warm first-line flow: greeting, then 1-2 sentences of genuine specific appreciation of their work from the verified appreciation hooks, then at most one verified opportunity translated into a plain-English benefit, then a low-friction reply question. " +
        "A website flaw or bug report must never be sentence 1, and never open with 'I came across your website', 'I saw your listing', 'Love your brand' or 'Amazing website'. " +
        "Do NOT reuse the previous draft's opening line or subject: choose a different, deeper appreciation hook so this rewrite is measurably warmer and more persuasive. " +
        "PRIORITY #0 applies: no self-introduction (never \"I'm a...\", \"I help ... build/grow\", \"we specialize in...\"), You/Your at least 2:1 over I/My, 65-115 words for Touch 1, ending with one low-friction hand-raiser question."
    });

    const callRefine = async (prompt: string): Promise<string> => {
      const { data: result } = await LLMGateway.completeJSON<{ text?: unknown }>(
        {
          ownerId: user.ownerId,
          taskType: "fast",
          feature: "refine",
          systemPrompt: orchestrated.system,
          messages: [{ role: "user", content: prompt }],
          schema: {
            type: Type.OBJECT,
            properties: { text: { type: Type.STRING } },
            required: ["text"],
          },
          maxTokens: 1400,
        },
        {
          // An empty rewrite is retryable, not a user-facing dead end: the
          // gateway fails over to the next healthy model instead of returning
          // the old "The model returned an empty rewrite" error.
          validate: (data) => {
            const value = typeof data?.text === "string" ? data.text.trim() : "";
            if (!value) {
              throw new Error("Refine produced an empty rewrite.");
            }
          },
        },
      );
      const rewritten = typeof result.text === "string" ? stripUnresolvedPlaceholders(result.text.trim()) : "";
      // One canonical sign-off: drop the builder's own name lines so it cannot
      // stack a short name on top of the full name from the signature.
      return rewritten ? stripTrailingSignOff(rewritten, {}) : "";
    };

    const basePrompt = `HOW TO CHANGE IT\n${instruction}${researchContext}\n\nMESSAGE TO REWRITE\n${text.slice(0, 6_000)}`;
    let refined = await callRefine(basePrompt);
    if (!refined) {
      return NextResponse.json(
        { error: "The rewrite service is briefly unavailable. Retry in a moment." },
        { status: 502 },
      );
    }

    // Same deterministic gate as compose/rewrite, with ONE corrective retry.
    const gateInput = {
      kind: (isReply ? "followup" : "initial") as "initial" | "followup",
      leadBusiness: lead?.business ?? null,
      leadContactName: lead?.contact_name ?? research?.decision_maker?.name ?? null,
      includeOptOutFooter: false,
      research,
      previousBody: text,
    };
    let check = validateEmailQuality({ ...gateInput, subject: "refine", body: refined });
    if (!check.passed) {
      const retry = await callRefine(
        `${basePrompt}\n\nYOUR PREVIOUS REWRITE FAILED THE QUALITY GATE:\n${check.issues
          .map((issue) => `- ${issue}`)
          .join("\n")}\n\nRewrite it again with every point fixed.`,
      );
      if (retry) {
        refined = retry;
        check = validateEmailQuality({ ...gateInput, subject: "refine", body: refined });
      }
    }

    return NextResponse.json({
      text: refined,
      check,
      needs_attention: check.passed ? false : true,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
