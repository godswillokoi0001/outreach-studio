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

/** Body characters reviewed per semantic call. Longer bodies are chunked. */
export const SEMANTIC_BODY_CHUNK_CHARS = 1_700;
/** Hard ceiling: copy beyond this is held, never passed with an unchecked tail. */
export const SEMANTIC_MAX_CHUNKS = 8;

/**
 * Split a body into review chunks on paragraph/sentence boundaries where
 * possible. Every character lands in exactly one chunk, so the semantic
 * layer sees the whole email instead of silently truncating at ~1,700 chars.
 */
export function chunkSemanticBody(body: string, maxChars = SEMANTIC_BODY_CHUNK_CHARS): string[] {
  const text = String(body ?? "");
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    const breakAt = Math.max(
      window.lastIndexOf("\n\n"),
      window.lastIndexOf(". "),
      window.lastIndexOf("\n"),
      window.lastIndexOf(" "),
    );
    const cut = breakAt > maxChars * 0.4 ? breakAt + 1 : maxChars;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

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
  /** Set when this call reviews one chunk of a longer body. */
  chunkLabel?: string;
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
1. Reject: reciting the prospect's About/homepage copy (including a We→You rewrite of it), a neutral Wikipedia-style summary, an abrupt jump into a flaw, brochure jargon, invented facts, a greeting with a PERSON name that is not verified (a team greeting like "Hello <Organisation> team," or "Hi there," is always acceptable when no verified name exists — never reject it for lacking a specific person's name; personalization is judged on sentence 1, not the greeting), a stacked/duplicate sign-off, or any templated feel.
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
    `CONTACT: ${clip(input.contactName, 70) || '(no verified name - team greeting "Hello <Organisation> team," or "Hi there," is correct; do not demand a name)'}`,
    `VERIFIED APPRECIATION HOOKS: ${hooks.join(" | ") || "(none)"}`,
    `VERIFIED SITE ISSUES: ${issues.join(" | ") || "(none)"}`,
    `MASTER KNOWLEDGE: ${clip(input.masterKnowledge, 650) || "(not provided - judge voice from the samples)"}`,
    `SAVED SAMPLES: ${clip(input.samples, 350) || "(none)"}`,
    `EMAIL SUBJECT: ${clip(input.subject, 140)}`,
    `EMAIL BODY${input.chunkLabel ? ` (${input.chunkLabel}; judge this part in context of the whole email)` : ""}:\n${clip(input.body, SEMANTIC_BODY_CHUNK_CHARS)}`,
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

/** Drop semantic reasons that demand a person's name when none is verified:
 * team greetings pass the greeting check by design (2026-12-21 alignment). */
export function filterGreetingNameDemands(reasons: string[], hasVerifiedName: boolean): string[] {
  if (hasVerifiedName) return reasons;
  return reasons.filter((r) => !/greeting[^.]*\b(generic|team|organisation|organization|church name)\b|instead of a specific|specific person|named person|no (named|specific) (person|name)|address (them|the recipient) by name/i.test(r));
}

export interface GatekeeperSemanticResult {
  passed: boolean;
  reasons: string[];
  suggested?: { subject: string; body: string };
  estimatedTokens: number;
}

async function auditSemanticChunk(input: {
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

    const rawReasons = Array.isArray(data.reasons)
      ? data.reasons.map((reason) => clip(String(reason ?? ""), 180)).filter(Boolean).slice(0, 3)
      : [];
    const reasons = filterGreetingNameDemands(rawReasons, Boolean(input.email.contactName?.trim()));
    // If the only objections were greeting-name demands with no verified
    // name, the email passes: never demand a name that does not exist.
    const passed = String(data.verdict ?? "").toLowerCase() === "pass" || (rawReasons.length > 0 && reasons.length === 0);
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

/**
 * Semantic audit over the WHOLE body: long copy is reviewed chunk by chunk
 * and must pass every chunk. Copy beyond the chunk ceiling is held with a
 * clear reason rather than passed with an unchecked tail.
 */
export async function auditEmailSemantics(input: {
  ownerId: string;
  email: GatekeeperSemanticInput;
}): Promise<GatekeeperSemanticResult> {
  const chunks = chunkSemanticBody(input.email.body);
  if (chunks.length > SEMANTIC_MAX_CHUNKS) {
    return {
      passed: false,
      reasons: [
        `This email is too long for a full Gatekeeper review (${input.email.body.length} characters; the checked limit is ${SEMANTIC_BODY_CHUNK_CHARS * SEMANTIC_MAX_CHUNKS}). Shorten it so every part can be checked before sending.`,
      ],
      estimatedTokens: 0,
    };
  }
  if (chunks.length === 1) {
    return auditSemanticChunk(input);
  }
  let estimatedTokens = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const result = await auditSemanticChunk({
      ownerId: input.ownerId,
      email: {
        ...input.email,
        body: chunks[i],
        chunkLabel: `part ${i + 1} of ${chunks.length}`,
        // A rewrite suggestion is only meaningful for the opening chunk.
        feedback: i === 0 ? input.email.feedback : undefined,
      },
    });
    estimatedTokens += result.estimatedTokens;
    if (!result.passed) {
      return {
        passed: false,
        reasons: result.reasons.map((reason) => `(part ${i + 1} of ${chunks.length}) ${reason}`),
        suggested: i === 0 ? result.suggested : undefined,
        estimatedTokens,
      };
    }
  }
  return { passed: true, reasons: [], estimatedTokens };
}
