/**
 * The one canonical outreach rulebook.
 *
 * Compose, Rewrite and the Gatekeeper all import these rules, so an email that
 * one of them rejects can never be waved through by another. Everything here is
 * deterministic and free: no model call is needed to know that a draft recites
 * the prospect's About page back at them or stacks two sign-offs.
 */

import {
  applyCanonicalSignOff,
  isSenderNameLine,
  splitSenderName,
  stripDuplicateSignOff,
  type SenderIdentity,
} from "./signoff";
import { isRoleOnlyGreetingName, isTeamGreetingName } from "./contact-name";

export type OutreachRuleCode =
  | "parroted_opener"
  | "robotic_flow"
  | "missing_sender_context"
  | "cta_alignment"
  | "salutation_hygiene"
  | "double_signoff"
  | "subject_lowercase"
  | "subject_sounds_generated";

export interface OutreachRuleViolation {
  code: OutreachRuleCode;
  /** Short label, e.g. "Recited their own copy". */
  label: string;
  /** Plain-English sentence a non-technical user understands. */
  reason: string;
  /** True when a rewrite can repair it without any new information. */
  autoFixable: boolean;
}

/* ------------------------------------------------------------------ */
/* Normalisation & text slicing                                        */
/* ------------------------------------------------------------------ */

/** Curly quotes and non-breaking/en/em dashes never bypass these rules. */
export function normalizeRuleText(value: string | null | undefined): string {
  return String(value ?? "")
    .replace(/[\u2018\u2019\u201B\u2032\u00B4]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\u00A0/g, " ");
}

const GREETING_PREFIX_RE =
  /^\s*(?:hi|hello|hey|dear|good morning|good afternoon)\s+[^,\n!]{0,40}[,!]\s*/i;

export function splitParagraphs(body: string): string[] {
  return normalizeRuleText(body)
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
}

export function splitSentences(text: string): string[] {
  return normalizeRuleText(text)
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/** The first sentence after the greeting — the line that decides the open rate. */
export function firstSentenceOf(body: string): string {
  const withoutGreeting = normalizeRuleText(body).replace(GREETING_PREFIX_RE, "");
  const firstParagraph = withoutGreeting.split(/\n\s*\n/)[0] ?? "";
  return splitSentences(firstParagraph)[0] ?? "";
}

export function greetingNameOf(body: string): string | null {
  const match = normalizeRuleText(body).match(
    /^\s*(?:hi|hello|hey|dear|good morning|good afternoon)\s+([^,\n!]{1,60})[,!]/i,
  );
  const name = (match?.[1] ?? "").trim();
  return name || null;
}

/* ------------------------------------------------------------------ */
/* A. Parroted site copy / bio recitation                               */
/* ------------------------------------------------------------------ */

const PARROTED_OPENER_PATTERNS: { pattern: RegExp; label: string }[] = [
  { pattern: /^you(?:'re| are) (?:a|an|the)\s+/i, label: "recites their own “You are a…” bio" },
  { pattern: /^it is (?:always )?your desire\b/i, label: "recites their stated mission" },
  { pattern: /^your (?:page|article|post|blog post|web ?page) on\b/i, label: "quotes a scraped page title" },
  { pattern: /^your (?:mission|vision|values) (?:is|are)\b/i, label: "recites their mission statement" },
];

/** Visitor slogans a prospect writes about themselves, never about a sender. */
const PARROTED_SLOGAN_RE =
  /\b(you are welcome here|you'?re welcome here|join us (?:this|every|each|for)|come as you are|we invite you to|all are welcome)\b/i;

const FUNCTION_WORDS = new Set([
  "about", "above", "after", "again", "against", "also", "among", "and", "another", "any", "are",
  "because", "been", "before", "being", "below", "between", "both", "but", "can", "could", "did",
  "does", "doing", "down", "during", "each", "either", "else", "even", "ever", "every", "few",
  "for", "from", "further", "had", "has", "have", "having", "here", "hers", "herself", "him",
  "himself", "his", "how", "however", "into", "its", "itself", "just", "less", "like", "many",
  "may", "might", "more", "most", "much", "must", "near", "need", "never", "not", "now", "off",
  "once", "only", "other", "others", "ought", "over", "own", "per", "quite", "rather", "same",
  "shall", "she", "should", "since", "some", "still", "such", "than", "that", "the", "their",
  "theirs", "them", "themselves", "then", "there", "these", "they", "this", "those", "though",
  "through", "thus", "too", "under", "until", "upon", "very", "was", "were", "what", "when",
  "where", "whether", "which", "while", "who", "whom", "whose", "why", "will", "with", "within",
  "without", "would", "yet", "your", "yours", "yourself", "you", "are",
]);

const PRONOUN_SWAP: Record<string, string> = { we: "you", our: "your", us: "you", ourselves: "yourself" };

/** Distinctive (non-stopword) tokens, with we/our/us normalised to you/your. */
function distinctiveTokens(text: string): string[] {
  return normalizeRuleText(text)
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^a-z0-9'\s]/g, " ")
    .split(/\s+/)
    .map((word) => word.replace(/'s$/, "").replace(/^'+|'+$/g, ""))
    .map((word) => PRONOUN_SWAP[word] ?? word)
    .filter((word) => word.length >= 4 && !FUNCTION_WORDS.has(word));
}

/**
 * Share of the opening sentence's distinctive words that already exist in the
 * prospect's own site copy. A `We → You` copy-paste scores close to 100%.
 */
export function siteCopyOverlap(firstSentence: string, siteText: string | null | undefined): number {
  const site = new Set(distinctiveTokens(siteText ?? ""));
  // Too little site copy to judge: never accuse on a two-word heading.
  if (site.size < 12) return 0;
  const draft = new Set(distinctiveTokens(firstSentence));
  if (draft.size === 0) return 0;
  let shared = 0;
  for (const token of draft) if (site.has(token)) shared += 1;
  return shared / draft.size;
}

export const PARROTED_SITE_OVERLAP = 0.45;

export function parrotedOpenerReason(
  body: string,
  leadSiteText?: string | null,
): OutreachRuleViolation | null {
  const opening = firstSentenceOf(body);
  if (!opening) return null;
  const hit = PARROTED_OPENER_PATTERNS.find((entry) => entry.pattern.test(opening));
  if (hit) {
    return {
      code: "parroted_opener",
      label: "Recited their own copy",
      reason: `Sentence 1 ${hit.label} instead of reacting to their work in your own words.`,
      autoFixable: true,
    };
  }
  if (PARROTED_SLOGAN_RE.test(opening)) {
    return {
      code: "parroted_opener",
      label: "Quoted a visitor slogan",
      reason:
        "Sentence 1 repeats a slogan written for their visitors (\"you are welcome here\", \"join us every…\") instead of a real human reaction.",
      autoFixable: true,
    };
  }
  const overlap = siteCopyOverlap(opening, leadSiteText);
  if (overlap > PARROTED_SITE_OVERLAP) {
    return {
      code: "parroted_opener",
      label: "Copied their homepage",
      reason: `Sentence 1 reuses ${Math.round(overlap * 100)}% of the wording from their own site copy — say something specific in your own words instead.`,
      autoFixable: true,
    };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* B. Robotic flow & brochure filler                                    */
/* ------------------------------------------------------------------ */

const ABRUPT_FLOW_OPENERS: { pattern: RegExp; label: string }[] = [
  {
    pattern: /^when\s+(?:[a-z0-9'-]+\s+){0,4}visitors\s+land\b/i,
    label: "jumps abruptly into \"when visitors land\"",
  },
  { pattern: /^i noticed\b/i, label: "opens a paragraph with \"I noticed\"" },
  {
    pattern: /^(?:here'?s|there'?s) (?:the thing|a quick|one thing)\b/i,
    label: "uses a checklist transition",
  },
];

const BROCHURE_FILLER_RE =
  /\b(turning (?:those|these|more)?\s*(?:visits|visitors|interest|traffic) into|contact point|your online presence|your site could (?:guide|start capturing|help)|above-the-fold|high-value visitors?|showcases? deep expertise|stood out|unencrypted http|ssl certificate|just a friendly suggestion|worth a brief chat|came across your website|hope this finds you well)\b/i;

export function brochureFillerIn(body: string): string[] {
  const found: string[] = [];
  const text = normalizeRuleText(body);
  for (const match of text.matchAll(new RegExp(BROCHURE_FILLER_RE.source, "gi"))) {
    const phrase = (match[0] ?? "").toLowerCase();
    if (phrase && !found.includes(phrase)) found.push(phrase);
  }
  return found;
}

/**
 * The $0 repair for robotic flow: drop brochure-filler sentences and the
 * abrupt opening sentence of any later paragraph. Never touches the greeting.
 */
export function stripRuleBreachingSentences(body: string): { body: string; removed: string[] } {
  const source = normalizeRuleText(body).replace(/\r\n/g, "\n");
  const greetingMatch = source.match(GREETING_PREFIX_RE);
  const greeting = greetingMatch?.[0] ?? "";
  const rest = source.slice(greeting.length);
  const removed: string[] = [];
  const paragraphs = rest.split(/\n\s*\n/);
  const kept: string[] = [];

  paragraphs.forEach((paragraph, index) => {
    let sentences = splitSentences(paragraph);
    if (index > 0 && sentences.length > 0) {
      const hit = ABRUPT_FLOW_OPENERS.find((entry) => entry.pattern.test(sentences[0] ?? ""));
      if (hit) {
        removed.push(hit.label);
        sentences = sentences.slice(1);
      }
    }
    sentences = sentences.filter((sentence) => {
      if (!BROCHURE_FILLER_RE.test(sentence)) return true;
      removed.push("used brochure-style filler");
      return false;
    });
    const text = sentences.join(" ").trim();
    if (text) kept.push(text);
  });

  return {
    body: [greeting.trim(), ...kept].filter(Boolean).join("\n\n"),
    removed,
  };
}

export function roboticFlowViolations(body: string): OutreachRuleViolation[] {
  const paragraphs = splitParagraphs(body);
  const violations: OutreachRuleViolation[] = [];
  for (let index = 1; index < paragraphs.length; index += 1) {
    const opening = splitSentences(paragraphs[index] ?? "")[0] ?? "";
    const hit = ABRUPT_FLOW_OPENERS.find((entry) => entry.pattern.test(opening));
    if (!hit) continue;
    violations.push({
      code: "robotic_flow",
      label: "Abrupt jump",
      reason: `Paragraph ${index + 1} ${hit.label} with no conversational bridge from the paragraph before it.`,
      autoFixable: true,
    });
    break;
  }
  const filler = brochureFillerIn(body);
  if (filler.length > 0) {
    violations.push({
      code: "robotic_flow",
      label: "Brochure filler",
      reason: `Remove the stiff AI brochure wording: "${filler.slice(0, 3).join('", "')}".`,
      autoFixable: true,
    });
  }
  return violations;
}

/* ------------------------------------------------------------------ */
/* C. Sender context before a mockup pitch                              */

const OFFER_RE = /\b(mock ?up|mock-up|homepage concept|concept design|new homepage|redesign|preview)\b/i;

const SENDER_CONTEXT_RE =
  /\b(i'?m a|i am a|i build|i design|i develop|i make|i craft|i run|i work with|i'?ve built|i'?ve designed|i'?ve made|my work|my portfolio|portfolio|i help|i fix|i work on|i spend my (?:days|time))\b/i;

export function offersAMockup(body: string): boolean {
  return OFFER_RE.test(normalizeRuleText(body));
}

export function hasSenderContext(body: string): boolean {
  return SENDER_CONTEXT_RE.test(normalizeRuleText(body));
}

/* ------------------------------------------------------------------ */
/* D. Touch 1 CTA alignment                                             */
/* ------------------------------------------------------------------ */

/**
 * A free mockup/preview offer is the approved Master Knowledge Touch 1 CTA and
 * is never flagged. Only asking for a call/meeting is out of bounds on Touch 1.
 */
const TOUCH1_CALL_PUSH_RE =
  /\b(worth a brief chat|15 minutes on your calendar|fifteen minutes on your calendar|hop on a quick call|jump on a (?:quick )?call|schedule a call|book a call|book some time|your calendar)\b/i;

export function touchOneCallPush(body: string): boolean {
  return TOUCH1_CALL_PUSH_RE.test(normalizeRuleText(body));
}

/* ------------------------------------------------------------------ */
/* E. Salutation hygiene                                                */
/* ------------------------------------------------------------------ */

const BLACKLISTED_GREETING_WORDS = new Set([
  "directions",
  "map",
  "maps",
  "home",
  "homepage",
  "church",
  "ministry",
  "ministries",
  "office",
  "admin",
  "find",
  "n/a",
  "na",
  "none",
  "unknown",
  "contact",
  "team",
]);

export function salutationProblem(
  body: string,
  leadCompany?: string | null,
): OutreachRuleViolation | null {
  const name = greetingNameOf(body);
  if (!name) return null;
  // "Hello <Church> team," greets the organisation — org words are expected.
  if (isTeamGreetingName(name)) return null;
  if (isRoleOnlyGreetingName(name)) {
    return {
      code: "salutation_hygiene",
      label: "Role placeholder greeting",
      reason: `The greeting "${name}" is a job title, not a verified person's name. Use the verified first name, "Hello <organisation> team," or "Hi there,".`,
      autoFixable: true,
    };
  }
  const words = name
    .toLowerCase()
    .split(/[\s,/|-]+/)
    .map((word) => word.replace(/[^a-z0-9/]/g, ""))
    .filter(Boolean);
  if (words.length === 0) return null;

  const blacklisted = words.find((word) => BLACKLISTED_GREETING_WORDS.has(word));
  if (blacklisted) {
    return {
      code: "salutation_hygiene",
      label: "Polluted greeting",
      reason: `The greeting "${name}" contains a nav/page word ("${blacklisted}"). Use the person's first name, or "Hi there,".`,
      autoFixable: true,
    };
  }
  if (words.length >= 3) {
    return {
      code: "salutation_hygiene",
      label: "Polluted greeting",
      reason: `The greeting "${name}" reads like a page heading glued to a name (${words.length} words). Use the person's first name, or "Hi there,".`,
      autoFixable: true,
    };
  }
  const companyWords = new Set(
    String(leadCompany ?? "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 4),
  );
  const companyHit = words.find((word) => companyWords.has(word));
  if (companyHit) {
    return {
      code: "salutation_hygiene",
      label: "Polluted greeting",
      reason: `The greeting "${name}" mixes the organisation name ("${companyHit}") into the person's name. Use "Hi there," instead.`,
      autoFixable: true,
    };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* F. One canonical sign-off                                            */
/* ------------------------------------------------------------------ */

export const CLOSING_SALUTATIONS = [
  "many blessings",
  "grace and peace",
  "best regards",
  "kind regards",
  "warm regards",
  "all the best",
  "best wishes",
  "thanks so much",
  "many thanks",
  "thank you",
  "god bless",
  "blessings",
  "sincerely",
  "respectfully",
  "regards",
  "warmly",
  "looking forward",
  "talk soon",
  "speak soon",
  "cheers",
  "thanks",
  "peace",
  "best",
];

const CLOSING_LINE_RE = new RegExp(
  `^(?:${CLOSING_SALUTATIONS.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})[\\s,!.]*$`,
  "i",
);

export function isClosingLine(line: string): boolean {
  return CLOSING_LINE_RE.test(normalizeRuleText(line).trim());
}

/** How many closing words sit in the last six non-empty lines. */
export function countClosingSalutations(body: string): number {
  const lines = normalizeRuleText(body)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.slice(-6).filter((line) => isClosingLine(line)).length;
}

export interface SignOffOptions {
  valediction?: string;
  company?: string | null;
  role?: string | null;
}

function isSignatureDetail(line: string, identity: SenderIdentity): boolean {
  const value = line.toLowerCase().replace(/[.,!;:'"()]+$/g, "").trim();
  if (!value) return false;
  const company = String(identity.company ?? "").toLowerCase().trim();
  const role = String(identity.role ?? "").toLowerCase().trim();
  if (company && (value === company || value.includes(company))) return true;
  if (role && (value === role || value.startsWith(`${role},`))) return true;
  return /^(?:founder|co-?founder|ceo|owner|director|principal|consultant|freelancer|designer|developer|marketer|strategist|specialist|agency|studio)$/i.test(
    value,
  );
}

/**
 * Strip every trailing closing block (Blessings, Best, name, title, company)
 * bottom-up, then append exactly one clean canonical sign-off. Idempotent.
 */
export function enforceSingleCanonicalSignOff(
  body: string,
  senderName?: string | null,
  options: SignOffOptions = {},
): string {
  const source = String(body ?? "").replace(/\r\n/g, "\n").trimEnd();
  if (!source.trim()) return source;
  const sender = splitSenderName(senderName ?? "");
  const identity: SenderIdentity = {
    fullName: sender.full,
    firstName: sender.first,
    company: options.company ?? "",
    role: options.role ?? "",
  };

  const deduped = stripDuplicateSignOff(source, sender.full || null);
  const lines = deduped.split("\n");
  let end = lines.length - 1;
  while (end >= 0 && !lines[end].trim()) end -= 1;

  let start = end + 1;
  let consumed = false;
  for (let index = end; index >= 0; index -= 1) {
    const line = lines[index].trim();
    // Blank lines inside a closing block never end the scan; the first prose
    // line does, because prose is not a closing, a name or a signature detail.
    if (!line) continue;
    const closing = isClosingLine(line);
    const name = Boolean(sender.full) && isSenderNameLine(line, identity);
    const detail = isSignatureDetail(line, identity);
    if (!closing && !name && !detail) break;
    consumed = true;
    start = index;
  }

  const stripped = consumed && start > 0 ? lines.slice(0, start).join("\n") : deduped;
  const cleaned = stripped.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
  if (!sender.full) return cleaned;

  const alreadyCanonical =
    countClosingSalutations(cleaned) === 1 && isSenderNameLine(cleaned.split("\n").filter(Boolean).slice(-1)[0] ?? "", identity);
  if (alreadyCanonical) return cleaned;

  return applyCanonicalSignOff(cleaned, identity, options.valediction ?? "Best");
}

/* ------------------------------------------------------------------ */
/* The combined pass                                                    */
/* ------------------------------------------------------------------ */

export interface OutreachCopyInput {
  body: string;
  kind?: "initial" | "followup" | "reply";
  leadCompany?: string | null;
  leadSiteText?: string | null;
  allowCallAsk?: boolean;
}

export function validateOutreachCopy(input: OutreachCopyInput): OutreachRuleViolation[] {
  const body = normalizeRuleText(input.body ?? "");
  if (!body.trim()) return [];
  const violations: OutreachRuleViolation[] = [];

  const parroted = parrotedOpenerReason(body, input.leadSiteText);
  if (parroted) violations.push(parroted);

  violations.push(...roboticFlowViolations(body));

  // A mockup pitch dropped in cold, after a recitation or a robotic jump, is
  // exactly the failure users reported. Warm human emails keep their CTA.
  if (
    (parroted || violations.some((violation) => violation.code === "robotic_flow")) &&
    offersAMockup(body) &&
    !hasSenderContext(body)
  ) {
    violations.push({
      code: "missing_sender_context",
      label: "No sender context",
      reason:
        "The mockup offer lands with no hint of who is sending it. Add one short, natural line about what you build before the ask.",
      autoFixable: true,
    });
  }

  if ((input.kind ?? "initial") === "initial" && !input.allowCallAsk && touchOneCallPush(body)) {
    violations.push({
      code: "cta_alignment",
      label: "Premature call ask",
      reason:
        "Touch 1 never asks for a call or a slot on their calendar. Offer a quick free mockup or a written reply instead.",
      autoFixable: true,
    });
  }

  const salutation = salutationProblem(body, input.leadCompany);
  if (salutation) violations.push(salutation);

  if (countClosingSalutations(body) >= 2) {
    violations.push({
      code: "double_signoff",
      label: "Double sign-off",
      reason:
        "The email ends with more than one closing word (e.g. \"Blessings,\" then \"Best,\"). Keep exactly one sign-off.",
      autoFixable: true,
    });
  }

  return violations;
}

/* ------------------------------------------------------------------ */
/* G. Human email subjects & first-word capitalization                  */
/* ------------------------------------------------------------------ */

export interface SubjectValidationContext {
  companyName?: string | null;
  contactName?: string | null;
  kind?: "initial" | "followup" | "reply";
  step?: number;
}

/** Strip leading fake `Re:` / `Fwd:` / `Fw:` prefixes from initial subjects. */
export function stripLeadingReplyForwardPrefix(subject: string): string {
  return String(subject ?? "")
    .replace(/^(?:(?:re|fwd|fw)\s*:\s*)+/i, "")
    .trim();
}

export interface SubjectValidationResult {
  valid: boolean;
  onlyCaseFixed: boolean;
  startsWithLowercase: boolean;
  soundsGenerated: boolean;
  rawSubject: string;
  normalizedSubject: string;
  issueCode: "subject_empty" | "subject_lowercase" | "subject_sounds_generated" | null;
  reasons: string[];
}

const BANNED_SUBJECT_FORMULAS: { pattern: RegExp; reason: string }[] = [
  {
    pattern: /^(?:a\s+)?(?:fresh|new|modern|clean)\s+homepage\s+concept\b/i,
    reason: 'uses an AI pitch formula ("Fresh homepage concept...")',
  },
  {
    pattern: /^(?:a\s+)?smoother\s+(?:way|navigation|experience|path)\b/i,
    reason: 'uses an AI pitch formula ("Smoother navigation/way...")',
  },
  {
    pattern: /^(?:a\s+)?simple\s+way\s+to\s+(?:serve|help|grow|boost)\b/i,
    reason: 'uses an AI pitch formula ("Simple way to serve/help...")',
  },
  {
    pattern: /^(?:a\s+)?quick\s+idea\s+to\s+give\b/i,
    reason: 'uses an AI pitch formula ("Quick idea to give...")',
  },
  {
    pattern: /^your\s+community'?s\s+\d+\s+reviews\s+deserve\b/i,
    reason: "uses a generated review-count cliché",
  },
  {
    pattern: /^quick\s+note\s+on\s+[a-z0-9-]+\.(?:org|com|net|church|io|co|edu|us|uk)\b/i,
    reason: "drops a raw website domain slug instead of the organization name",
  },
];

const RAW_DOMAIN_SLUG_RE =
  /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:org|com|net|church|io|co|edu|us|uk)\b/i;

const SUBJECT_HYPE_RE =
  /\b(?:unlock|elevate|transform|boost\s+your|revolutionize|supercharge)\b/i;

const SUBJECT_EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
const PLACEHOLDER_SUBJECT_RE = /verified\s+google\s+listing|google\s+listing|unnamed\s+prospect/i;
const GENERIC_SUBJECT_RE = /^(?:booking\s+page|page|website|homepage|contact\s+page|email|quick\s+question)$/i;
const PLACEHOLDER_ORG_SUBJECT_RE =
  /^(?:(?:verified\s+)?google\s+(?:business\s+)?listing|unnamed\s+prospect|n\/?a|na|none|null|unknown|find|gmail|yahoo|outlook|hotmail|icloud|aol|protonmail)$/i;

const TITLE_CASE_MINOR_WORDS = new Set(["a", "an", "and", "as", "at", "by", "for", "from", "in", "of", "on", "or", "the", "to", "your"]);

export function humanTitleCase(text: string): string {
  const words = text.toLowerCase().split(/(\s+)/);
  let wordIndex = 0;
  return words
    .map((part) => {
      if (/^\s+$/.test(part)) return part;
      const normalized = part.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
      if (!normalized) return part;
      const lower = normalized.toLowerCase();
      const title = wordIndex === 0 || !TITLE_CASE_MINOR_WORDS.has(lower)
        ? lower.charAt(0).toUpperCase() + lower.slice(1)
        : lower;
      wordIndex += 1;
      return part.replace(normalized, title);
    })
    .join("");
}

function capitalizeFirstAlpha(text: string): string {
  const index = text.search(/[A-Za-z]/);
  if (index === -1) return text;
  const ch = text[index]!;
  if (ch >= "A" && ch <= "Z") return text;
  return `${text.slice(0, index)}${ch.toUpperCase()}${text.slice(index + 1)}`;
}

function restoreProperNounsSentenceCase(text: string, context: SubjectValidationContext): string {
  let out = capitalizeFirstAlpha(text.toLowerCase());
  const properPhrases = [context.companyName, context.contactName]
    .map((v) => normalizeRuleText(v ?? "").trim())
    .filter((v) => v.length >= 2);
  for (const phrase of properPhrases) {
    for (const token of phrase.split(/\s+/)) {
      if (token.length < 2 || !/[A-Za-z]/.test(token)) continue;
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`\\b${escaped}\\b`, "gi"), token);
    }
  }
  return capitalizeFirstAlpha(out);
}

/**
 * Deterministic validator and first-word Sentence Case normalizer for every email
 * subject. Rejects lowercase-only subjects (`onlyCaseFixed: true`), AI-generated
 * pitch formulas, raw domain dumps, clickbait hype, exclamation marks, emojis,
 * ALL CAPS, and subjects over 9 words or 60 characters.
 */
export function validateAndNormalizeSubject(
  subject: string | null | undefined,
  context: SubjectValidationContext = {},
): SubjectValidationResult {
  const rawClean = normalizeRuleText(subject ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/^\s*subject\s*:\s*/i, "")
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  const isFollowup =
    context.kind === "followup" ||
    context.kind === "reply" ||
    (typeof context.step === "number" && context.step >= 2);
  const subjectText = isFollowup ? rawClean : stripLeadingReplyForwardPrefix(rawClean);
  const hadReplyPrefix = !isFollowup && subjectText !== rawClean;

  if (!subjectText) {
    return {
      valid: false,
      onlyCaseFixed: false,
      startsWithLowercase: false,
      soundsGenerated: false,
      rawSubject: rawClean,
      normalizedSubject: "",
      issueCode: "subject_empty",
      reasons: ["Missing email subject line."],
    };
  }

  // Actual follow-ups/replies in an existing thread may keep `Re:` as long as the
  // underlying thread subject is not a scraped placeholder or raw domain dump.
  if (isFollowup && /^re:\s+\S/i.test(subjectText)) {
    const inner = stripLeadingReplyForwardPrefix(subjectText);
    if (
      inner &&
      !PLACEHOLDER_SUBJECT_RE.test(inner) &&
      !RAW_DOMAIN_SLUG_RE.test(inner) &&
      !SUBJECT_EMOJI_RE.test(inner)
    ) {
      const normalizedThreadSubject = `Re: ${capitalizeFirstAlpha(inner)}`;
      return {
        valid: true,
        onlyCaseFixed: false,
        startsWithLowercase: false,
        soundsGenerated: false,
        rawSubject: rawClean,
        normalizedSubject: normalizedThreadSubject,
        issueCode: null,
        reasons: [],
      };
    }
  }

  const firstAlphaMatch = subjectText.match(/[A-Za-z]/);
  const firstAlpha = firstAlphaMatch?.[0] ?? "";
  const startsWithLowercase = Boolean(firstAlpha && firstAlpha >= "a" && firstAlpha <= "z");

  const alphaOnly = subjectText.replace(/[^A-Za-z]/g, "");
  const isAllCaps =
    alphaOnly.length >= 4 && alphaOnly === alphaOnly.toUpperCase() && !/[a-z]/.test(subjectText);

  const normalizedSubject = isAllCaps
    ? restoreProperNounsSentenceCase(subjectText, context)
    : capitalizeFirstAlpha(subjectText);

  const reasons: string[] = [];
  let soundsGenerated = false;

  if (PLACEHOLDER_SUBJECT_RE.test(subjectText)) {
    soundsGenerated = true;
    reasons.push("Subject contains a placeholder or scraped Google-listing label; use a human, prospect-specific subject.");
  } else if (GENERIC_SUBJECT_RE.test(subjectText)) {
    soundsGenerated = true;
    reasons.push("Subject is too generic; add a human, prospect-specific topic.");
  }

  for (const formula of BANNED_SUBJECT_FORMULAS) {
    if (formula.pattern.test(subjectText)) {
      soundsGenerated = true;
      reasons.push(`Subject ${formula.reason} — write a short, natural human subject instead.`);
      break;
    }
  }

  if (!soundsGenerated && RAW_DOMAIN_SLUG_RE.test(subjectText)) {
    soundsGenerated = true;
    reasons.push("Subject includes a raw domain name instead of the organization name.");
  }

  if (SUBJECT_HYPE_RE.test(subjectText)) {
    soundsGenerated = true;
    reasons.push("Subject uses marketing hype words; write in plain everyday words.");
  }

  if (subjectText.includes("!")) {
    soundsGenerated = true;
    reasons.push("Remove exclamation marks from the subject line.");
  }

  if (SUBJECT_EMOJI_RE.test(subjectText)) {
    soundsGenerated = true;
    reasons.push("Remove emojis from the subject line.");
  }

  if (isAllCaps) {
    soundsGenerated = true;
    reasons.push("Avoid ALL CAPS in the subject line; use normal Sentence Case.");
  }

  const wordCount = subjectText.split(/\s+/).filter(Boolean).length;
  if (wordCount > 9) {
    soundsGenerated = true;
    reasons.push(`Subject has ${wordCount} words — keep it concise (3–7 words, max 9).`);
  }

  if (subjectText.length > 60) {
    soundsGenerated = true;
    reasons.push(`Subject is ${subjectText.length} characters — keep it under 60 characters.`);
  }

  if (hadReplyPrefix && !soundsGenerated) {
    reasons.push("Remove fake Re:/Fwd: prefix from initial outreach subject.");
  }

  if (startsWithLowercase) {
    reasons.push("Subject must start with a capital first letter (Sentence Case).");
  }

  const onlyCaseFixed = (startsWithLowercase || hadReplyPrefix) && !soundsGenerated;
  const valid = !startsWithLowercase && !soundsGenerated && !hadReplyPrefix;
  const issueCode: SubjectValidationResult["issueCode"] = soundsGenerated
    ? "subject_sounds_generated"
    : startsWithLowercase || hadReplyPrefix
      ? "subject_lowercase"
      : null;

  return {
    valid,
    onlyCaseFixed,
    startsWithLowercase,
    soundsGenerated,
    rawSubject: rawClean,
    normalizedSubject,
    issueCode,
    reasons,
  };
}

function cleanOrgForSubject(companyName?: string | null): string {
  let name = normalizeRuleText(companyName ?? "")
    .replace(/\b(?:llc|inc\.?|ltd\.?|corp\.?|co\.?)\b/gi, "")
    .replace(/[|—–-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!name || RAW_DOMAIN_SLUG_RE.test(name) || PLACEHOLDER_ORG_SUBJECT_RE.test(name)) return "";
  const words = name.split(" ").filter(Boolean);
  if (words.length > 4) {
    name = words.slice(0, 3).join(" ");
  }
  if (name.length > 30) {
    name = words.slice(0, 2).join(" ");
  }
  return capitalizeFirstAlpha(name);
}

/**
 * Build a concise, human, first-word-capitalized fallback subject grounded in
 * verified research and the prospect's name — guaranteed to pass
 * `validateAndNormalizeSubject`.
 */
export function buildHumanFallbackSubject(input: {
  companyName?: string | null;
  contactName?: string | null;
  hooks?: string[];
  issues?: string[];
  kind?: "initial" | "followup" | "reply";
}): string {
  const org = cleanOrgForSubject(input.companyName);
  const firstName = normalizeRuleText(input.contactName ?? "").trim().split(/\s+/)[0] ?? "";
  const corpus = [...(input.issues ?? []), ...(input.hooks ?? [])].join(" ").toLowerCase();

  let topic = "homepage";
  if (/sermon|worship|service\s+time|Sunday/i.test(corpus)) topic = "service times";
  else if (/menu|nav|navigation|dropdown|tap target/i.test(corpus)) topic = "website navigation";
  else if (/book|appointment|schedule|calendar/i.test(corpus)) topic = "booking page";
  else if (/contact|form|inquiry|enquiry/i.test(corpus)) topic = "contact page";
  else if (/pantry|ministry|community/i.test(corpus)) topic = "ministry page";
  else if (/not secure|https|http|ssl/i.test(corpus)) topic = "website check";

  const candidates: string[] = [];
  if (input.kind === "followup") {
    if (org) candidates.push(`Following up on ${org}`);
    if (org) candidates.push(`Quick note, ${org}`);
    candidates.push("Following up quickly");
  } else {
    if (org) {
      candidates.push(`${org} ${topic}`);
      candidates.push(`Question about ${org}`);
      candidates.push(`Quick note on ${org}`);
      candidates.push(`${org} homepage`);
    }
    if (firstName && /^[A-Za-z]{2,18}$/.test(firstName)) {
      candidates.push(`Quick question, ${capitalizeFirstAlpha(firstName)}`);
    }
    candidates.push("Quick question about your site");
  }

  for (const candidate of candidates) {
    const check = validateAndNormalizeSubject(candidate, {
      companyName: input.companyName,
      contactName: input.contactName,
    });
    if (check.valid || check.onlyCaseFixed) {
      return check.normalizedSubject;
    }
  }
  return "Quick question about your site";
}
