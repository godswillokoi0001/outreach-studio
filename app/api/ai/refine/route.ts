import { NextRequest, NextResponse } from "next/server";
import { Type } from "@google/genai";
import { handleApiError } from "@/lib/api-helpers";
import { buildOrchestratedSystemPrompt, stripUnresolvedPlaceholders } from "@/lib/ai/orchestrator";
import { LLMGateway } from "@/lib/llm/gateway";
import { validateEmailQuality } from "@/lib/compose";
import { receiptReasons, runProtocol, type ProtocolLead } from "@/lib/protocol/pipeline";
import { assembleRewritePrompt } from "@/lib/rewrite-budget";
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

    // Rewrite uses the research already on the lead. Re-running live LLM
    // research here multiplied calls, burned free quota and stalled whenever the
    // Google key was paused; deterministic evidence is already stored.
    const lead = payload.lead && typeof payload.lead === "object" ? payload.lead : null;
    const research = lead?.research ?? null;
    const researchContext = research
      ? `\n\nPROSPECT RESEARCH (${research.research_status ?? "stored"})\nSummary: ${research.summary}\nVerified decision maker (use for the greeting; never invent one): ${research.decision_maker ? `${research.decision_maker.name}${research.decision_maker.role ? ` (${research.decision_maker.role})` : ""}` : "(none found)"}\nVerified facts: ${(research.verified_facts ?? []).map((f) => f.fact).join(" | ") || "(none)"}\nAppreciation hooks (Beat 1 - open with genuine, specific appreciation of one of these BEFORE any gap): ${(research.appreciation_hooks ?? []).join(" | ") || "(none - do not invent praise)"}\nVerified issues (Beat 2 - mention at most one, only after the appreciation, with its real-world cost): ${(research.verified_site_issues ?? []).map((i) => `${i.issue} (fix: ${i.fix}; proof: ${i.proof})`).join(" | ") || (research.opportunity_findings ?? []).map((i) => `${i.issue} (proof: ${i.proof})`).join(" | ") || "(none)"}\nWebsite observations: ${(research.website_facts ?? []).join(" | ") || "(none)"}${
          research.research_status === "limited_public_info"
            ? "\nNo live website could be verified: never claim a website flaw or pretend you viewed the site."
            : ""
        }`
      : "";

    const REFINE_RULES =
      "Rewrite the supplied message faithfully according to the user's instruction without inventing claims or leaving placeholders. " +
      "Flow: greeting, then 1-2 sentences of genuine specific appreciation from verified appreciation hooks, then at most ONE verified opportunity (MAJOR before MINOR) translated into a plain-English benefit, then a low-friction reply question. " +
      "A website flaw must never be sentence 1; never open with 'I came across your website', 'I saw your listing', 'Love your brand' or 'Amazing website'. " +
      "Do NOT reuse the previous draft's opening, its bridge wording or its CTA phrasing: every rewrite must feel fresher and sharper, not reskinned. " +
      "Never open with a scraped page title ('Your page on …', 'Your article on …', 'Your website shows …'), a raw <title> string, or a privacy/cookie/GDPR/terms page: say what their work is for real people in your own plain words. " +
      "BANNED stock phrasing: 'stood out', 'above-the-fold', 'high-value visitors', 'showcases deep expertise', 'turning interest into enquiries', 'worth a brief chat'. Write plain everyday English with zero marketing/UX jargon. " +
      "The ask is a quick written reply ('Mind if I send a quick mockup over?') — never 'a brief chat', 'a quick call' or '15 minutes'. A free look / homepage mockup IS the approved Touch 1 CTA, never a 'premature CTA', and it needs ONE short plain clause about who is sending it. Never quote their visitor-facing copy verbatim ('You are welcome here', 'Join us this Sunday', 'Plan your visit'). " +
      "No self-introduction, You/Your at least 2:1 over I/My, 65-115 words for Touch 1, one hand-raiser question.";
    const orchestrated = await buildOrchestratedSystemPrompt({
      workflow: isReply ? "handle_reply" : "draft_outreach",
      ownerId: user.ownerId,
      taskInstructions: REFINE_RULES,
      maxStaticPrefixChars: 1_600,
      maxKnowledgeChars: 500,
    });

    const callRefine = async (prompt: string): Promise<string> => {
      const { data: result } = await LLMGateway.completeJSON<{ text?: unknown }>(
        {
          ownerId: user.ownerId,
          taskType: "fast",
          feature: "refine",
          systemPrompt: compact.system,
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

    const compact = assembleRewritePrompt({
      rules: `${orchestrated.staticPrefix}\n\n${REFINE_RULES}`,
      knowledge: researchContext,
      leadFacts: "The rewrite must stay grounded only in the research and the original message supplied here.",
      previousSubject: "(same thread)",
      previousBody: text,
      instruction,
      // "Ask AI (Verify & Refine)" is an explicit edit of the message on screen,
      // not the Rewrite button: it keeps the draft and applies the instruction.
      mode: "surgical",
    });
    const basePrompt = compact.user;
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
      mode: "surgical" as const,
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

    // Refine is a writer, so it leaves through the same 5-stage protocol as
    // Compose and Rewrite: the returned text is Stage 4's canonical copy.
    const protocol = runProtocol({
      message: {
        id: `refine_${lead?.id ?? "thread"}`,
        subject: "refine",
        body: refined,
        kind: isReply ? "reply" : "initial",
        status: "pending_approval",
      },
      lead: (lead ?? null) as unknown as ProtocolLead,
      senderName: "",
      intent: "refine",
    });
    const protocolIssues = receiptReasons(protocol);
    const finalCheck = {
      ...check,
      passed: check.passed && protocol.passed,
      issues: Array.from(new Set([...(check.issues ?? []), ...protocolIssues])),
    };

    return NextResponse.json({
      text: protocol.body || refined,
      check: finalCheck,
      protocol,
      needs_attention: finalCheck.passed ? false : true,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
