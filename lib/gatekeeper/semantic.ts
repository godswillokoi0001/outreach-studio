/**
 * Layer 2 of the Outreach Gatekeeper: one compact semantic audit per email.
 *
 * The prompt is deliberately tiny (<= 2,200 estimated tokens including the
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

const SYSTEM = `You are the Outreach Gatekeeper, a strict but kind final reviewer.
Judge the email against the supplied verified facts and the writer's own voice. Return JSON only.
Rules:
1. Sentence 1-2 must be warm, specific, human appreciation of THIS organisation's real work (from the appreciation hooks). Generic, robotic or flaw-first openings fail.
2. The pitch, tone (first person, grounded individual), offer and CTA must match the master knowledge and sample cadence. Pushing a call on a first touch fails unless the knowledge allows it.
3. Every name, claim and issue must match the verified facts. Invented facts fail. Major flaws outrank minor ones.
4. If the verdict is fail, write a complete replacement email: suggestedSubject and suggestedBody, in the same voice, using only the verified facts. Never add new claims.
VERDICT JSON SHAPE: {"verdict":"pass"|"fail","reasons":["plain English"],"suggestedSubject":"","suggestedBody":""}`;

export function buildGatekeeperSemanticPrompt(input: GatekeeperSemanticInput): {
  system: string;
  user: string;
  estimatedTokens: number;
} {
  const hooks = input.hooks.slice(0, 4).map((hook) => clip(hook, 180));
  const issues = input.issues
    .slice(0, 4)
    .map((issue) => `[${issue.severity ?? "major"}] ${clip(issue.issue, 140)} (proof: ${clip(issue.proof, 140)})`);
  const user = [
    `BUSINESS: ${clip(input.business, 120)}`,
    `CONTACT: ${clip(input.contactName, 80) || '(no verified name - use "Hi there,")'}`,
    `VERIFIED APPRECIATION HOOKS: ${hooks.join(" | ") || "(none)"}`,
    `VERIFIED SITE ISSUES: ${issues.join(" | ") || "(none)"}`,
    `MASTER KNOWLEDGE: ${clip(input.masterKnowledge, 900) || "(not provided - judge voice from the samples)"}`,
    `SAVED SAMPLES: ${clip(input.samples, 500) || "(none)"}`,
    `EMAIL SUBJECT: ${clip(input.subject, 180)}`,
    `EMAIL BODY:\n${clip(input.body, 2_400)}`,
  ].join("\n");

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
