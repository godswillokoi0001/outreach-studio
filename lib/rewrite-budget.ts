/**
 * Hard input diet for compose/rewrite.
 *
 * Free tiers (Groq gpt-oss, Cerebras, NVIDIA NIM, Cloudflare Workers AI) charge
 * input tokens per minute; an 8k-token rewrite prompt is rejected (413) or
 * triggers a rate limit, while Google's larger window masks the problem. The
 * assembled rewrite prompt must stay small enough that every configured
 * provider can accept it on the first hop.
 */

export const REWRITE_INPUT_TOKEN_LIMIT = 2_800;
/** Conservative chars-per-token: code, URLs and punctuation tokenize worse than prose. */
const CHARS_PER_TOKEN = 3.5;

export const REWRITE_PROMPT_CAPS = {
  rulesChars: 1_800,
  knowledgeChars: 2_200,
  leadFactsChars: 2_200,
  previousDraftChars: 1_200,
  instructionChars: 400,
} as const;

/**
 * `full_rebuild` writes a brand-new email from the verified research and never
 * receives the old body (that is what made rewrites paraphrase the first
 * draft). `surgical` keeps the draft and edits only what the user asked for.
 */
export type RewritePromptMode = "full_rebuild" | "surgical";

/** How many words of the old opener are blocked in a fresh rebuild. */
export const REWRITE_ANTI_REPETITION_WORDS = 12;

/**
 * A tiny, explicit edit ("fix typo", "only change the CTA") is the only case
 * where sending the whole draft to the model is safe. Anything longer or
 * vaguer ("make it warmer", "sharper") is a rebuild, not a polish.
 */
export function isSurgicalRewriteInstruction(instruction?: string | null): boolean {
  const text = (instruction ?? "").replace(/\s+/g, " ").trim();
  if (!text || text.length > 120) return false;
  return /\b(?:typo|spelling|grammar|punctuation|capitali[sz](?:e|ation)|only change|just change|change (?:only|just)|keep (?:everything|the rest|the subject)|leave (?:everything|the rest)|replace the word|swap the word|one word|shorten (?:the|it) by|trim (?:the|it) by|remove the (?:word|sentence)|cta only)\b/i.test(
    text,
  );
}

/** First words of the previous opening (greeting skipped), for the blocklist. */
export function previousOpenerWords(body: string, maxWords = REWRITE_ANTI_REPETITION_WORDS): string {
  const lines = (body ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const start = lines.findIndex((line) => !/^(?:hi|hello|hey|dear)\b/i.test(line));
  return lines
    .slice(Math.max(0, start))
    .join(" ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, maxWords)
    .join(" ");
}

/**
 * Recency matters: these are the final lines the model reads before writing, so
 * the 4-beat law cannot be diluted by a long Global Brain prefix above it.
 */
export const REWRITE_GOD_LEVEL_TAIL = `NON-NEGOTIABLE FINAL RULES — the new email must satisfy every line (these win over anything above):
1. GREETING: verified first name only ("Hi Sarah,"); "Hi there," or "Hi Pastor," only when no name is 100% verified. Never invent a name.
2. GOD-LEVEL FIRST LINE (sentences 1-2): warm, hyper-specific, coffee-shop-natural appreciation of something real they do, build or serve, drawn ONLY from the appreciation hooks. It must pass the read-it-out-loud test and make them want to keep reading. NEVER open with a flaw, bug, audit finding, raw page title ("Your page on..."), "I came across", "hope this finds you well" or generic praise. Never write "stood out".
3. BRIDGE + SO WHAT: one natural sentence connecting their real work to exactly ONE verified issue or opportunity (MAJOR before minor), then say in plain everyday English what it costs them: clients, families, bookings, trust. No UX jargon ("above-the-fold", "high-value visitors", "conversion", "CTA", "hero section").
4. AUTHORITY + WRITTEN CTA: 1-2 short sentences of quiet, results-focused individual authority ("I") taken from the Master Knowledge and sample emails, then ONE low-friction written reply ask ("Mind if I send a quick homepage concept over?"). Never ask for a call, meeting or "15 minutes" in Touch 1; never write "worth a brief chat".
BANNED PHRASES: "stood out", "above-the-fold", "high-value visitors", "showcases deep expertise", "turning interest into enquiries", "worth a brief chat", "I hope this finds you well", "came across your website", "elevate your", "game-changer", "delve into", "unlock your".
Write the email now. The material above is research and rules, NOT a draft to polish — build this email from scratch as if the prospect has never been emailed.`;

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
  /** Defaults to a fresh rebuild; pass "surgical" only for an explicit micro-edit. */
  mode?: RewritePromptMode;
}): { system: string; user: string; estimatedTokens: number; chars: number } {
  const mode: RewritePromptMode = input.mode ?? "full_rebuild";
  const surgical = mode === "surgical";

  const rules = clip(input.rules, REWRITE_PROMPT_CAPS.rulesChars);
  const knowledge = clip(input.knowledge, REWRITE_PROMPT_CAPS.knowledgeChars);
  const leadFacts = clip(input.leadFacts, REWRITE_PROMPT_CAPS.leadFactsChars);
  const instruction = clip(input.instruction ?? "", REWRITE_PROMPT_CAPS.instructionChars);

  // Surgical edits keep the draft. Fresh rebuilds never see it: handing the old
  // body to a model is what turned "rewrite" into "paraphrase".
  const draft = surgical
    ? clip(
        [input.previousSubject ? `Subject: ${input.previousSubject}` : "", input.previousBody ?? ""]
          .filter(Boolean)
          .join("\n"),
        REWRITE_PROMPT_CAPS.previousDraftChars,
      )
    : "";

  const bannedSubject = surgical ? "" : clip(input.previousSubject ?? "", 180);
  const bannedOpener = surgical ? "" : clip(previousOpenerWords(input.previousBody ?? ""), 220);
  const blocklist =
    !surgical && (bannedSubject || bannedOpener)
      ? [
          "ANTI-REPETITION BLOCKLIST — do NOT reuse any of this:",
          bannedSubject ? `- banned subject: ${bannedSubject}` : "",
          bannedOpener ? `- banned opening words: "${bannedOpener}"` : "",
          "- Pick a completely different verified detail from the research and take a fresh angle.",
        ]
          .filter(Boolean)
          .join("\n")
      : "";

  // Hard total ceiling: even after per-block clipping, trim the two optional
  // evidence blocks until the whole request fits every free-tier ITPM cap.
  let knowledgeBudget = knowledge.length;
  let leadFactsBudget = leadFacts.length;
  let fittedKnowledge = knowledge;
  let fittedLeadFacts = leadFacts;
  const buildSystem = (rulesText: string) =>
    [
      "GLOBAL BRAIN RULES (highest priority):",
      rulesText,
      "Return the JSON object exactly as requested. Every claim must come from the knowledge or verified lead facts below; never invent one.",
    ].join("\n\n");
  const buildUser = (knowledgeText: string, factsText: string, instructionText: string) =>
    [
      `USER KNOWLEDGE BASE\n${knowledgeText || "(empty)"}`,
      `LEAD VERIFIED FACTS (major issues first)\n${factsText || "(none verified)"}`,
      draft ? `CURRENT DRAFT (edit only what the instruction names)\n${draft}` : "",
      blocklist,
      instructionText ? `SPECIAL USER REWRITE INSTRUCTION\n${instructionText}` : "",
      "Write the brand-new email now.",
      REWRITE_GOD_LEVEL_TAIL,
    ]
      .filter(Boolean)
      .join("\n\n");
  const totalTokens = (knowledgeText: string, factsText: string) =>
    estimatePromptTokens(buildSystem(rules) + buildUser(knowledgeText, factsText, instruction));

  while (
    totalTokens(fittedKnowledge, fittedLeadFacts) > REWRITE_INPUT_TOKEN_LIMIT &&
    (knowledgeBudget > 0 || leadFactsBudget > 0)
  ) {
    if (leadFactsBudget >= knowledgeBudget && leadFactsBudget > 0) {
      leadFactsBudget = Math.floor(leadFactsBudget * 0.7);
      fittedLeadFacts = clip(leadFacts, leadFactsBudget);
    } else if (knowledgeBudget > 0) {
      knowledgeBudget = Math.floor(knowledgeBudget * 0.7);
      fittedKnowledge = clip(knowledge, knowledgeBudget);
    } else {
      break;
    }
  }

  const system = [
    "GLOBAL BRAIN RULES (highest priority):",
    rules,
    "Return the JSON object exactly as requested. Every claim must come from the knowledge or verified lead facts below; never invent one.",
  ].join("\n\n");

  const user = buildUser(fittedKnowledge, fittedLeadFacts, instruction);

  return {
    system,
    user,
    chars: system.length + user.length,
    estimatedTokens: estimatePromptTokens(system + user),
  };
}
