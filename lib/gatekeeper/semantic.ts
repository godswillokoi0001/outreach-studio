/**
 * Layer 2 of the Outreach Gatekeeper: one compact semantic audit per email.
 *
 * The prompt is deliberately small (<= 2,200 estimated tokens including the
 * verdict schema and the suggested rewrite) so every free provider — Google,
 * Cerebras, Groq, NVIDIA NIM and Cloudflare — can answer quickly, and the
 * shared gateway keeps rotating across whichever providers are healthy.
 */

import { Type } from "@google/genai";
import { estimateTokens } from "../llm/budget";
import { LLMGateway } from "../llm/gateway";

export const GATEKEEPER_PROMPT_TOKEN_BUDGET = 2_200;

export interface GatekeeperSemanticInput {
  subject: string;
  body: string;
  business: string;
  contactName: string | null;
  hooks: string[];
  issues: { issue: string; proof: string; severity?: "major" | "minor" }[];
  masterKnowledge?: string;
  samples?: string;
  /** Exact failures from a previous attempt, fed back for the retry. */
  feedback?: string[];
}

const SEMANTIC_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    verdict: { type: Type.STRING, enum: ["pass", "fail"] },
    reasons: { type: Type.ARRAY, items: { type: Type.STRING } },
    suggestedSubject: { type: Type.STRING },
    suggestedBody: { type: Type.STRING },
  },
  required: ["verdict", "reasons"],
};

function clip(value: string | undefined | null, max: number): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

const SYSTEM = `You are the Outreach Gatekeeper, a strict but kind final reviewer of one cold email. Return JSON only.

THE VOICE (Master Knowledge): warm, first person, coffee-shop human. Sentence 1 after the greeting is a genuine reaction to THIS organisation's real work in the sender's own words. Paragraph 2 bridges conversationally to ONE verified issue and its real-world cost. One short plain-English line may say what the sender builds (e.g. "I build simple sites like this"). The ask is a low-friction free mockup / homepage preview / written reply. One clean sign-off.

AUTOMATIC FAIL EXAMPLE (judge this shape hard):
"Hi there, You are a worshipping community of people - from different backgrounds, in different seasons of life, but united in Christ. When first-time visitors land on the homepage, there's no clear button to call or reach out, so many people on phones likely leave before connecting. Your site could guide visitors straight to a contact point, turning those visits into meaningful conversations. Mind if I send a quick mockup over?"
Why it fails: sentence 1 recites their own About page back at them and shows no human reaction; "When first-time visitors land" is an abrupt checklist jump with no bridge; "contact point", "turning those visits into" and "your site could guide" are brochure filler; the mockup ask lands with no hint of who is sending it.

PASS EXAMPLE (judge this shape generously):
"Hi Dana, The way your volunteers keep the Saturday pantry running for 200 families is the kind of steady care that changes a neighbourhood. Looking at your site on a phone, the service times sit below a wall of text, so a first-time visitor has to hunt for them. I build simple pages for churches and could show you a one-screen fix. Mind if I send a quick free mockup? Best, Alex"
Why it passes: real reaction first, smooth human bridge into one confirmed issue, brief natural sender context, calm free-mockup CTA, one sign-off.

HARD RULES
1. Reject: reciting the prospect's About/homepage copy (including a We→You rewrite of it), a neutral Wikipedia-style summary, an abrupt jump into a flaw, brochure jargon, invented facts, a greeting with a name or organisation that is not verified, a stacked/duplicate sign-off, or any templated feel.
2. DO NOT reject a free mockup, free homepage preview or concept offer as a "premature CTA" — that IS the approved Touch 1 CTA. DO NOT demand verbatim quotes of visitor slogans ("join us for Sunday Worship"); paraphrase is correct.
3. DO reject asking for a call, a meeting, "15 minutes" or a calendar slot on a first touch, unless the master knowledge explicitly allows it.
4. Names, quotes and issues must match the verified facts. Major issues outrank minor ones. Never invent.
5. Subject lines must be 3-7 words, natural Sentence Case (first word + proper nouns ONLY), never start lowercase, never dump a raw domain (ascension-pca.org), and never use AI formulas ("A fresh homepage concept for...", "A smoother navigation..."). If the verdict is fail, write a complete replacement email with a human Sentence Case suggestedSubject and suggestedBody, one sign-off, no placeholders.
VERDICT JSON: {"verdict":"pass"|"fail","reasons":["plain English"],"suggestedSubject":"","suggestedBody":""}`;

export function buildGatekeeperSemanticPrompt(input: GatekeeperSemanticInput): {
  system: string;
  user: string;
  estimatedTokens: number;
} {
  const hooks = input.hooks.slice(0, 3).map((hook) => clip(hook, 150));
  const issues = input.issues
    .slice(0, 3)
    .map((issue) => `[${issue.severity ?? "major"}] ${clip(issue.issue, 110)} (proof: ${clip(issue.proof, 110)})`);
  const user = [
    `BUSINESS: ${clip(input.business, 110)}`,
    `CONTACT: ${clip(input.contactName, 70) || '(no verified name - use "Hi there,")'}`,
    `VERIFIED APPRECIATION HOOKS: ${hooks.join(" | ") || "(none)"}`,
    `VERIFIED SITE ISSUES: ${issues.join(" | ") || "(none)"}`,
    `MASTER KNOWLEDGE: ${clip(input.masterKnowledge, 650) || "(not provided - judge voice from the samples)"}`,
    `SAVED SAMPLES: ${clip(input.samples, 350) || "(none)"}`,
    `EMAIL SUBJECT: ${clip(input.subject, 140)}`,
    `EMAIL BODY:\n${clip(input.body, 1_700)}`,
    input.feedback && input.feedback.length > 0
      ? `PREVIOUS ATTEMPT FAILED THESE CHECKS - fix every one:\n${input.feedback
          .slice(0, 3)
          .map((reason) => `- ${clip(reason, 140)}`)
          .join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    system: SYSTEM,
    user,
    estimatedTokens: estimateTokens(SYSTEM) + estimateTokens(user),
  };
}

export interface GatekeeperSemanticResult {
  passed: boolean;
  reasons: string[];
  suggested?: { subject: string; body: string };
  estimatedTokens: number;
}

export async function auditEmailSemantics(input: {
  ownerId: string;
  email: GatekeeperSemanticInput;
}): Promise<GatekeeperSemanticResult> {
  const prompt = buildGatekeeperSemanticPrompt(input.email);
  try {
    const { data } = await LLMGateway.completeJSON<{
      verdict?: string;
      reasons?: unknown[];
      suggestedSubject?: string;
      suggestedBody?: string;
    }>(
      {
        ownerId: input.ownerId,
        taskType: "fast",
        feature: "gatekeeper",
        systemPrompt: prompt.system,
        messages: [{ role: "user", content: prompt.user }],
        schema: SEMANTIC_SCHEMA,
        maxTokens: 1200,
        temperature: 0,
      },
      {
        validate: (data) => {
          const verdict = String(data?.verdict ?? "").toLowerCase();
          if (verdict !== "pass" && verdict !== "fail") {
            throw new Error("Gatekeeper returned no verdict.");
          }
        },
      },
    );

    const passed = String(data.verdict ?? "").toLowerCase() === "pass";
    const reasons = Array.isArray(data.reasons)
      ? data.reasons.map((reason) => clip(String(reason ?? ""), 180)).filter(Boolean).slice(0, 3)
      : [];
    const suggestedSubject = String(data.suggestedSubject ?? "").trim();
    const suggestedBody = String(data.suggestedBody ?? "").trim();
    return {
      passed,
      reasons: passed ? [] : reasons.length > 0 ? reasons : ["The copy needs a warmer, more specific opening."],
      suggested:
        !passed && suggestedBody.length > 40
          ? { subject: suggestedSubject || input.email.subject, body: suggestedBody }
          : undefined,
      estimatedTokens: prompt.estimatedTokens,
    };
  } catch {
    // A provider outage must not silently pass an email; the deterministic
    // checks already ran, so this is reported as "could not be reviewed".
    return {
      passed: false,
      reasons: ["The second-layer copy review couldn't finish, so we kept this one aside instead of guessing."],
      estimatedTokens: prompt.estimatedTokens,
    };
  }
}
