/**
 * Conversational fast-path.
 *
 * A greeting does not need the knowledge base, operator memory, tool schemas
 * or a reasoning model. Keeping this classification tiny and pure lets the
 * chat route answer "hi" from the fastest healthy model in about a second.
 */

const GREETING =
  /^(?:hi|hey|hello|yo|hiya|good morning|good afternoon|good evening|howdy|sup|what'?s up|thanks|thank you|thx|cheers|ok|okay|great|cool|nice|perfect|got it|bye|goodbye|see you)\b/i;

const SHORT_QUESTION =
  /^(?:who are you|what can you do|what is this|how do(?:es)? (?:this|it) work|help|are you there)\??$/i;

export function normalizeChatText(raw: string): string {
  return (raw ?? "")
    .replace(/\s+/g, " ")
    .replace(/^[\s"'`]+|[\s"'`]+$/g, "")
    .trim();
}

/**
 * True for greetings, acknowledgements and a handful of short product
 * questions — the turns that must never wait on retrieval or tools.
 */
export function isTrivialChatTurn(raw: string): boolean {
  const text = normalizeChatText(raw);
  if (!text) return false;
  if (text.length > 80) return false;
  if (GREETING.test(text)) return true;
  if (SHORT_QUESTION.test(text)) return true;
  // "hi there", "hello!", "thanks so much"
  const words = text.replace(/[^\p{L}\s]/gu, "").split(/\s+/).filter(Boolean);
  return words.length <= 3 && /^(?:hi|hey|hello|thanks|thank|ok|okay|great|cool)$/i.test(words[0] ?? "");
}

/**
 * Lean system prompt for the fast path. Deliberately short: no KB dump, no
 * memory, no tool catalogue, so the upstream prompt stays well under 500 tokens.
 */
export function buildFastChatSystemPrompt(input: {
  userName?: string | null;
  currentPath?: string;
  productName?: string;
} = {}): string {
  const name = (input.userName ?? "").trim();
  const product = input.productName ?? "Knowrevo";
  return [
    `You are the ${product} assistant.`,
    name ? `The user is ${name}.` : "",
    input.currentPath ? `They are on ${input.currentPath}.` : "",
    "Answer greetings and short questions in one or two friendly, direct sentences.",
    "Never invent prices, offers, data or actions. If they ask for real workspace work, say you can do it in Agent mode.",
    "No emoji, no filler, no markdown headings.",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Pipeline/status questions are answered from the deterministic workspace
 * snapshot the client already computed. No LLM call, no tools, no wait.
 */
export function isPipelineSummaryTurn(raw: string): boolean {
  const text = normalizeChatText(raw).toLowerCase();
  if (!text || text.length > 160) return false;
  return /(?:summari[sz]e|summary of|quick summary|status of|status update|overview of|snapshot of).*(?:pipeline|workspace|leads?|outreach|account|dashboard)/i.test(
    text,
  ) || /^(?:how many|number of) (?:leads?|prospects?|emails?|drafts?|replies|campaigns?|follow-?ups?)/i.test(
    text,
  ) || /\b(?:pipeline|workspace)\s+(?:status|summary|update)\b/i.test(text);
}

// ---------------------------------------------------------------------------
// Chat vs. Operator classification
// ---------------------------------------------------------------------------

/** Openers that are asking for an explanation, not an action. */
const QUESTION_OPENER =
  /^(?:how|what|why|when|where|who|which|whose|is|are|was|were|do|does|did|can|could|should|would|will|explain|describe|tell|summari[sz]e|compare|help me understand)\b/i;

/** Verbs that mean "change something in my workspace". */
const ACTION_OPENER =
  /^(?:please\s+)?(?:find|discover|search|source|get|import|add|create|make|build|plan|launch|run|start|send|delete|remove|update|change|edit|approve|reject|archive|pause|resume|navigate|open|go|sync|connect|schedule|draft|write|generate|qualify|enrich|save|move|assign|tag|upload|download)\b/i;

const ACTION_WITH_OBJECT =
  /\b(?:add|save|import|delete|remove|update|change|create|send|approve|reject|archive|pause|resume|sync|connect|navigate|schedule|launch)\b[^.?!]{0,40}\b(?:leads?|campaigns?|emails?|drafts?|replies|settings|sheet|gmail|knowledge|inbox|follow-?ups?)\b/i;

export type ChatIntent = "chat" | "operator" | "discovery";

/**
 * Decide what a message needs BEFORE a model is picked. Conversation runs on a
 * tiny prompt with zero tool schemas (answers in seconds, never fails on tool
 * capacity); app actions get the tool-calling Operator; prospect discovery has
 * a deterministic pipeline that does not need a tool-calling model at all.
 */
export function classifyChatIntent(raw: string): ChatIntent {
  const text = normalizeChatText(raw);
  if (!text) return "chat";
  if (isTrivialChatTurn(text)) return "chat";
  if (parseDiscoveryIntent(text)) return "discovery";
  if (QUESTION_OPENER.test(text)) return "chat";
  if (ACTION_OPENER.test(text)) return "operator";
  if (ACTION_WITH_OBJECT.test(text)) return "operator";
  return "chat";
}

export interface DiscoveryIntent {
  industry: string;
  location: string;
  count: number;
}

const DISCOVERY_VERB = /\b(?:find|discover|search(?:\s+for)?|get|source|build me a list of|list)\b/i;

/**
 * "Find 5 dental clinics in Austin with outdated websites" -> niche, location
 * and count, so the deterministic discovery pipeline can run without ever
 * waiting on a tool-calling model.
 */
export function parseDiscoveryIntent(raw: string): DiscoveryIntent | null {
  const text = normalizeChatText(raw);
  if (!text || text.length > 240) return null;
  if (!DISCOVERY_VERB.test(text)) return null;
  if (!/\b(?:in|near|around|within)\b/i.test(text)) return null;

  const match = text.match(
    /\b(?:find|discover|search(?:\s+for)?|get|source|list)\s+(?:me\s+)?(\d{1,3}\s+)?([\p{L}\d&'’\-\s]{2,60}?)\s+(?:in|near|around|within)\s+([\p{L}\d,.''\-\s]{2,60})/iu,
  );
  if (!match) return null;

  const count = Math.max(3, Math.min(20, Number((match[1] ?? "").trim()) || 8));
  const industry = (match[2] ?? "")
    .replace(/\b(?:prospects?|leads?|businesses?|companies|clients?|with|that|who|and|for)\b.*$/i, "")
    .trim();
  const location = (match[3] ?? "")
    .replace(/\b(?:with|that|who|and|having|whose|which)\b.*$/i, "")
    .replace(/[.?!]+$/, "")
    .trim();

  if (!industry || !location) return null;
  return { industry, location, count };
}

/** The last user turn in a plain chat message list, if any. */
export function lastUserText(contents: { role?: string; parts?: { text?: string }[] }[]): string {
  for (let i = contents.length - 1; i >= 0; i -= 1) {
    const turn = contents[i];
    if (turn?.role && turn.role !== "user") continue;
    const text = (turn?.parts ?? [])
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join(" ")
      .trim();
    if (text) return text;
  }
  return "";
}
