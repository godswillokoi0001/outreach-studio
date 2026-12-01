/**
 * Deterministic copy rules shared by the writer's quality gate and the
 * Gatekeeper's Layer 1.
 *
 * Three failures reached real inboxes and are impossible to leave to a model:
 *   1. sentence 1 was the prospect's own homepage copy with our→your swapped,
 *   2. paragraph 2 began with a cold, disconnected sentence,
 *   3. the copy used technical jargon ("unencrypted HTTP") instead of what a
 *      person actually sees on their phone.
 */

const VOICE_STOPWORDS = new Set([
  "about", "after", "again", "also", "always", "because", "before", "being", "between", "could",
  "every", "their", "there", "these", "thing", "things", "those", "through", "under", "which",
  "while", "would", "should", "really", "still", "where", "when", "what", "with", "from", "that",
  "this", "have", "your", "yours", "ours", "very", "just", "into", "over", "onto", "they", "them",
  "were", "been", "much", "more", "most", "some", "such", "than", "then", "only", "even", "like",
]);

export interface EmailParagraphs {
  greetingLine: string;
  /** Paragraphs after the greeting, in order (the sign-off is one of them). */
  paragraphs: string[];
}

export function splitEmailParagraphs(body: string): EmailParagraphs {
  const lines = String(body ?? "").replace(/\r\n/g, "\n").trim().split("\n");
  const greetingIndex = lines.findIndex((line) => /^\s*(hi|hello|hey|dear|good morning|good afternoon)\b/i.test(line));
  const greetingLine = greetingIndex >= 0 ? (lines[greetingIndex] ?? "").trim() : "";
  const rest = lines.slice(greetingIndex >= 0 ? greetingIndex + 1 : 0).join("\n");
  const paragraphs = rest
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean);
  return { greetingLine, paragraphs };
}

export function firstSentence(text: string): string {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  const match = clean.match(/^.*?[.!?](?=\s|$)/);
  return (match?.[0] ?? clean).trim();
}

/**
 * Words that survive the our/we → your/you swap, so a lightly rewritten site
 * sentence still looks like the site's sentence.
 */
export function voiceTokens(text: string): string[] {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/\bour\b|\bours\b/g, "your")
    .replace(/\bwe\b|\bus\b/g, "you")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length >= 4 && !VOICE_STOPWORDS.has(word));
}

export interface ParrotingVerdict {
  parroted: boolean;
  /** Share of the opening sentence's meaningful words found in the site copy. */
  overlap: number;
  matched: string[];
}

/**
 * Compare the opening sentence with the prospect's own scraped words. More than
 * 55% shared vocabulary, after normalising our/we → your/you, means the email is
 * repeating their homepage back at them instead of reacting to it.
 */
export function detectParrotedSiteCopy(body: string, siteText: string | null | undefined): ParrotingVerdict {
  const opening = firstSentence(splitEmailParagraphs(body).paragraphs[0] ?? "");
  const sentenceTokens = voiceTokens(opening);
  const corpus = new Set(voiceTokens(siteText ?? ""));
  if (sentenceTokens.length < 4 || corpus.size === 0) {
    return { parroted: false, overlap: 0, matched: [] };
  }
  const matched = Array.from(new Set(sentenceTokens.filter((token) => corpus.has(token))));
  const overlap = matched.length / sentenceTokens.length;
  return { parroted: overlap > 0.55, overlap, matched };
}

export interface JargonHit {
  label: string;
  plain: string;
  pattern: RegExp;
}

/** Technical or marketing language, with the plain-English replacement. */
export const JARGON_HITS: JargonHit[] = [
  { pattern: /\bunencrypted\s+https?\b/gi, label: '"unencrypted HTTP"', plain: 'a browser "Not Secure" warning' },
  { pattern: /\bssl\s+certificate\b/gi, label: '"SSL certificate"', plain: 'a browser "Not Secure" warning' },
  { pattern: /\bhttps?\s+protocol\b/gi, label: '"HTTPS protocol"', plain: 'a browser "Not Secure" warning' },
  { pattern: /\byour\s+online\s+presence\b/gi, label: '"your online presence"', plain: "your website" },
  { pattern: /\babove[- ]the[- ]fold\b/gi, label: '"above-the-fold"', plain: "the first screen" },
  { pattern: /\bhigh[- ]value\s+visitors?\b/gi, label: '"high-value visitors"', plain: "people who are ready to get in touch" },
  { pattern: /\bshowcases?\s+deep\s+expertise\b/gi, label: '"showcases deep expertise"', plain: "shows what you actually do" },
  { pattern: /\bstood\s+out\b/gi, label: '"stood out"', plain: "caught my eye" },
  { pattern: /\bworth\s+a\s+brief\s+chat\b/gi, label: '"worth a brief chat"', plain: "worth a quick look" },
  { pattern: /^when\s+visitors\s+land\b/gim, label: 'the abrupt "When visitors land…" opener', plain: "When a new family looks you up on their phone" },
];

export function findJargon(text: string): JargonHit[] {
  const value = String(text ?? "");
  return JARGON_HITS.filter((hit) => {
    hit.pattern.lastIndex = 0;
    return hit.pattern.test(value);
  });
}

/** Apply every jargon replacement, so the $0 fix can rescue a payload. */
export function replaceJargon(text: string): { text: string; replaced: string[] } {
  let out = String(text ?? "");
  const replaced: string[] = [];
  for (const hit of JARGON_HITS) {
    hit.pattern.lastIndex = 0;
    if (!hit.pattern.test(out)) continue;
    replaced.push(hit.label);
    hit.pattern.lastIndex = 0;
    out = out.replace(hit.pattern, hit.plain);
  }
  return { text: out, replaced };
}

const BRIDGE_OPENERS = [
  "because", "so ", "so,", "that's why", "thats why", "that is why", "which is why", "which means",
  "the only catch", "the catch is", "the thing is", "here's the thing", "heres the thing", "that said",
  "but ", "and ", "as a result", "while ", "when i checked", "when i looked", "on my phone", "what i noticed",
  "sadly", "unfortunately", "it's just that", "the trouble is", "one thing i noticed", "i noticed",
  "so when", "and when", "then ", "also ", "now ", "right now", "today",
];

/** A reference back to what paragraph 1 just said. */
const ANAPHORA_RE = /\b(?:them|their|they|these|those|it|its|this|that|which|you|your)\b/i;

/** The cold, inventory-style openers that arrive from nowhere. */
const COLD_OPENER_RE =
  /^(?:when|once|as)\s+(?:visitors|someone|a\s+visitor|people|families|prospects|customers|patients)\s+(?:land|arrive|visit|come|look)\b|^(?:visitors|people|families|prospects|customers|patients)\s+(?:land|arrive|visit)\b|^the\s+(?:site|website|page|homepage)\s+(?:loads|is|has|shows|takes)\b/i;

/**
 * Paragraph 2 must pick up paragraph 1's thread. A connector, a back-reference
 * ("them", "their", "which") or a shared concrete word all count; only a cold,
 * brand-new subject with none of those is a jump.
 */
export function hasConversationalBridge(body: string): boolean {
  const { paragraphs } = splitEmailParagraphs(body);
  const first = paragraphs[0] ?? "";
  const second = paragraphs[1] ?? "";
  if (!first || !second) return true;
  const opener = second.toLowerCase().replace(/^["“'(\s]+/, "");
  if (COLD_OPENER_RE.test(opener)) return false;
  if (BRIDGE_OPENERS.some((word) => opener.startsWith(word))) return true;
  // A reference inside the first sentence of paragraph 2 keeps the thread.
  const firstSentenceOfSecond = firstSentence(second);
  if (ANAPHORA_RE.test(firstSentenceOfSecond)) return true;

  const firstWords = new Set(voiceTokens(first));
  const secondWords = voiceTokens(second).slice(0, 12);
  return secondWords.some((word) => firstWords.has(word));
}

const PREVIEW_OFFER_RE = /\b(?:free\s+(?:preview|mockup|mock-up|look)|homepage\s+mockup|mockup|mock-up|preview\s+over|send\s+(?:it|one|a\s+quick)\s+over)\b/i;

const SENDER_CONTEXT_RE =
  /\b(?:i'?m\s+a[n]?\s+[\w\s&/-]{2,40}(?:designer|developer|web|frontend|front-end|marketer|consultant|specialist|strategist|coach|founder|freelancer)|i\s+am\s+a[n]?\s+[\w\s&/-]{2,40}(?:designer|developer|web|frontend|front-end|marketer|consultant|specialist|strategist|coach|founder|freelancer)|i\s+(?:build|design|develop|make|create|fix)\s+(?:[\w-]+\s+){0,3}(?:websites?|web\s?sites?|homepages?|landing\s+pages?|sites?|mockups?)|my\s+work|i\s+work\s+with|i\s+help\s+[\w\s&/-]{2,35}\s+(?:get|build|grow|reach|show))\b/i;

/** Does the email say, briefly and naturally, who is writing? */
export function hasSenderContext(body: string): boolean {
  return SENDER_CONTEXT_RE.test(String(body ?? ""));
}

/** Is the call to action offering a free preview/mockup? */
export function offersPreview(body: string): boolean {
  return PREVIEW_OFFER_RE.test(String(body ?? ""));
}

/**
 * Reports whether a preview offer arrives with no line about the sender.
 * The writer prompt requires that line; it is advice, not a gate, because a
 * short personal email legitimately says nothing about the sender.
 */
export function needsSenderContext(body: string): boolean {
  return offersPreview(body) && !hasSenderContext(body);
}

export interface CopyAudit {
  parroted: ParrotingVerdict;
  jargon: JargonHit[];
  bridgeMissing: boolean;
  /** Advice for the writer/rewrite prompt; never a send blocker. */
  senderContextMissing: boolean;
}

/** One call for the writer's quality gate and the Gatekeeper's Layer 1. */
export function auditCopy(body: string, siteText?: string | null): CopyAudit {
  return {
    parroted: detectParrotedSiteCopy(body, siteText ?? ""),
    jargon: findJargon(body),
    bridgeMissing: !hasConversationalBridge(body),
    senderContextMissing: needsSenderContext(body),
  };
}
