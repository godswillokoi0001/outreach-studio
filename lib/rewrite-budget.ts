/**
 * Hard input diet for compose/rewrite.
 *
 * Free tiers (Groq gpt-oss, Cerebras, NVIDIA NIM, Cloudflare Workers AI) charge
 * input tokens per minute; an 8k-token rewrite prompt is rejected (413) or
 * triggers a rate limit, while Google's larger window masks the problem. The
 * assembled rewrite prompt must stay small enough that every configured
 * provider can accept it on the first hop.
 */

export const REWRITE_INPUT_TOKEN_LIMIT = 3_000;
/** Conservative chars-per-token: code, URLs and punctuation tokenize worse than prose. */
const CHARS_PER_TOKEN = 3.5;

export const REWRITE_PROMPT_CAPS = {
  rulesChars: 1_800,
  knowledgeChars: 2_200,
  leadFactsChars: 2_200,
  previousDraftChars: 1_200,
  instructionChars: 400,
} as const;

export function estimatePromptTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function clip(text: string, maxChars: number): string {
  const trimmed = (text ?? "").trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/**
 * Fits four independently bounded blocks plus a short instruction into the
 * 3,000-token rewrite budget. Pure and deterministic so the budget is tested
 * rather than hoped for.
 */
export function assembleRewritePrompt(input: {
  rules: string;
  knowledge: string;
  leadFacts: string;
  previousSubject?: string;
  previousBody?: string;
  instruction?: string;
}): { system: string; user: string; estimatedTokens: number; chars: number } {
  const rules = clip(input.rules, REWRITE_PROMPT_CAPS.rulesChars);
  const knowledge = clip(input.knowledge, REWRITE_PROMPT_CAPS.knowledgeChars);
  const leadFacts = clip(input.leadFacts, REWRITE_PROMPT_CAPS.leadFactsChars);
  const draft = clip(
    [input.previousSubject ? `Subject: ${input.previousSubject}` : "", input.previousBody ?? ""]
      .filter(Boolean)
      .join("\n"),
    REWRITE_PROMPT_CAPS.previousDraftChars,
  );
  const instruction = clip(input.instruction ?? "", REWRITE_PROMPT_CAPS.instructionChars);

  const system = [
    "GLOBAL BRAIN RULES (highest priority):",
    rules,
    "Return the JSON object exactly as requested. Every claim must come from the knowledge or verified lead facts below; never invent one.",
  ].join("\n\n");

  const user = [
    `USER KNOWLEDGE BASE\n${knowledge || "(empty)"}`,
    `LEAD VERIFIED FACTS (major issues first)\n${leadFacts || "(none verified)"}`,
    `PREVIOUS DRAFT\n${draft || "(empty)"}`,
    instruction ? `SPECIAL USER REWRITE INSTRUCTION\n${instruction}` : "",
    "Write the rewrite now. Lead with one verified MAJOR issue if any exists, after the warm personalised opening.",
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    system,
    user,
    chars: system.length + user.length,
    estimatedTokens: estimatePromptTokens(system + user),
  };
}
