import { Type, type Schema } from "@google/genai";
import { getActiveOwnerAiContext } from "./ai/context";
import { buildOrchestratedSystemPrompt, findUnresolvedPlaceholders, stripUnresolvedPlaceholders } from "./ai/orchestrator";
import { checkSendingTierDeliverability } from "./guardrails";
import { LLMGateway } from "./llm/gateway";
import { ensureFreshResearchForDraft, strongestVerifiedIssue } from "./research";
import { cleanEmailText, normalizeEmailGreeting } from "./outreach-utils";
import { auditCopy, hasSenderContext, offersPreview } from "./copy-quality";
import { describeGreetingProblem, evaluateGreetingName } from "./contact-name";
import {
  enforceSingleCanonicalSignOff,
  validateAndNormalizeSubject,
  validateOutreachCopy,
} from "./outreach-rules";
import {
  receiptReasons,
  runProtocol,
  type ProtocolLead,
  type ProtocolReceipt,
} from "./protocol/pipeline";
import { splitSenderName, type SenderIdentity } from "./signoff";
import type { CampaignConfig, Lead, Message, ResearchResult, Settings } from "./types";

export interface ComposedEmail {
  subject: string;
  body: string;
  angle: string;
  rationale: string;
  service: string;
  evidence: string[];
  template_id?: string;
  /** Result of the deterministic quality gate run before display. */
  check?: DraftCheck;
  deliverability_warnings?: string[];
  /** Set when the gate still fails after retries; callers must flag, not save as clean. */
  needs_attention?: boolean;
  /** The 5-stage receipt for this draft; only a passing one may be approved. */
  protocol?: ProtocolReceipt;
  /** The AI provider, model and response time that produced this draft. */
  provider?: string;
  model?: string;
  latency_ms?: number;
  /** Set only when a corrective regeneration call itself failed (provider side). */
  validation_provider_error?: string;
}

export interface DraftCheck {
  passed: boolean;
  issues: string[];
  kb_items_used: string[];
  regenerated: boolean;
  /** True when the hard gate still failed after corrective retries: never silent. */
  needs_attention?: boolean;
}

const BANNED_SLOP_RE =
  /\b(?:hope this (?:email|message) finds you well|thrilled to reach out|i came across your website|i was browsing your site|conversion optimization|improved mobile responsiveness|digital landscape|take your business to the next level|game[- ]changer|synergy|delve(?: into)?|unlock your potential|revolutionize your|elevate|leverage|seamless|bespoke|utilize)\b/gi;

/**
 * Models emit curly quotes and non-breaking/en/em hyphens, and both let banned
 * phrasing slip past an ASCII regex ("above‑the‑fold", "That’s why it stood
 * out"). Every banned-phrase check runs on this normalized copy.
 */
export function normalizeForQualityCheck(text: string): string {
  return (text ?? "")
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u00B4]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u00A0\u2007\u202F\u2009\u200A]/g, " ")
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
    .replace(/\r\n/g, "\n");
}

/**
 * HARD BLOCKLIST — the stock outreach crutches that make every email sound
 * machine-written. One hit fails the gate and forces a regeneration.
 */
const BANNED_CRUTCH_RE =
  /\b(?:stood out|stands out|above-the-fold|high-value visitors?|showcases? deep expertise|deep expertise|turning interest into enquiries|turning interest into inquiries|worth a brief chat|came across your website|i hope this finds you well|elevate your|game-?changer|delve into|unlock your)\b/gi;

/** A raw scraped page/article title is never an opener. */
const RAW_TITLE_OPENER_RE = /^\s*your (?:page|article|post|blog post|web ?page) on\b/im;

const FORCED_OPTOUT_FOOTER_RE =
  /(?:if you['’]?d rather not hear from me again|reply ["']?stop["']? to opt out|to opt out,? reply|unsubscribe from future emails|click here to unsubscribe)/i;

const EMPTY_GREETING_RE = /^(?:hi|hello|hey|dear)\s*[,:]?\s*$/im;

/** Negative fault-finding that must never be sentence 1 when warm hooks exist. */
const FAULT_FIRST_RE =
  /^\s*(?:your|the)\s+(?:site|website|page|homepage|nav|navigation|menu|logo|design|form|booking|checkout|link|footer)\b[^.!?]{0,90}\b(?:broken|missing|fails?|failing|doesn'?t work|isn'?t working|returns? a? ?404|slow|outdated|unstyled|tiny|broken|no |lacks?|confus\w*)/i;

/** Generic praise and awkward meta-openers the playbook bans. */
const GENERIC_PRAISE_RE =
  /\b(?:love (?:your|the) (?:brand|website|site|work)|amazing (?:website|site|brand|work)|great (?:website|site)|beautiful (?:website|site)|impressive (?:website|site|brand))\b/i;
const META_OPENER_RE =
  /\b(?:i came across your (?:website|site|page)|i was browsing your (?:site|website)|i saw your listing|i left a comment on your (?:post|profile)|i stumbled (?:up)?on your (?:site|website)|i found your (?:site|website|profile))\b/i;

/** FAIL 1 — generic/meta opener, in any phrasing (Priority #0 hard rule). */
const STRICT_META_OPENER_RE =
  /\b(?:came across|wanted to reach out|looking (?:through|at) your (?:site|website)|checked out your (?:site|website)|stumbled upon|saw your listing|hope this (?:email )?finds you|reaching out because)\b/i;

/** FAIL 2 — issue-first sentence 1 when a warm appreciation hook exists. */
const ISSUE_FIRST_OPENER_RE =
  /(?:\bnoticed\b[^.!?]{0,80}\b(?:missing|broken|coming soon|outdated|slow|clunky|doesn'?t|issue|problem|gap)\b|\byour (?:site|website|page|homepage|nav|navigation|menu) (?:is|has|looks|still shows)\b|^\s*the (?:site|website|page|homepage) (?:is|has) no\b)/i;

/** FAIL 3 — sender self-introduction / resume line, any industry. */
const SELF_INTRO_RE =
  /(?:\bi'?m a [\w\s/-]{2,30}(?:designer|developer|marketer|consultant|specialist|strategist|coach|founder|agency|freelancer)\b|\bmy name is .{0,40}\band i\b|\bi help [\w\s&/-]{2,35} (?:build|create|grow|scale|get|make|improve)\b|\bwe (?:are a|specialize in)\b)/i;

/**
 * FAIL 3, disguised resume sentences: no "I'm a…" is present, but the line
 * still introduces the sender's services instead of the prospect's outcome.
 */
const DISGUISED_SELF_INTRO_RE =
  /\bI (?:design|build|create|make|develop|run|manage) (?:websites|web sites|sites|landing pages|ads|campaigns|software|funnels|apps) (?:for|that|which)\b/im;
const SCRIPTED_AI_BOILERPLATE_RE =
  /(?:I really appreciated seeing how|It is clear (?:that )?your (?:church|business|company|team|organization|organisation) (?:serves|plays) a vital role)/i;

export interface EmailQualityInput {
  subject: string;
  body: string;
  kind: "initial" | "followup";
  leadBusiness?: string | null;
  leadContactName?: string | null;
  contact_name_verified?: boolean;
  contact_name_evidence?: { sourceUrl: string; quote: string; matchedRole: string; method: "live_site_quote" | "work_email" | "linkedin_match" } | null;
  wordsToAvoid?: string[];
  includeOptOutFooter?: boolean;
  identity?: "personal" | "company";
  /** Verified research used to judge whether the opening line is grounded. */
  research?: ResearchResult | null;
  /** The draft being rewritten, so a rewrite cannot reuse its opener or subject. */
  previousSubject?: string | null;
  previousBody?: string | null;
  /**
   * "full_rebuild" (default when a previous draft exists) rejects a paraphrase
   * of the old email. "surgical" is an explicit micro-edit and skips that check.
   */
  mode?: "full_rebuild" | "surgical";
  /** The prospect's own scraped copy, so a We→You recitation is detected. */
  leadSiteText?: string | null;
  /** Master Knowledge may explicitly allow booking a call on Touch 1. */
  allowCallAsk?: boolean;
}

const GROUNDING_STOPWORDS = new Set([
  "about", "above", "after", "again", "against", "their", "there", "these", "those", "which", "while",
  "would", "could", "should", "website", "business", "company", "contact", "service", "services",
  "mobile", "reachable", "checked", "served", "plain", "content", "visible", "landing",
  "page", "pages", "https", "http", "during", "live", "check", "their", "because", "other", "using",
  // Industry nouns every generic cold email already contains: matching one of
  // these proves nothing about whether the model read the research.
  "practice", "practices", "dentist", "dentists", "dental", "clinic", "clinics", "family",
  "patients", "customer", "customers", "services", "solution", "solutions",
]);

/** Distinctive, checkable tokens drawn from the verified research record. */
export function researchGroundingKeywords(research?: ResearchResult | null): string[] {
  if (!research) return [];
  const parts = [
    research.summary ?? "",
    ...(research.website_facts ?? []),
    ...(research.verified_site_issues ?? []),
    ...(research.personalized_hook_candidates ?? []),
    ...(research.findings ?? []).flatMap((f) => [f.observation, f.evidence]),
    ...(research.audit_evidence ?? []).flatMap((e) => [e.issue, e.proof]),
    ...(research.verified_facts ?? []).map((f) => f.fact),
  ];
  const tokens = new Set<string>();
  for (const part of parts) {
    for (const word of String(part ?? "").toLowerCase().matchAll(/[a-z][a-z0-9'-]{4,}/g)) {
      const token = word[0].replace(/['-]+$/g, "");
      if (token.length < 5 || GROUNDING_STOPWORDS.has(token)) continue;
      tokens.add(token);
    }
  }
  return Array.from(tokens).slice(0, 60);
}

/** The opening paragraph after the greeting — what the prospect reads first. */
export function openingParagraph(body: string): string {
  const lines = (body ?? "").replace(/\r\n/g, "\n").split("\n");
  const greetingIdx = lines.findIndex((line) => /^\s*(?:hi|hello|hey|dear)\b/i.test(line));
  const start = greetingIdx >= 0 ? greetingIdx + 1 : 0;
  const rest = lines.slice(start).join("\n").trim();
  const firstBlock = rest.split(/\n\s*\n/)[0] ?? rest;
  return firstBlock.slice(0, 400);
}

/** Share of meaningful words in the new opener that already appeared in the old one. */
export function openingLineOverlap(nextBody: string, previousBody: string): number {
  const words = (text: string) =>
    new Set(
      openingParagraph(text)
        .toLowerCase()
        .match(/[a-z][a-z0-9'-]{3,}/g) ?? [],
    );
  const next = words(nextBody);
  const previous = words(previousBody);
  if (next.size === 0 || previous.size === 0) return 0;
  let shared = 0;
  for (const word of next) if (previous.has(word)) shared += 1;
  return shared / next.size;
}

/**
 * Share of the new draft's phrasing that already existed in the previous draft,
 * measured on word 3-grams (2-grams for short bodies). A "rewrite" that keeps
 * more than a third of the old skeleton is a paraphrase, not a fresh email.
 */
export function bodyPhraseOverlap(nextBody: string, previousBody: string): number {
  const shingles = (text: string, size: number) => {
    const words = (text ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9\s']/g, " ")
      .split(/\s+/)
      .filter(Boolean);
    const set = new Set<string>();
    for (let i = 0; i + size <= words.length; i += 1) set.add(words.slice(i, i + size).join(" "));
    return set;
  };
  const previousWords = (previousBody ?? "").split(/\s+/).filter(Boolean).length;
  const size = previousWords >= 40 ? 3 : 2;
  const next = shingles(nextBody, size);
  const previous = shingles(previousBody, size);
  if (next.size === 0 || previous.size === 0) return 0;
  let shared = 0;
  for (const shingle of next) if (previous.has(shingle)) shared += 1;
  return shared / next.size;
}

/** Above this share of reused phrasing, the draft is an anchored paraphrase. */
export const MAX_REWRITE_OVERLAP = 0.35;

/**
 * True when the first paragraph references at least one verified research fact.
 * When research is absent or explicitly limited, everything is "grounded" — we
 * must never force a model to invent a detail it could not have seen.
 */
export function isGroundedOpening(body: string, research?: ResearchResult | null): boolean {
  if (!research || research.research_status === "limited_public_info") return true;
  const keywords = researchGroundingKeywords(research);
  if (keywords.length === 0) return true;
  const opening = openingParagraph(body).toLowerCase();
  if (!opening) return false;
  // Whole-word matching only: "practices" must not count as the keyword
  // "practice", or every generic email would look grounded.
  return keywords.some((keyword) => {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i").test(opening);
  });
}

/** Pull any "Sample Emails" section out of the Knowledge Base for style mirroring. */
export function extractSampleEmailsFromKnowledge(knowledge: string, max = 2): string[] {
  const text = (knowledge ?? "").replace(/\r\n/g, "\n");
  if (!text.trim()) return [];
  const blocks: string[] = [];
  const headingRe = /^[#>*\-\s]*(?:sample|example|reference)\s+e-?mails?\b[^\n]*$/gim;
  for (const match of text.matchAll(headingRe)) {
    const start = (match.index ?? 0) + match[0].length;
    const remainder = text.slice(start);
    const nextHeading = remainder.search(/^#{1,4}\s/m);
    const block = (nextHeading > 0 ? remainder.slice(0, nextHeading) : remainder).trim();
    if (block.length >= 40) blocks.push(block.slice(0, 900));
    if (blocks.length >= max) break;
  }
  return blocks;
}

export interface EmailQualityReport {
  passed: boolean;
  wordCount: number;
  issues: string[];
}

export function extractWordsToAvoid(knowledge: string, exclusionsText?: string): string[] {
  const combined = `${knowledge}\n${exclusionsText ?? ""}`;
  const out = new Set<string>();
  const matches = combined.matchAll(/(?:words?(?:\s*\/\s*claims)?\s*to\s*avoid|avoid using|never use|banned words?)\s*[:-]\s*([^\n]+)/gi);
  for (const m of matches) {
    const line = (m[1] ?? "").trim();
    for (const part of line.split(/[,;|]/)) {
      const clean = part.replace(/^["'`]+|["'`]+$/g, "").trim();
      if (clean.length >= 3 && clean.length <= 40) out.add(clean);
    }
  }
  return Array.from(out).slice(0, 20);
}

/**
 * You-vs-I pronoun balance in the body (greeting and sign-off excluded).
 * Priority #0 requires You/Your to lead: prospects care about their outcome.
 */
export function bodyPronounRatio(body: string): { i: number; you: number } {
  const kept = (body ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line, idx) => {
      if (idx === 0 && /^\s*(?:hi|hello|hey|dear)\b/i.test(line)) return false;
      if (/^\s*(?:best|thanks|thank you|regards|cheers|sincerely|warmly|talk soon|all the best)[,.]?\s*$/i.test(line)) {
        return false;
      }
      return true;
    })
    .join("\n");
  return {
    i: (kept.match(/\b(?:i|me|my|we|our|us)\b/gi) ?? []).length,
    you: (kept.match(/\b(?:you|your|yours|you're|youre)\b/gi) ?? []).length,
  };
}

/**
 * Deterministic email quality firewall run before saving any drafted email.
 * Enforces zero banned AI slop, zero forced opt-out footers when disabled,
 * zero user `Words to AVOID`, crisp 50-115 word range on Touch 1, and personal "I" voice.
 * Costs zero LLM calls by design.
 */
export function validateEmailQuality(input: EmailQualityInput): EmailQualityReport {
  const issues: string[] = [];
  const subj = input.subject.trim();
  const body = input.body.trim();
  const words = body.split(/\s+/).filter(Boolean).length;

  // Banned-phrase checks run on normalized text so curly apostrophes and
  // non-breaking hyphens cannot bypass them.
  const normalizedText = normalizeForQualityCheck(`${subj}\n${body}`);
  const crutchMatches = normalizedText.match(BANNED_CRUTCH_RE);
  if (crutchMatches && crutchMatches.length > 0) {
    const found = Array.from(new Set(crutchMatches.map((match) => match.toLowerCase()))).slice(0, 8);
    issues.push(
      `Remove banned stock phrasing: "${found.join('", "')}" — write it in your own plain words.`,
    );
  }
  const normalizedOpener = normalizeForQualityCheck(openingParagraph(body));
  if (RAW_TITLE_OPENER_RE.test(normalizedOpener)) {
    issues.push(
      'Never open by describing a scraped page title ("Your page on …", "Your article on …") — say what their work is and who it helps, in your own words.',
    );
  }

  if (!subj) {
    issues.push("Missing email subject.");
  } else {
    const subjCheck = validateAndNormalizeSubject(subj, {
      companyName: input.leadBusiness,
      contactName: input.leadContactName,
      kind: input.kind,
    });
    if (subjCheck.soundsGenerated) {
      issues.push(`subject_sounds_generated: ${subjCheck.reasons[0] ?? "Write a short, human subject line."}`);
    }
  }

  if (input.kind === "initial") {
    if (words < 50 || words > 115) {
      issues.push(`Touch 1 length (${words} words) must be 50-115 words for crisp mobile reading.`);
    }
  } else if (words < 20 || words > 85) {
    issues.push(`Follow-up length (${words} words) should be 20-85 words.`);
  }

  if (EMPTY_GREETING_RE.test(body) || /^(?:hi|hello|hey)\s+(?:n\/?a|unknown|no contact name)\s*,/im.test(body)) {
    issues.push("Greeting is empty or addresses an unverified name (never output \"Hi ,\").");
  }

  const slopMatches = body.match(BANNED_SLOP_RE);
  if (slopMatches && slopMatches.length > 0) {
    issues.push(`Remove generic AI slop/cliché phrasing: "${Array.from(new Set(slopMatches.map((m) => m.toLowerCase()))).slice(0, 3).join('", "')}".`);
  }

  for (const bad of input.wordsToAvoid ?? []) {
    const escaped = bad.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escaped}\\b`, "i").test(`${subj}\n${body}`)) {
      issues.push(`Contains phrase from user's Words to AVOID: "${bad}".`);
    }
  }

  if (input.includeOptOutFooter !== true && FORCED_OPTOUT_FOOTER_RE.test(body)) {
    issues.push("Remove forced opt-out/unsubscribe footer sentence (disabled in user settings).");
  }

  const unresolved = [...findUnresolvedPlaceholders(subj), ...findUnresolvedPlaceholders(body)];
  if (unresolved.length > 0) {
    issues.push(`Remove unresolved template placeholder(s): ${unresolved.join(", ")}.`);
  }

  if (input.identity === "personal" && /\b(?:we help|we specialize|our team|our agency|we build)\b/i.test(body)) {
    issues.push('Sender identity is solo/personal: write with "I" instead of "We/Our team".');
  }

  // A generic opener ("I wanted to reach out about your business") wastes the
  // only line a prospect reads. When verified research exists the first
  // paragraph must cite one of its facts; the caller then regenerates once.
  if (input.kind === "initial" && !isGroundedOpening(body, input.research)) {
    issues.push(
      "Opening line is generic: reference one specific verified research fact (a measured site issue, their own wording, or a concrete observation) in the first paragraph.",
    );
  }

  // God-Level warm first line: appreciation comes before any fault-finding.
  const opener = openingParagraph(body);
  if (input.kind === "initial" && opener) {
    const hasHooks = (input.research?.appreciation_hooks ?? []).length > 0;
    if (hasHooks && FAULT_FIRST_RE.test(opener)) {
      issues.push(
        "Open with warm, specific appreciation of their work first — a website flaw or bug report cannot be sentence 1.",
      );
    }
    if (META_OPENER_RE.test(opener)) {
      issues.push('Remove the awkward meta-opener ("I came across your website" / "I saw your listing"); start with real appreciation of their work.');
    }
    if (STRICT_META_OPENER_RE.test(opener)) {
      issues.push(
        'PRIORITY #0 FAIL 1: sentence 1 is a generic/meta opener ("I came across…", "wanted to reach out", "checked out your site"). Open with verified appreciation of their work instead.',
      );
    }
    if (hasHooks && ISSUE_FIRST_OPENER_RE.test(opener)) {
      issues.push(
        "PRIORITY #0 FAIL 2: sentence 1 opens on a problem/critique. Beat 1 must be verified appreciation before any gap is mentioned.",
      );
    }
    if (GENERIC_PRAISE_RE.test(opener)) {
      issues.push('Replace generic praise ("Love your brand" / "Amazing website") with a specific, verified appreciation.');
    }
  }

  // A free-preview offer needs one plain line of who is writing, so that single
  // sentence is allowed; every other self-introduction still fails.
  const previewOffer = offersPreview(body);
  const briefSenderLine =
    previewOffer &&
    hasSenderContext(body) &&
    /(?:\bi'?m\s+a[n]?\s+[\w\s&/-]{2,40}(?:designer|developer|frontend|front-end)|\bi\s+(?:build|design|develop|make|create)\s+(?:[\w-]+\s+){0,2}(?:websites?|sites?|homepages?|mockups?))/i.test(
      body,
    ) &&
    !/\b(?:i help|we help|we specialize|who helps|that helps|get found|grow your|portfolio)\b/i.test(body);
  if (SELF_INTRO_RE.test(body) && !briefSenderLine) {
    issues.push(
      "PRIORITY #0 FAIL 3: remove the sender self-introduction/resume line (\"I'm a…\", \"I help … build/grow\", \"we specialize in…\"); lead with their result instead.",
    );
  }

  if (DISGUISED_SELF_INTRO_RE.test(body) && !briefSenderLine) {
    issues.push(
      "PRIORITY #0 FAIL 3: remove the disguised resume line (\"I design/build/create … for …\"); the email is about their outcome, not your services.",
    );
  }

  // Greeting hygiene: a scraped 3+ word name, nav text or the org's own name is
  // never a person, so the draft cannot ship with it.
  const greetingName = /^\s*(?:hi|hello|hey|dear|good morning|good afternoon)\s+([^,\n!]{1,40})[,!]/i.exec(body)?.[1] ?? "";
  const greetingVerdict = evaluateGreetingName({
    greetingName,
    contactName: input.leadContactName ?? null,
    companyName: input.leadBusiness ?? null,
    verified: input.contact_name_verified,
  });
  if (!greetingVerdict.ok) {
    issues.push(
      `${describeGreetingProblem(greetingVerdict, greetingName)} Use "${greetingVerdict.suggested}" instead.`,
    );
  }

  // Copy that repeats their site, uses technical jargon, jumps without a bridge,
  // or offers a preview before saying who is writing.
  // An approved appreciation hook (and any website fact that repeats it) is the
  // personalization the writer is supposed to use, not parroted site copy.
  const approvedHooks = new Set(
    (input.research?.appreciation_hooks ?? []).map((hook) => String(hook ?? "").trim().toLowerCase()),
  );
  const siteText = [
    input.research?.summary ?? "",
    ...(input.research?.website_facts ?? []).filter((fact) => !approvedHooks.has(String(fact ?? "").trim().toLowerCase())),
    ...(input.research?.verified_site_issues ?? []).flatMap((issue) => [issue.issue ?? "", issue.proof ?? ""]),
  ]
    .filter(Boolean)
    .join(" \n ");
  const copyAudit = auditCopy(body, siteText);
  if (copyAudit.parroted.parroted) {
    issues.push(
      `Sentence 1 repeats ${Math.round(copyAudit.parroted.overlap * 100)}% of the wording from their own website. React to what you saw in your own warm voice — never swap our/we for your/you and call it a hook.`,
    );
  }
  if (copyAudit.jargon.length > 0) {
    issues.push(
      `Replace technical jargon (${copyAudit.jargon.map((hit) => hit.label).join(", ")}) with plain everyday English, e.g. ${copyAudit.jargon[0].plain}.`,
    );
  }
  if (copyAudit.bridgeMissing) {
    issues.push(
      'Paragraph 2 drops in with no bridge from paragraph 1. Connect it ("Because of that…", "The only catch when I checked…") before raising the problem.',
    );
  }


  if (SCRIPTED_AI_BOILERPLATE_RE.test(body)) {
    issues.push(
      "PRIORITY #0 FAIL 3: remove scripted AI boilerplate (\"I really appreciated seeing how…\", \"It is clear your church serves a vital role\"); say one specific, human thing instead.",
    );
  }

  if (input.kind === "initial") {
    const ratio = bodyPronounRatio(body);
    if (ratio.i > 0 && ratio.i >= ratio.you) {
      issues.push(
        `PRIORITY #0 FAIL 4: the draft is self-centered (I/my/we: ${ratio.i} vs you/your: ${ratio.you}). Use You/Your at least 2:1.`,
      );
    }
    if (words > 130) {
      issues.push(`PRIORITY #0 FAIL 4: Touch 1 is ${words} words — hard maximum is 130 (target 65-115).`);
    }
    // FAIL 5: verified issues exist but the draft never touches one.
    if ((input.research?.verified_site_issues ?? []).length > 0 && !isGroundedOpening(body, input.research)) {
      issues.push(
        "PRIORITY #0 FAIL 5: the draft never references a concrete verified finding from research.",
      );
    }
  }

  // Every rewrite must beat the previous draft instead of reskinning it.
  if (input.kind === "initial" && input.previousBody) {
    const overlap = openingLineOverlap(body, input.previousBody);
    if (overlap > 0.5) {
      issues.push(
        `Rewrite repeats ${Math.round(overlap * 100)}% of the previous opening line — select a fresher verified appreciation hook.`,
      );
    }
  }
  if (input.previousSubject && subj && input.previousSubject.trim().toLowerCase() === subj.toLowerCase()) {
    issues.push("Rewrite reused the previous subject line — write a fresh subject.");
  }
  // Fresh rebuilds must not paraphrase: >35% shared phrasing is a copycat.
  if (input.previousBody && input.mode !== "surgical") {
    const overlap = bodyPhraseOverlap(body, input.previousBody);
    if (overlap > MAX_REWRITE_OVERLAP) {
      issues.push(
        `anchored_refinement: ${Math.round(overlap * 100)}% of this draft repeats the previous email — rebuild it from the verified research instead of paraphrasing.`,
      );
    }
  }

  const contactFirst = (input.leadContactName ?? "").trim().split(/\s+/)[0] ?? "";
  // Only prompt for verified name; unverified names must fall back to safe greeting
  const nameIsVerified = input.contact_name_verified ?? false;
  if (contactFirst.length >= 2 && /^[A-Za-z]+$/.test(contactFirst)) {
    const firstGreet = body.slice(0, 90).toLowerCase();
    if (!firstGreet.includes(contactFirst.toLowerCase()) && /^(?:hi|hello|hey)\s+(?:there|team)/i.test(body.trim())) {
      if (nameIsVerified) {
        issues.push(`Use verified first name "${contactFirst}" in greeting instead of "Hi team/there".`);
      }
      // Name not 100% verified — using a safe greeting ("Hi there,") is valid and expected.
    }
  }

  if (!body.includes("?") && !/\b(?:free look|worth|open to|make sense|send over|take a look)\b/i.test(body)) {
    issues.push("End with one clear, low-friction question.");
  }

  // The shared rulebook: Compose, Rewrite and the Gatekeeper must agree. A
  // recitation of their About page, a robotic jump, a polluted greeting or a
  // stacked sign-off fails here exactly as it fails Layer 1.
  for (const violation of validateOutreachCopy({
    body,
    kind: input.kind,
    leadCompany: input.leadBusiness,
    leadSiteText: input.leadSiteText,
    allowCallAsk: input.allowCallAsk,
  })) {
    issues.push(violation.reason);
  }

  return {
    passed: issues.length === 0,
    wordCount: words,
    issues,
  };
}

/**
 * One draft, one deterministic gate, at most one corrective call.
 * The previous flow added a `compose_review` LLM call (plus a rewrite call) to
 * every single email, burning 3x-4x of the free quota and 20-40s per draft.
 */
async function finalizeDraft(
  draft: ComposedEmail,
  qualityInput: Omit<EmailQualityInput, "subject" | "body" | "kind">,
  kind: "initial" | "followup",
  regenerate: (issues: string[]) => Promise<ComposedEmail>,
): Promise<ComposedEmail> {
  let current = draft;
  let retried = false;
  let attempts = 0;
  let bestDraft: ComposedEmail | null = null;
  let bestIssues: string[] = [];
  let bestIssueCount = Number.POSITIVE_INFINITY;
  let lastIssues: string[] = [];
  let providerError: string | null = null;

  // Attempt 1 + up to 2 fast corrective retries. A passing first draft still
  // costs exactly one LLM call; only a violation triggers another.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    attempts += 1;
    const det = validateEmailQuality({
      ...qualityInput,
      subject: current.subject,
      body: current.body,
      kind,
    });
    if (det.passed) {
      return {
        ...current,
        check: { passed: true, issues: [], kb_items_used: [], regenerated: retried, needs_attention: false },
      };
    }
    const issues = Array.from(new Set(det.issues));
    lastIssues = issues;
    // Keep the strongest attempt so a worse regeneration never overwrites a
    // nearly-good draft. Fewer issues always wins; ties keep the earlier draft.
    if (issues.length < bestIssueCount) {
      bestIssueCount = issues.length;
      bestDraft = current;
      bestIssues = issues;
    }
    if (attempt === 2) break;
    try {
      current = await regenerate(issues);
      retried = true;
    } catch (err) {
      // A provider failure during correction is not a quality verdict: keep
      // the best generated content and report the provider error separately.
      providerError = err instanceof Error ? err.message : String(err);
      break;
    }
  }

  const chosen = bestDraft ?? current;
  const issues = bestDraft ? bestIssues : lastIssues;
  void attempts;
  // Hard save lock: never present a still-failing draft as clean.
  return {
    ...chosen,
    check: { passed: false, issues, kb_items_used: [], regenerated: retried, needs_attention: true },
    needs_attention: true,
    ...(providerError ? { validation_provider_error: providerError } : {}),
  };
}

/** Structured execution log for the compose/draft feature. */
export function logComposeExecution(entry: {
  feature: string;
  ownerId?: string;
  leadId?: string;
  provider?: string;
  model?: string;
  latencyMs?: number;
  fallbackHops?: number;
  passed?: boolean;
  issues?: string[];
  needsAttention?: boolean;
  error?: string;
}): void {
  const line = {
    feature: entry.feature,
    ownerId: entry.ownerId ?? null,
    leadId: entry.leadId ?? null,
    provider: entry.provider ?? null,
    model: entry.model ?? null,
    latencyMs: entry.latencyMs ?? null,
    fallbackHops: entry.fallbackHops ?? null,
    passed: entry.passed ?? null,
    needsAttention: entry.needsAttention ?? null,
    issues: entry.issues?.length ? entry.issues.slice(0, 6) : undefined,
    error: entry.error,
  };
  if (entry.error || entry.passed === false || entry.needsAttention) {
    console.warn(`[compose] ${JSON.stringify(line)}`);
  } else {
    console.info(`[compose] ${JSON.stringify(line)}`);
  }
}

/**
 * Every composed draft leaves through the 5-stage protocol. A failure is
 * reported as needs_attention with the exact reasons — never silently clean.
 */
function applyProtocolReceipt(
  draft: ComposedEmail,
  lead: Lead,
  settings: Settings,
  kind: "initial" | "followup",
): ComposedEmail {
  const receipt = runProtocol({
    message: {
      id: `draft_${lead.id || "lead"}`,
      subject: draft.subject,
      body: draft.body,
      kind,
      status: "pending_approval",
    },
    lead: lead as unknown as ProtocolLead,
    senderName: settings.sender_name,
    senderCompany: settings.sender_company,
    senderRole: settings.sender_role,
    intent: "draft",
  });
  const reasons = receiptReasons(receipt);
  return {
    ...draft,
    subject: receipt.subject || draft.subject,
    body: receipt.body || draft.body,
    protocol: receipt,
    check: draft.check
      ? {
          ...draft.check,
          passed: draft.check.passed && receipt.passed,
          issues: Array.from(new Set([...(draft.check.issues ?? []), ...reasons])),
          needs_attention: receipt.passed ? draft.check.needs_attention : true,
        }
      : draft.check,
    needs_attention: receipt.passed ? draft.needs_attention : true,
  };
}

const SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    template_id: {
      type: Type.STRING,
      enum: ["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9", "T10", "T11", "T12"],
      description: "The Module 3 template scenario selected by deterministic routing",
    },
    subject: {
      type: Type.STRING,
      description:
        "3-7 words (max 9 words, max 60 chars), natural Sentence Case (first word and proper nouns capitalized ONLY). Sound like a real neighbor/colleague; never use AI templates or raw domains.",
    },
    body: {
      type: Type.STRING,
      description: "Plain text email body (45-95 words for Touch 1, 20-65 words for follow-ups), short paragraphs, zero {{...}} placeholders",
    },
    angle: { type: Type.STRING, description: "The outreach angle in one short phrase" },
    rationale: { type: Type.STRING, description: "Why this template & angle fit verified research (2-3 sentences)" },
    service: { type: Type.STRING },
    evidence: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Verified research facts relied upon" },
  },
  required: ["template_id", "subject", "body", "angle", "rationale", "service", "evidence"],
};

const COMPOSE_INITIAL_TASK = `Execute Workflow B (draft_outreach — Touch 1 Initial Cold Email):
- Deterministic Template Routing (Module 3 Step B): evaluate the prospect's verified hook, awareness level, and inbox type to select the SINGLE best template (T1-T12). If researched recommended_template_id is supplied, prioritize it unless inbox type forces T10.
- Apply Anti-Fingerprint Adaptation: use natural Voice-of-Customer phrasing, 45-95 words total, Grade 3-5 reading level, max 1-2 sentences per paragraph, >=2:1 You-to-I ratio.
- Strictly follow USER_SENDING_TIER deliverability rules:
  * If free_gmail_starter: 0 links ideal (max 1 clean signature link only if verified in USER_PROOF/USER_LEAD_MAGNET), never calendar links, plain text only.
- NEVER emit unresolved {{...}} placeholders, an empty greeting ("Hi ,"), or banned AI slop. Pass ALL 8 Module 2 Quality Gate points in this single draft.
- FIRST PASS MUST BE SEND-READY. PRIORITY #0 sits at the top and bottom of this prompt: it wins over every older template. Follow this exact 4-beat flow:
  1) BEAT 1: Greeting with the verified first name/title (or "Hi there," only when no name exists) followed immediately by 1–2 sentences of genuine, specific appreciation of their work drawn from appreciation_hooks. It is ALWAYS the first thing after the greeting. It must pass the COFFEE-SHOP TEST: a sentence you could say out loud, face to face, to that founder/partner/pastor without sounding scripted, flattering or creepy. Never scripted boilerplate like "I really appreciated seeing how..." or "It is clear your church serves a vital role."
  2) BEAT 2: Bridge into ONE verified issue in a fresh sentence written for THIS prospect and THIS industry — never a fixed transition formula. Read their real work and write the bridge that fits them (contrast their strong real-world work with what a first-time phone visitor actually hits; name the friction point straight; or say it peer to peer). Frame it only as the real-world result they lose today, never technical jargon. The flaw NEVER appears before the appreciation.
  3) BEAT 3: No resume or services pitch (never "I help...", "we specialize in...", and no disguised resume like "I design websites for churches..."). If you offer a free preview, ONE short plain clause saying what you do ("I build church websites") is required so the offer is never anonymous; otherwise Beat 3 is 100% about the practical outcome in their world, with You/Your at least 2:1 over I/My.
  4) BEAT 4: One short low-friction hand-raiser question grounded in the user's Master Knowledge (e.g. a quick free look). No forced calls.
- Never open with a bug report, "I wanted to reach out", "I came across your website", "I saw your listing", or generic praise like "Love your brand".
- Never quote their visitor-facing copy verbatim ("You are welcome here", "Join us this Sunday", "Come as you are", "Plan your visit"): react in your own plain words. A free look / homepage mockup is the approved Touch 1 CTA, never a "premature CTA".
- NEVER open with, or quote, a scraped page title: no "Your page on ...", "Your article on ...", "Your website shows ...", no raw <title> text containing "|", "-" or "—", and no legal/policy page (privacy, cookies, GDPR, terms, compliance). Say what the organisation actually does for real people, in your own plain words.
- ZERO marketing/UX jargon. Banned: "above-the-fold", "high-value visitors", "showcases deep expertise", "turning interest into enquiries", "conversion", "CTA", "hero section", "user journey". Say "the top of your homepage", "people ready to book", "the button that starts an enquiry".
- ZERO technical jargon. Never write "unencrypted HTTP", "SSL certificate", "HTTPS protocol", "your online presence", or "When visitors land...". Say what a real person sees: a browser "Not Secure" warning, a first-time family on their phone.
- NEVER copy their website's own sentences. The first sentence is YOUR warm first-person reaction to what you saw, never a lightly reworded line of their homepage copy with our/we swapped for your/you.
- Paragraph 2 must bridge back to paragraph 1 ("Because of that…", "The only catch when I checked…"); never drop a cold, disconnected sentence in.
- Banned stock bridges: "That's why it stood out ...", "Which is why it stood out ...", "One thing that stood out ...", "What stood out ...". Every email uses its own bridge wording.
- The Touch 1 CTA is a written reply only ("Mind if I send a quick mockup over?", "Open to seeing a fast homepage concept?"). Never ask for "a brief chat", "a quick call", a meeting or "15 minutes" in Touch 1.
- Pick the strongest, most visually obvious, currently-true finding from the research JSON (navigation/dropdown gaps, cramped layout, expired events still on the homepage, missing visit/enquiry path). Never recycle a stale single note such as "coming soon" text, a stray menu label, or an event that has already passed.
- Mirror the cadence, paragraph length, sentence rhythm and proof style of the SAMPLE EMAILS supplied below without copying their wording.
- SUBJECT LINE RULE: Write a short, natural, human subject line (3-7 words) that sounds like a real person emailing a neighbor or colleague — NEVER a marketer or AI. Use Sentence Case ONLY (capitalize the first word and proper nouns such as church/company/person name). Good examples: "Ascension sermon archive", "Quick question about Grace Fellowship", "Homepage idea for St. Luke", "Prayer request page on Andrews". FORBIDDEN: lowercase starters ("quick note on..."), raw domain slugs ("ascension-pca.org"), or AI templates ("A fresh homepage concept for...", "A smoother way for your congregation...").
- Never write the sender's name at the end: the account signature adds it once. At most one short closing line such as "Best,".`;

const COMPOSE_FOLLOWUP_TASK = `Execute Workflow B (draft_outreach — Same-Thread Follow-Up):
- Follow Module 3's 5-Touch Execution Matrix and Follow-Up Laws strictly.
- Keep it shorter than Touch 1 (20-65 words) and stay on the same thread without copy-pasting the same pitch.
- Use Touch 2 frictionless bump, Touch 3 fresh proof/insight nudge, Touch 4 short binary check, or Touch 5 clean zero-pressure breakup as step dictates.
- Zero guilt-tripping, zero "just following up", zero unresolved {{...}} tags, zero empty greetings, and respect USER_SENDING_TIER.`;

function senderIdentity(settings: Settings): SenderIdentity {
  const { full, first } = splitSenderName(settings.sender_name);
  return { fullName: full, firstName: first, company: settings.sender_company, role: settings.sender_role };
}

function sampleEmailsBlock(knowledge: string): string {
  const samples = extractSampleEmailsFromKnowledge(knowledge);
  if (samples.length === 0) return "";
  return `\n\nSAMPLE EMAILS FROM THE USER'S KNOWLEDGE BASE (mirror the cadence, tone and proof style — never copy wording):\n${samples
    .map((sample, index) => `--- SAMPLE ${index + 1} ---\n${sample}`)
    .join("\n")}`;
}

function identity(settings: Settings, campaign: CampaignConfig): string {
  const name = settings.sender_name || "the sender";
  const firstName = name.split(" ")[0];
  if (campaign.identity === "personal" || !settings.sender_company) {
    return `The sender is ${name}${settings.sender_role ? `, ${settings.sender_role}` : ""}, writing as an independent professional. Sign off as "${firstName}". Do not present them as a company.`;
  }
  return `The sender is ${name}${settings.sender_role ? `, ${settings.sender_role}` : ""} at ${settings.sender_company}. Sign off with "${firstName}" and the company name cleanly.`;
}

function researchBlock(research: ResearchResult): string {
  return `VERIFIED RESEARCH JSON
Research status: ${research.research_status === "limited_public_info" ? "LIMITED PUBLIC INFO - no live site observations; never invent website flaws or claim you looked at their site." : research.research_status === "verified" ? "verified live website observations" : "(not checked live)"}
Summary: ${research.summary}
Website status: ${research.website_status}
Never quote a page title, URL slug or legal/policy page name (privacy, cookies, GDPR, terms) in the email; describe what they do in their world instead.
Awareness level: ${research.awareness_level || "(infer from facts)"}
Recommended template ID: ${research.recommended_template_id || "(route via Module 3 Step B)"}
Hook candidates: ${(research.personalized_hook_candidates ?? []).join(" | ") || "(none)"}
Appreciation hooks (USE THESE for Beat 1 — quote one, never invent): ${(research.appreciation_hooks ?? []).join(" | ") || "(none — write an honest observation-free opening)"}
Verified decision maker (use for the greeting; never invent one): ${research.decision_maker ? `${research.decision_maker.name}${research.decision_maker.role ? ` (${research.decision_maker.role})` : ""}` : "(none found — use Hi there,)"}
Opportunity findings (mention only AFTER the appreciation, one max): ${(research.opportunity_findings ?? []).map((issue) => `${issue.issue} (proof: ${issue.proof})`).join(" | ") || "(none)"}
  Verified facts: ${research.verified_facts.map((f) => `${f.fact} [${f.source}]`).join(" | ") || "(none)"}
  Website observations: ${research.website_facts.join(" | ") || "(none)"}
  Verified forensic audit proof (PRIORITY — use these concrete measured facts for first line instead of generic guesses): ${
    research.audit_evidence?.length
      ? research.audit_evidence.map((e) => `[${e.evidence_type}] ${e.issue} (Proof: ${e.proof})`).join(" | ")
      : research.verified_site_issues?.map((issue) => `${issue.issue} (proof: ${issue.proof})`).join(" | ") || "(none)"
  }
  Findings: ${research.findings.map((f) => `[${f.severity}] ${f.area}: ${f.observation} (evidence: ${f.evidence})`).join(" | ") || "(none)"}
Missing data (DO NOT GUESS): ${(research.missing_data ?? []).join(" | ") || "(none)"}
Best opportunity: ${research.opportunities.map((o) => `${o.opportunity} (${o.service})`).join(" | ") || "(none)"}
Recommended angle: ${research.recommended_angle}
Strongest non-stale angle to lead with: ${
    (() => {
      const strongest = strongestVerifiedIssue(research.verified_site_issues);
      return strongest ? `${strongest.issue} (proof: ${strongest.proof})` : "(none — stay observation-free)";
    })()
  }
Do NOT recycle an older single note (e.g. "coming soon", a stray menu label, or a seasonal item already gone). Prefer the strongest, most visually obvious, currently-true finding above.
Research confidence: ${research.confidence}/100${research.insufficient_data ? " - INSUFFICIENT DATA, stay honest and ultra-brief (no invented claims)" : ""}`;
}

function sanitizeComposedDraft(
  raw: ComposedEmail,
  isColdTouch1: boolean,
  sendingTier: "free_gmail_starter" | "authenticated_custom_domain",
  greeting?: { contactName?: string | null; role?: string | null; contact_name_verified?: boolean },
  sender?: SenderIdentity,
  leadContext?: { companyName?: string | null; contactName?: string | null; website?: string | null; email?: string | null },
): ComposedEmail {
  const greeted = normalizeEmailGreeting(
    cleanEmailText(stripUnresolvedPlaceholders(raw.body)),
    greeting?.contactName,
    greeting?.role,
    greeting?.contact_name_verified,
    leadContext?.companyName,
    { website: leadContext?.website, email: leadContext?.email },
  );
  // The AI's own "Best,\nGodswill" plus the signature's "Godswill Okoi" is the
  // duplicate prospects see. Keep exactly the configured display name once.
  const cleanBody = sender
    ? enforceSingleCanonicalSignOff(greeted, sender.fullName, {
        company: sender.company,
        role: sender.role,
      })
    : greeted;
  const rawCleanSubject = cleanEmailText(stripUnresolvedPlaceholders(raw.subject)).split("\n")[0];
  const subjCheck = validateAndNormalizeSubject(rawCleanSubject, {
    companyName: leadContext?.companyName,
    contactName: leadContext?.contactName ?? greeting?.contactName,
  });
  const cleanSubject = subjCheck.normalizedSubject || rawCleanSubject;
  const deliv = checkSendingTierDeliverability({
    tier: sendingTier,
    subject: cleanSubject,
    body: cleanBody,
    isColdTouch1,
  });

  return {
    ...raw,
    subject: cleanSubject,
    body: cleanBody,
    deliverability_warnings: deliv.warnings.length > 0 ? deliv.warnings : undefined,
  };
}

export async function composeInitialServer(
  lead: Lead,
  research: ResearchResult,
  campaign: CampaignConfig,
  settings: Settings,
  knowledge: string,
  model?: string,
  options?: { ownerId?: string },
): Promise<ComposedEmail> {
  const ownerId = options?.ownerId ?? lead.ownerId ?? getActiveOwnerAiContext()?.ownerId ?? "anonymous";
  // Callers pass the verified record explicitly; use it so a thin/missing
  // `lead.research` cannot trigger a redundant network check.
  if (!lead.research && research) lead = { ...lead, research };
  // Mandatory micro-research before the first draft: thin research gets a real
  // live DOM check so the hook is evidence-backed (or explicitly absent).
  lead = await ensureFreshResearchForDraft(ownerId, lead);
  // Draft from the enriched record, not the stale argument.
  research = lead.research ?? research;
  // Priority #0 refuse-trash rule: no verified personalization means no draft.
  if (research.needs_manual_research) {
    throw new Error(
      `NEEDS_MANUAL_RESEARCH: ${research.manual_research_reason ?? "no verifiable personalization facts were found"}`,
    );
  }
  // First-hop budget: Groq gpt-oss accepts ~6.5k input tokens, so the compose
  // payload must not carry every Global Brain module plus the whole KB.
  const orchestrated = await buildOrchestratedSystemPrompt({
    workflow: "draft_outreach",
    ownerId: options?.ownerId ?? lead.ownerId ?? null,
    settings,
    campaign,
    knowledgeDigest: knowledge,
    taskInstructions: COMPOSE_INITIAL_TASK,
    maxStaticPrefixChars: 1_200,
    maxKnowledgeChars: 900,
  });

  const sendingTier = orchestrated.variables.USER_SENDING_TIER;
  const sender = senderIdentity(settings);
  const user = `SENDER IDENTITY OVERRIDE
${identity(settings, campaign)}

PROSPECT
Business: ${lead.business ?? "(unknown)"}
Contact: ${lead.contact_name ?? "(unknown)"}
Role: ${lead.role ?? "(unknown)"}
Email: ${lead.email ?? "(unknown)"}
Location: ${lead.location ?? "(unknown)"}
Industry: ${lead.industry ?? "(unknown)"}

${researchBlock(research).slice(0, 4_000)}${sampleEmailsBlock(knowledge).slice(0, 800)}

CAMPAIGN
Objective: ${campaign.objective}
Services in focus: ${campaign.services.join(", ")}
Tone: ${campaign.tone}
Extra instructions from the owner: ${campaign.extra_instructions || "(none)"}

Select the optimal Module 3 template (T1-T12) and write the Touch 1 email passing all 8 Module 2 gates with ZERO raw {{...}} tags. If no verified contact name is listed above, open with "Hi there," — never "Hi ," and never an invented first name.`;

  void model;
  const { data: draft, receipt } = await LLMGateway.completeJSON<ComposedEmail>({
    ownerId,
    taskType: "balanced",
    feature: "compose_initial",
    systemPrompt: orchestrated.system,
    messages: [{ role: "user", content: user }],
    schema: SCHEMA,
    maxTokens: 1600,
  }, {
    validate: (data) => {
      if (!String(data?.body ?? "").trim() || !String(data?.subject ?? "").trim()) {
        throw new Error("Compose returned an empty subject or body.");
      }
    },
  });
  const greeting = {
    contactName: lead.contact_name ?? research.decision_maker?.name ?? null,
    role: lead.role ?? research.decision_maker?.role ?? null,
    contact_name_verified: lead.contact_name_verified,
  };
  const withMeta = (d: ComposedEmail, r: typeof receipt): ComposedEmail => ({
    ...d,
    provider: r.actualProvider,
    model: r.actualModel,
    latency_ms: r.latencyMs,
  });
  const cleaned = withMeta(
    sanitizeComposedDraft(draft, true, sendingTier, greeting, sender, {
      companyName: lead.business,
      contactName: lead.contact_name,
      website: lead.website,
      email: lead.email,
    }),
    receipt,
  );

  const finalized = await finalizeDraft(
    cleaned,
    {
      leadBusiness: lead.business,
      leadContactName: lead.contact_name,
      wordsToAvoid: extractWordsToAvoid(`${knowledge}\n${orchestrated.variables.USER_EXCLUSIONS}`),
      includeOptOutFooter: settings.include_opt_out_footer === true,
      identity: campaign.identity,
      research,
    },
    "initial",
    async (issues) => {
      const { data: revised, receipt: retryReceipt } = await LLMGateway.completeJSON<ComposedEmail>({
        ownerId,
        taskType: "fast",
        feature: "compose_initial_rewrite",
        systemPrompt: orchestrated.system,
        messages: [
          {
            role: "user",
            content: `${user}\n\nYOUR PREVIOUS DRAFT FAILED THE QUALITY GATE:\n${issues
              .map((issue) => `- ${issue}`)
              .join("\n")}\n\nRewrite the email cleanly (50-115 words, zero AI slop, ${
              settings.include_opt_out_footer === true
                ? "with brief opt-out line"
                : "zero generic opt-out/unsubscribe footers"
            }, zero {{...}} tags, and a real greeting).`,
          },
        ],
        schema: SCHEMA,
        maxTokens: 1600,
      }, {
        validate: (data) => {
          if (!String(data?.body ?? "").trim() || !String(data?.subject ?? "").trim()) {
            throw new Error("Compose rewrite returned an empty subject or body.");
          }
        },
      });
      return withMeta(
        sanitizeComposedDraft(revised, true, sendingTier, greeting, sender, {
          companyName: lead.business,
          contactName: lead.contact_name,
          website: lead.website,
          email: lead.email,
        }),
        retryReceipt,
      );
    },
  );
  logComposeExecution({
    feature: "compose_initial",
    ownerId,
    leadId: lead.id,
    provider: finalized.provider,
    model: finalized.model,
    latencyMs: finalized.latency_ms,
    fallbackHops: receipt.fallbackHops,
    passed: finalized.check?.passed,
    needsAttention: finalized.needs_attention,
    issues: finalized.check?.issues,
    error: finalized.validation_provider_error,
  });
  return applyProtocolReceipt(finalized, lead, settings, "initial");
}

export async function composeFollowUpServer(
  lead: Lead,
  research: ResearchResult | null,
  campaign: CampaignConfig,
  settings: Settings,
  knowledge: string,
  original: Message,
  step: number,
  model?: string,
  options?: { ownerId?: string },
): Promise<ComposedEmail> {
  const ownerId = options?.ownerId ?? lead.ownerId ?? getActiveOwnerAiContext()?.ownerId ?? "anonymous";
  if (!lead.research && research) lead = { ...lead, research };
  lead = await ensureFreshResearchForDraft(ownerId, lead);
  research = lead.research ?? research;
  const orchestrated = await buildOrchestratedSystemPrompt({
    workflow: "draft_outreach",
    ownerId: options?.ownerId ?? lead.ownerId ?? null,
    settings,
    campaign,
    knowledgeDigest: knowledge,
    taskInstructions: COMPOSE_FOLLOWUP_TASK,
  });

  const sendingTier = orchestrated.variables.USER_SENDING_TIER;
  const sender = senderIdentity(settings);
  const user = `SENDER IDENTITY OVERRIDE
${identity(settings, campaign)}

PROSPECT
Business: ${lead.business ?? "(unknown)"}
Contact: ${lead.contact_name ?? "(unknown)"}
Industry: ${lead.industry ?? "(unknown)"}
Location: ${lead.location ?? "(unknown)"}

${research ? researchBlock(research) : "VERIFIED RESEARCH: none stored."}

CAMPAIGN
Objective: ${campaign.objective}
Services in focus: ${campaign.services.join(", ")}
Tone: ${campaign.tone}
Extra instructions from the owner: ${campaign.extra_instructions || "(none)"}

ORIGINAL EMAIL SENT
Subject: ${original.subject}
${original.body}

This is Touch #${step} in the Module 3 Follow-Up Matrix. Write a shorter same-thread follow-up adding a fresh angle or binary check with zero guilt-tripping, zero {{...}} placeholders, and a clean greeting (never "Hi ,").`;

  void model;
  const { data: draft, receipt } = await LLMGateway.completeJSON<ComposedEmail>({
    ownerId,
    taskType: "balanced",
    feature: "compose_followup",
    systemPrompt: orchestrated.system,
    messages: [{ role: "user", content: user }],
    schema: SCHEMA,
    maxTokens: 1600,
  }, {
    validate: (data) => {
      if (!String(data?.body ?? "").trim() || !String(data?.subject ?? "").trim()) {
        throw new Error("Compose returned an empty subject or body.");
      }
    },
  });
  const greeting = { contactName: lead.contact_name, role: lead.role, contact_name_verified: lead.contact_name_verified };
  const withMeta = (d: ComposedEmail, r: typeof receipt): ComposedEmail => ({
    ...d,
    provider: r.actualProvider,
    model: r.actualModel,
    latency_ms: r.latencyMs,
  });
  const cleaned = withMeta(
    sanitizeComposedDraft(draft, false, sendingTier, greeting, sender, {
      companyName: lead.business,
      contactName: lead.contact_name,
      website: lead.website,
      email: lead.email,
    }),
    receipt,
  );

  const finalized = await finalizeDraft(
    cleaned,
    {
      leadBusiness: lead.business,
      leadContactName: lead.contact_name,
      wordsToAvoid: extractWordsToAvoid(`${knowledge}\n${orchestrated.variables.USER_EXCLUSIONS}`),
      includeOptOutFooter: settings.include_opt_out_footer === true,
      identity: campaign.identity,
      research,
    },
    "followup",
    async (issues) => {
      const { data: revised, receipt: retryReceipt } = await LLMGateway.completeJSON<ComposedEmail>({
        ownerId,
        taskType: "fast",
        feature: "compose_followup_rewrite",
        systemPrompt: orchestrated.system,
        messages: [
          {
            role: "user",
            content: `${user}\n\nYOUR PREVIOUS DRAFT FAILED THE QUALITY GATE:\n${issues
              .map((issue) => `- ${issue}`)
              .join("\n")}\n\nRewrite the follow-up cleanly so every point is fixed (${
              settings.include_opt_out_footer === true
                ? "include brief opt-out line"
                : "omit generic opt-out/unsubscribe footers"
            }).`,
          },
        ],
        schema: SCHEMA,
        maxTokens: 1600,
      }, {
        validate: (data) => {
          if (!String(data?.body ?? "").trim() || !String(data?.subject ?? "").trim()) {
            throw new Error("Compose follow-up rewrite returned an empty subject or body.");
          }
        },
      });
      return withMeta(
        sanitizeComposedDraft(revised, false, sendingTier, greeting, sender, {
          companyName: lead.business,
          contactName: lead.contact_name,
          website: lead.website,
          email: lead.email,
        }),
        retryReceipt,
      );
    },
  );
  logComposeExecution({
    feature: "compose_followup",
    ownerId,
    leadId: lead.id,
    provider: finalized.provider,
    model: finalized.model,
    latencyMs: finalized.latency_ms,
    fallbackHops: receipt.fallbackHops,
    passed: finalized.check?.passed,
    needsAttention: finalized.needs_attention,
    issues: finalized.check?.issues,
    error: finalized.validation_provider_error,
  });
  return applyProtocolReceipt(finalized, lead, settings, "followup");
}
