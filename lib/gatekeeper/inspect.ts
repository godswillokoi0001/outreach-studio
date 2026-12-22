/**
 * Layer 1 of the Outreach Gatekeeper: instant, deterministic, zero-LLM checks
 * that run before ANY email is scheduled or sent, and again at send time in the
 * background worker. Every failure carries a plain-English reason and, where
 * possible, an exact patch that can be applied for $0.
 */

import { splitSenderName } from "../signoff";
import { describeGreetingProblem, evaluateGreetingName, isTeamGreetingName } from "../contact-name";
import { auditCopy, replaceJargon } from "../copy-quality";
import { formatEmailHtml } from "../email-format";
import { hasRawMarkdownLink } from "../email-mime";
import {
  buildHumanFallbackSubject,
  countClosingSalutations,
  enforceSingleCanonicalSignOff,
  stripRuleBreachingSentences,
  validateAndNormalizeSubject,
  validateOutreachCopy,
  type OutreachRuleViolation,
} from "../outreach-rules";
import type {
  GatekeeperCheck,
  GatekeeperDeterministicResult,
  GatekeeperFix,
  GatekeeperFixability,
  GatekeeperLead,
  GatekeeperMessageInput,
  GatekeeperReport,
} from "./types";

const STOPPED_LEAD_STATUSES = new Set([
  "do_not_contact",
  "opted_out",
  "unsubscribed",
  "bounced",
  "replied",
  "suppressed",
  "disqualified",
  "converted",
  "stopped",
]);

const DIRECTORY_HOSTS = [
  "yelp.",
  "mapquest.",
  "bbb.org",
  "yellowpages.",
  "manta.com",
  "chamberofcommerce.com",
  "facebook.com",
  "linkedin.com",
  "instagram.com",
  "twitter.com",
  "x.com",
  "google.com",
  "bing.com",
];

const PLACEHOLDER_PATTERNS = [
  /\{\{[^}]*\}\}/,
  /\{\{[^}]*$/,
  /\[(?:name|first name|company|business|role|title|city|service)\]/i,
  /\bundefined\b/i,
  /\bnull\b/i,
  /\bn\/a\b/i,
];

/** Flaw-first, scraped-title and cliché openings that must never be sentence 1. */
const BANNED_OPENINGS: { pattern: RegExp; label: string }[] = [
  { pattern: /^i noticed (your|that)\b/i, label: "starts by pointing at a flaw" },
  { pattern: /^your (website|site|page|homepage) (is|feels|lacks|missing|doesn't|does not)\b/i, label: "opens with a website flaw" },
  { pattern: /^your (page|article|website) (on|shows|says)\b/i, label: "quotes a scraped page title" },
  { pattern: /\b(privacy policy|cookie policy|terms of service|gdpr)\b/i, label: "quotes policy boilerplate" },
  { pattern: /\bstood out\b/i, label: "uses 'stood out'" },
  { pattern: /\bcame across your (website|site|page)\b/i, label: "opens with 'came across your website'" },
  { pattern: /\bhope (this|you'?re|you are)\b.*\bwell\b/i, label: "uses 'hope this finds you well'" },
  { pattern: /\bshowcases? deep expertise\b/i, label: "uses 'showcases deep expertise'" },
  { pattern: /\babove[- ]the[- ]fold\b/i, label: "uses 'above-the-fold'" },
  { pattern: /\bhigh-value visitors\b/i, label: "uses 'high-value visitors'" },
  { pattern: /\bturning interest into enquiries\b/i, label: "uses a stock conversion line" },
  { pattern: /\bworth a brief chat\b/i, label: "pushes a 'brief chat'" },
  { pattern: /\bgame[- ]changer\b/i, label: "uses 'game-changer'" },
  { pattern: /\bdelve\b/i, label: "uses 'delve'" },
  { pattern: /\bunlock your\b/i, label: "uses 'unlock your'" },
];

const CALL_PUSH = /\b(brief chat|quick call|hop on a|jump on a|15[- ]minute|thirty[- ]minute|book (a|some) time|your calendar|schedule a call)\b/i;

const GENERIC_PROOF_WORDS = new Set([
  "their",
  "there",
  "about",
  "which",
  "would",
  "could",
  "should",
  "website",
  "online",
  "people",
  "really",
  "better",
  "actually",
  "because",
  "through",
  "family",
  "families",
  "church",
  "business",
  "company",
]);

export function normalizeEmailText(value: string): string {
  return String(value ?? "")
    .replace(/[\u2018\u2019\u201b]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/\u00a0/g, " ");
}

export function hostOf(raw: string | null | undefined): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  try {
    return new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`).hostname
      .replace(/^www\./i, "")
      .toLowerCase();
  } catch {
    return "";
  }
}

/** Directories, aggregators and social profiles never prove a name. */
export function isDirectoryOrPlaceholderUrl(raw: string | null | undefined): boolean {
  const host = hostOf(raw);
  if (!host) return true;
  if (DIRECTORY_HOSTS.some((needle) => host.includes(needle))) return true;
  if (/\/directory|\/listing|\/places\//i.test(String(raw))) return true;
  return /^(find|n\/a|na|none|unknown)$/i.test(host);
}

export function greetingOf(body: string): { greeting: string; name: string | null } | null {
  const match = normalizeEmailText(body).match(/^\s*(hi|hello|hey|dear|good morning|good afternoon)\s+([^,\n!]{1,40})[,!]/i);
  if (!match) return null;
  const name = (match[2] ?? "").trim();
  return { greeting: match[1], name };
}

/**
 * Remove banned sentences from the first two sentences only. Used by the $0
 * fix so a cliché line can be dropped without rewriting the whole email.
 */
function removeBannedOpeningSentences(body: string): { body: string; removed: string[] } {
  const greetingMatch = body.match(/^\s*(hi|hello|hey|dear|good morning|good afternoon)\s+[^,\n!]{1,40}[,!]\s*/i);
  const greeting = greetingMatch?.[0] ?? "";
  const rest = body.slice(greeting.length);
  const sentences = rest.split(/(?<=[.!?])\s+/);
  const removed: string[] = [];
  const removedSentences: string[] = [];
  sentences.slice(0, 2).forEach((sentence) => {
    const hit = BANNED_OPENINGS.find((entry) => entry.pattern.test(sentence));
    if (!hit) return;
    removed.push(hit.label);
    removedSentences.push(sentence);
  });
  let next = body;
  for (const sentence of removedSentences) next = next.replace(sentence, "");
  return {
    // Line breaks (and therefore the signature block) are preserved.
    body: next.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(),
    removed,
  };
}

function firstSentences(body: string, count = 2): string {
  const withoutGreeting = normalizeEmailText(body).replace(
    /^\s*(hi|hello|hey|dear|good morning|good afternoon)\s+[^,\n!]{1,40}[,!]\s*/i,
    "",
  );
  const sentences = withoutGreeting
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
  return sentences.slice(0, count).join(" ");
}

function significantWords(text: string): string[] {
  return Array.from(
    new Set(
      normalizeEmailText(text)
        .toLowerCase()
        .replace(/https?:\/\/\S+/g, " ")
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((word) => word.length >= 5 && !GENERIC_PROOF_WORDS.has(word)),
    ),
  );
}

function proofCorpus(lead: GatekeeperLead | null): { hookText: string; issueText: string; majors: string[]; minors: string[] } {
  const research = lead?.research;
  const hooks = (research?.appreciation_hooks ?? []).map((hook) => String(hook ?? "").trim()).filter(Boolean);
  const issues = (research?.verified_site_issues ?? []).filter(
    (issue) => String(issue?.proof ?? "").trim().length > 0,
  );
  return {
    hookText: hooks.join(" | "),
    issueText: issues.map((issue) => `${issue.issue ?? ""} ${issue.proof ?? ""}`).join(" | "),
    majors: issues
      .filter((issue) => issue.severity !== "minor")
      .map((issue) => `${issue.issue ?? ""} ${issue.proof ?? ""}`),
    minors: issues
      .filter((issue) => issue.severity === "minor")
      .map((issue) => `${issue.issue ?? ""} ${issue.proof ?? ""}`),
  };
}

function countValedictions(body: string): number {
  const tail = normalizeEmailText(body).slice(-320);
  const matches = tail.match(/\b(best|best regards|kind regards|warm regards|sincerely|thanks|thank you|cheers)\b\s*,/gi);
  return matches?.length ?? 0;
}

/** The prospect's own scraped words, used to catch parroted copy. */
function gatekeeperSiteText(lead: GatekeeperLead | null): string {
  const research = lead?.research;
  if (!research) return "";
  // Appreciation hooks are the vetted, approved personalization the writer is
  // told to use, so they are not part of the "did you copy their site" corpus.
  // A website fact that merely repeats an approved hook is excluded too.
  const hooks = new Set((research.appreciation_hooks ?? []).map((hook) => String(hook ?? "").trim().toLowerCase()));
  return [
    research.summary ?? "",
    ...(research.website_facts ?? []).filter((fact) => !hooks.has(String(fact ?? "").trim().toLowerCase())),
    ...(research.verified_site_issues ?? []).flatMap((issue) => [issue.issue ?? "", issue.proof ?? ""]),
  ]
    .filter(Boolean)
    .join(" \n ");
}

const MARKDOWN_LINK_RE = /\[([^\]\n]{1,160})\]\(([^)\s]+)\)/g;

/**
 * Every link must be a real web address that renders as a clickable label — and
 * none may reach the inbox as literal `[Label](url)` Markdown.
 */
function linkFormatProblem(subject: string, body: string): string | null {
  for (const match of `${subject}\n${body}`.matchAll(MARKDOWN_LINK_RE)) {
    const url = match[2] ?? "";
    if (!/^(?:https?:\/\/|mailto:|tel:)/i.test(url)) {
      return `The link "${match[1] ?? ""}" does not point at a real https:// address.`;
    }
  }
  if (hasRawMarkdownLink(formatEmailHtml(body))) {
    return "A link would reach the inbox as raw Markdown brackets instead of a clickable hyperlink.";
  }
  return null;
}

function rawUrlDuplicates(body: string): boolean {
  const text = normalizeEmailText(body);
  const paired = /([A-Za-z][\w &]{2,24})\s*\((https?:\/\/[^\s)]+)\)/g;
  for (const match of text.matchAll(paired)) {
    const label = (match[1] ?? "").toLowerCase();
    const url = match[2] ?? "";
    if (!url) continue;
    if (/linkedin|facebook|instagram|twitter|youtube|portfolio/.test(label)) return true;
    if (text.split(url).length > 2) return true;
  }
  return false;
}

/**
 * The prospect's own scraped lines, used to catch a We→You recitation of their
 * homepage. Only literal page copy counts; a two-word heading never does.
 */
function siteCopyOf(lead: GatekeeperLead | null): string {
  const facts = lead?.research?.website_facts ?? [];
  return facts
    .filter((fact) => /^(?:meta description|main heading|homepage headline)\s*:/i.test(String(fact ?? "")))
    .map((fact) => String(fact).replace(/^[^:]+:\s*/, ""))
    .join(" ")
    .trim();
}

function ruleViolationsOf(input: DeterministicInspectionInput): OutreachRuleViolation[] {
  return validateOutreachCopy({
    body: input.message.body ?? "",
    kind: input.message.kind,
    leadCompany: input.lead?.business ?? null,
    leadSiteText: siteCopyOf(input.lead),
    allowCallAsk: input.allowCallAsk,
  });
}

function hasCleanSignature(body: string, senderName: string): boolean {
  if (!senderName.trim()) return true;
  const { full, first } = splitSenderName(senderName);
  const tail = normalizeEmailText(body).slice(-240).toLowerCase();
  return Boolean(full && tail.includes(full.toLowerCase())) || Boolean(first && tail.includes(first.toLowerCase()));
}

/**
 * The last-second guard the background worker runs before Gmail. Returns a
 * complete held report so the row can be saved exactly as the UI shows it.
 */
export function gateScheduledSend(input: DeterministicInspectionInput): {
  allowed: boolean;
  report: GatekeeperReport | null;
  reason: string | null;
} {
  const result = inspectEmailDeterministically(input);
  if (result.passed) return { allowed: true, report: null, reason: null };
  const reasons = result.checks
    .filter((check) => !check.passed && check.reason)
    .map((check) => check.reason as string);
  const failed = result.checks.filter((check) => !check.passed).length;
  return {
    allowed: false,
    reason: reasons[0] ?? "Held by the Gatekeeper before sending.",
    report: {
      checkedAt: new Date().toISOString(),
      passed: false,
      score: Math.max(0, 100 - failed * 18),
      checks: result.checks,
      reasons: Array.from(new Set(reasons)),
      ...(result.fix
        ? {
            suggestedSubject: result.fix.subject,
            suggestedBody: result.fix.body,
            fixSummary: result.fix.summary,
          }
        : {}),
      verifiedProofUrl: result.verifiedProofUrl,
    },
  };
}

export interface DeterministicInspectionInput {
  message: GatekeeperMessageInput;
  lead: GatekeeperLead | null;
  senderName: string;
  senderCompany?: string | null;
  /** Master Knowledge may explicitly allow booking a call on Touch 1. */
  allowCallAsk?: boolean;
}

/**
 * The strict Layer 1 pass. A check that cannot be confirmed is a failure, never
 * a pass: the Gatekeeper never guesses on the user's behalf.
 */
export function inspectEmailDeterministically(
  input: DeterministicInspectionInput,
): GatekeeperDeterministicResult {
  const { message, lead } = input;
  const subject = normalizeEmailText(message.subject ?? "");
  const body = normalizeEmailText(message.body ?? "");
  const checks: GatekeeperCheck[] = [];
  const fixNotes: string[] = [];
  let needsCopyRewrite = false;
  // One shared rulebook: the same deterministic failures that block a rewrite
  // block the Gatekeeper, so the two can never contradict each other again.
  const ruleViolations = ruleViolationsOf(input);
  const parroted = ruleViolations.find((violation) => violation.code === "parroted_opener") ?? null;
  const noSenderContext =
    ruleViolations.find((violation) => violation.code === "missing_sender_context") ?? null;
  const robotic = ruleViolations.filter((violation) => violation.code === "robotic_flow");
  const pollutedGreeting =
    ruleViolations.find((violation) => violation.code === "salutation_hygiene") ?? null;
  const prematureCall = ruleViolations.find((violation) => violation.code === "cta_alignment") ?? null;

  /* 1. Contact & suppression safety ---------------------------------- */
  const email = String(lead?.email ?? "").trim();
  const emailLooksValid = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
  const leadStatus = String(lead?.status ?? "");
  const stopped = STOPPED_LEAD_STATUSES.has(leadStatus);
  if (!emailLooksValid) {
    checks.push({
      id: "contact_safety",
      label: "No usable email",
      passed: false,
      reason: "This prospect has no valid email address, so it cannot be sent or scheduled.",
      layer: "deterministic",
    });
  } else if (stopped) {
    checks.push({
      id: "contact_safety",
      label: "Contact is stopped",
      passed: false,
      reason: `This contact is marked "${leadStatus.replace(/_/g, " ")}". Emailing them again could hurt your sender reputation.`,
      layer: "deterministic",
    });
  } else {
    checks.push({ id: "contact_safety", label: "Contact safety", passed: true, layer: "deterministic" });
  }

  /* 2. Decision-maker name and title --------------------------------- */
  const greeting = greetingOf(body);
  const greetingName = greeting?.name ?? null;
  const genericGreeting = !greetingName || /^(there|team|all|friends)$/i.test(greetingName) || isTeamGreetingName(greetingName, { website: lead?.website, email: lead?.email });
  const evidence = lead?.contact_name_evidence ?? null;
  const evidenceUrl = evidence?.sourceUrl ?? "";
  const leadDomain = hostOf(lead?.website);
  const evidenceDomain = hostOf(evidenceUrl);
  const evidenceIsReal =
    Boolean(evidence?.quote?.trim()) &&
    Boolean(evidenceDomain) &&
    !isDirectoryOrPlaceholderUrl(evidenceUrl) &&
    (!leadDomain || evidenceDomain === leadDomain);
  const nameVerified = Boolean(lead?.contact_name_verified) && evidenceIsReal;
  const nameStatus: GatekeeperDeterministicResult["nameStatus"] = genericGreeting
    ? "no_name_used"
    : nameVerified
      ? "verified"
      : "not_verified";

  if (genericGreeting) {
    checks.push({ id: "name_title_verified", label: "Safe greeting", passed: true, layer: "deterministic" });
  } else if (nameVerified) {
    checks.push({ id: "name_title_verified", label: "Name verified", passed: true, layer: "deterministic" });
  } else {
    checks.push({
      id: "name_title_verified",
      label: "Name unverified",
      passed: false,
      reason: `Couldn't confirm "${greetingName}" on their actual website, so the safest greeting is "Hi there,".`,
      layer: "deterministic",
    });
    fixNotes.push("swapped the unverified greeting for a safe “Hi there,”");
  }

  /* 2b. Greeting hygiene: scraped names never pass ------------------- */
  const greetingVerdict = evaluateGreetingName({
    greetingName,
    contactName: lead?.contact_name ?? null,
    companyName: lead?.business ?? null,
    role: lead?.role ?? null,
    verified: nameVerified,
    website: lead?.website ?? null,
    email: lead?.email ?? null,
  });
  if (greetingName && !greetingVerdict.ok) {
    checks.push({
      id: "greeting_hygiene",
      label: "Polluted greeting",
      passed: false,
      reason: `${describeGreetingProblem(greetingVerdict, greetingName)} Use "${greetingVerdict.suggested}" instead.`,
      layer: "deterministic",
    });
    fixNotes.push(`replaced the polluted greeting with “${greetingVerdict.suggested}”`);
  } else {
    checks.push({ id: "greeting_hygiene", label: "Clean greeting", passed: true, layer: "deterministic" });
  }

  /* 2c. Parroted copy, jargon, flow and sender context ---------------- */
  const copyAudit = auditCopy(body, gatekeeperSiteText(lead));
  if (copyAudit.parroted.parroted) {
    checks.push({
      id: "parroted_copy",
      label: "Repeats their website",
      passed: false,
      reason: `The first line reuses ${Math.round(copyAudit.parroted.overlap * 100)}% of the wording from their own site (${copyAudit.parroted.matched
        .slice(0, 4)
        .join(", ")}). React to what you saw in your own words instead.`,
      layer: "deterministic",
    });
    needsCopyRewrite = true;
  } else {
    checks.push({ id: "parroted_copy", label: "Own voice", passed: true, layer: "deterministic" });
  }

  if (copyAudit.jargon.length > 0) {
    checks.push({
      id: "plain_english",
      label: "Technical jargon",
      passed: false,
      reason: `Replace ${copyAudit.jargon.map((hit) => hit.label).join(", ")} with plain English — say ${copyAudit.jargon[0].plain} instead.`,
      layer: "deterministic",
    });
    fixNotes.push("replaced technical jargon with plain English");
  } else {
    checks.push({ id: "plain_english", label: "Plain English", passed: true, layer: "deterministic" });
  }

  if (copyAudit.bridgeMissing) {
    checks.push({
      id: "smooth_flow",
      label: "Abrupt second paragraph",
      passed: false,
      reason:
        'Paragraph 2 jumps in with no connection to the first. Bridge it back ("Because of that…", "The only catch when I checked…") before raising the problem.',
      layer: "deterministic",
    });
    needsCopyRewrite = true;
  } else {
    checks.push({ id: "smooth_flow", label: "Smooth flow", passed: true, layer: "deterministic" });
  }

  const linkProblem = linkFormatProblem(subject, body);
  if (linkProblem) {
    checks.push({ id: "link_format", label: "Broken link", passed: false, reason: linkProblem, layer: "deterministic" });
    needsCopyRewrite = true;
  } else {
    checks.push({ id: "link_format", label: "Links render", passed: true, layer: "deterministic" });
  }

  /* 3. First line quality -------------------------------------------- */
  const opening = normalizeEmailText(firstSentences(body, 2));
  const openingHit = BANNED_OPENINGS.find((entry) => entry.pattern.test(opening));
  if (!greeting) {
    checks.push({
      id: "first_line_quality",
      label: "Missing greeting",
      passed: false,
      reason: "The email doesn't start with a greeting, which reads like a bulk blast.",
      layer: "deterministic",
    });
    needsCopyRewrite = true;
  } else if (openingHit) {
    checks.push({
      id: "first_line_quality",
      label: "Weak first line",
      passed: false,
      reason: `The opening ${openingHit.label}. Lead with warm, specific appreciation of their real work instead.`,
      layer: "deterministic",
    });
  } else if (parroted || noSenderContext) {
    checks.push({
      id: "first_line_quality",
      label: parroted ? "Recited their copy" : "No sender context",
      passed: false,
      reason: [parroted?.reason, noSenderContext?.reason].filter(Boolean).join(" "),
      layer: "deterministic",
    });
    needsCopyRewrite = true;
  } else {
    checks.push({ id: "first_line_quality", label: "Strong first line", passed: true, layer: "deterministic" });
  }

  /* 4. Verified proof point ------------------------------------------ */
  const corpus = proofCorpus(lead);
  const hasProof = Boolean(corpus.hookText || corpus.issueText);
  const bodyWords = new Set(significantWords(body));
  const matchedHooks = significantWords(corpus.hookText).filter((word) => bodyWords.has(word)).length;
  const matchedIssues = significantWords(corpus.issueText).filter((word) => bodyWords.has(word)).length;
  const matchesMajor = significantWords(corpus.majors.join(" ")).some((word) => bodyWords.has(word));
  const matchesMinorOnly = matchedIssues > 0 && !matchesMajor && corpus.majors.length > 0;

  if (message.kind === "followup") {
    checks.push({ id: "proof_confirmed", label: "Same-thread follow-up", passed: true, layer: "deterministic" });
  } else if (!hasProof) {
    checks.push({
      id: "proof_confirmed",
      label: "No verified proof",
      passed: false,
      reason: "No live-verified research exists for this prospect yet, so any detail would be a guess.",
      layer: "deterministic",
    });
    needsCopyRewrite = true;
  } else if (matchedHooks === 0 && matchedIssues === 0) {
    checks.push({
      id: "proof_confirmed",
      label: "Proof not used",
      passed: false,
      reason: "Nothing in this email traces back to the verified research, so the personal detail isn't proven.",
      layer: "deterministic",
    });
    needsCopyRewrite = true;
  } else if (matchesMinorOnly) {
    checks.push({
      id: "proof_confirmed",
      label: "Weak proof point",
      passed: false,
      reason: "This nitpicks a small detail while a bigger verified problem sits unused. Lead with the major one.",
      layer: "deterministic",
    });
    needsCopyRewrite = true;
  } else {
    checks.push({ id: "proof_confirmed", label: "Proof confirmed", passed: true, layer: "deterministic" });
  }

  /* 5. Hygiene, links, signature ------------------------------------- */
  const hygieneReasons: string[] = [];
  const placeholderHit = PLACEHOLDER_PATTERNS.find((pattern) => pattern.test(`${subject}\n${body}`));
  if (placeholderHit) hygieneReasons.push("Unresolved placeholder or empty value left in the copy");
  const greetsTwice = countValedictions(body) > 1;
  if (greetsTwice) {
    hygieneReasons.push("Double sign-off — the same closing appears twice");
    fixNotes.push("removed the duplicate sign-off");
  }
  if (!hasCleanSignature(body, input.senderName)) {
    hygieneReasons.push("Missing a clean signature at the end");
    fixNotes.push("restored one clean signature");
  }
  if (rawUrlDuplicates(body)) {
    hygieneReasons.push("A link shows its label and raw URL side by side");
    fixNotes.push("cleaned up the duplicated link");
  }
  if (message.kind === "initial" && CALL_PUSH.test(body) && !input.allowCallAsk) {
    hygieneReasons.push("Touch 1 pushes for a call — ask for a written reply instead");
  }
  if (CALL_PUSH.test(body) && input.allowCallAsk) {
    // Explicitly permitted by Master Knowledge.
  }
  if (countClosingSalutations(body) >= 2 && !greetsTwice) {
    hygieneReasons.push("Double sign-off — the email closes with more than one sign-off");
    fixNotes.push("collapsed the stacked sign-offs into one");
  }
  if (prematureCall) hygieneReasons.push(prematureCall.reason);
  if (hygieneReasons.length > 0) {
    checks.push({
      id: "hygiene_and_format",
      label: hygieneReasons[0]!.split("—")[0]!.trim(),
      passed: false,
      reason: hygieneReasons.join(". ") + ".",
      layer: "deterministic",
    });
  } else {
    checks.push({ id: "hygiene_and_format", label: "Clean format", passed: true, layer: "deterministic" });
  }

  if (robotic.length > 0) {
    checks.push({
      id: "robotic_flow",
      label: "Robotic flow",
      passed: false,
      reason: robotic.map((violation) => violation.reason).join(" "),
      layer: "deterministic",
    });
    needsCopyRewrite = true;
  } else {
    checks.push({ id: "robotic_flow", label: "Natural flow", passed: true, layer: "deterministic" });
  }

  if (pollutedGreeting) {
    checks.push({
      id: "salutation_hygiene",
      label: "Polluted greeting",
      passed: false,
      reason: pollutedGreeting.reason,
      layer: "deterministic",
    });
    fixNotes.push("replaced the polluted greeting with a safe one");
  } else {
    checks.push({ id: "salutation_hygiene", label: "Clean greeting", passed: true, layer: "deterministic" });
  }

  const isThreadReplySubject =
    message.kind === "followup" &&
    /^re:\s+\S/i.test(subject) &&
    !/verified\s+google\s+listing|google\s+listing|unnamed\s+prospect/i.test(subject);
  const subjectCheck = validateAndNormalizeSubject(subject, {
    companyName: lead?.business ?? null,
    contactName: lead?.contact_name ?? null,
    kind: message.kind,
  });
  if (isThreadReplySubject) {
    checks.push({ id: "subject_quality_and_case", label: "Same-thread subject", passed: true, layer: "deterministic" });
  } else if (subjectCheck.soundsGenerated) {
    checks.push({
      id: "subject_quality_and_case",
      label: "AI-sounding subject",
      passed: false,
      reason: `subject_sounds_generated: ${subjectCheck.reasons.join(" ")}`,
      layer: "deterministic",
    });
    fixNotes.push("wrote a concise, natural human subject line");
    needsCopyRewrite = true;
  } else if (subjectCheck.onlyCaseFixed) {
    const hadPrefix = /^(?:re|fwd|fw)\s*:/i.test(subject);
    checks.push({
      id: "subject_quality_and_case",
      label: hadPrefix ? "Fake Re:/Fwd: prefix" : "Subject capitalization",
      passed: false,
      reason: hadPrefix
        ? `Remove fake Re:/Fwd: prefix from initial email subject ("${subjectCheck.normalizedSubject}").`
        : `Capitalize the first word of the subject line ("${subjectCheck.normalizedSubject}").`,
      layer: "deterministic",
    });
    fixNotes.push(hadPrefix ? "removed fake Re:/Fwd: prefix from the subject line" : "capitalized the first word of the subject line");
  } else if (!subjectCheck.valid) {
    checks.push({
      id: "subject_quality_and_case",
      label: "Missing subject",
      passed: false,
      reason: "Missing email subject line.",
      layer: "deterministic",
    });
    fixNotes.push("added a grounded human subject line");
  } else {
    checks.push({
      id: "subject_quality_and_case",
      label: "Human subject",
      passed: true,
      layer: "deterministic",
    });
  }

  // A detail we do not have (no address, a stopped contact, a dead site with no
  // stored facts) is the only true dead end. Everything else is fixable.
  const deadSiteWithoutContext =
    !hasProof &&
    (!lead?.website ||
      lead.research?.website_status === "unreachable" ||
      lead.research?.website_status === "no_site_known");
  const fixable: GatekeeperFixability =
    !emailLooksValid || stopped || deadSiteWithoutContext ? "human_only_blocker" : "auto_fixable";

  const passed = checks.every((check) => check.passed);
  const fix = passed ? null : buildDeterministicFix(input, fixNotes);
  const verifiedProofUrl =
    lead?.website && (corpus.hookText || corpus.issueText) ? (String(lead.website).startsWith("http") ? lead.website : `https://${lead.website}`) : null;

  return {
    checks,
    passed,
    fixable,
    fix: fix && fix.body.trim() && (fix.body !== body || fix.subject !== subject) ? fix : null,
    needsCopyRewrite,
    verifiedProofUrl,
    nameStatus,
  };
}

/**
 * The $0 repair: exact deterministic edits, then a re-run of Layer 1. A fix is
 * only offered when the repaired copy genuinely passes the deterministic gate.
 */
export function buildDeterministicFix(
  input: DeterministicInspectionInput,
  notes: string[] = [],
): GatekeeperFix | null {
  const originalBody = normalizeEmailText(input.message.body ?? "");
  const originalSubject = normalizeEmailText(input.message.subject ?? "");
  let body = originalBody;
  let subject = originalSubject;
  const changes: string[] = [...notes];

  // Unverified greeting -> safe greeting, matching the Gatekeeper's advice.
  const greeting = greetingOf(body);
  const evidence = input.lead?.contact_name_evidence ?? null;
  const leadDomain = hostOf(input.lead?.website);
  const evidenceOk =
    Boolean(input.lead?.contact_name_verified) &&
    Boolean(evidence?.quote?.trim()) &&
    !isDirectoryOrPlaceholderUrl(evidence?.sourceUrl) &&
    (!leadDomain || hostOf(evidence?.sourceUrl) === leadDomain);

  // A polluted greeting (scraped nav text, org name, 3+ words) is replaced with
  // the verified safe greeting whether or not the name itself is verified.
  const greetingVerdict = evaluateGreetingName({
    greetingName: greeting?.name ?? null,
    contactName: input.lead?.contact_name ?? null,
    companyName: input.lead?.business ?? null,
    role: input.lead?.role ?? null,
    verified: evidenceOk,
    website: input.lead?.website ?? null,
    email: input.lead?.email ?? null,
  });
  if (greeting?.name && !greetingVerdict.ok) {
    body = body.replace(
      /^\s*(hi|hello|hey|dear|good morning|good afternoon)\s+[^,\n!]{1,40}[,!]/i,
      greetingVerdict.suggested,
    );
    changes.push(`replaced the polluted greeting with “${greetingVerdict.suggested}”`);
  } else if (greeting?.name && !/^(there|team|all|friends)$/i.test(greeting.name) && !isTeamGreetingName(greeting.name, { website: input.lead?.website, email: input.lead?.email }) && !evidenceOk) {
    body = body.replace(
      /^\s*(hi|hello|hey|dear|good morning|good afternoon)\s+[^,\n!]{1,40}[,!]/i,
      greetingVerdict.suggested,
    );
    if (!changes.some((note) => /greeting/i.test(note))) {
      changes.push(`swapped the unverified greeting for a safe “${greeting.greeting} there,”`);
    }
  }

  // A recitation of their own copy, or a mockup pitch with no sender context,
  // is not repairable by deletion: only a from-scratch rewrite fixes it.
  const initialRules = ruleViolationsOf(input);
  if (
    initialRules.some(
      (violation) => violation.code === "parroted_opener" || violation.code === "missing_sender_context",
    )
  ) {
    return null;
  }

  // Remove every flaw-first / cliché sentence inside the opening two.
  const openingRemoval = removeBannedOpeningSentences(body);
  if (openingRemoval.removed.length > 0) {
    body = openingRemoval.body;
    for (const label of openingRemoval.removed) changes.push(`removed an opening that ${label}`);
  }

  // Remove brochure filler and abrupt paragraph openers ($0, no model call).
  const roboticRemoval = stripRuleBreachingSentences(body);
  if (roboticRemoval.removed.length > 0) {
    body = roboticRemoval.body;
    for (const label of Array.from(new Set(roboticRemoval.removed))) changes.push(`removed copy that ${label}`);
  }

  // Call-push on Touch 1 -> written ask.
  if (input.message.kind === "initial" && CALL_PUSH.test(body) && !input.allowCallAsk) {
    body = body
      .replace(/\b(worth a brief chat|hop on a quick call|jump on a call|book (a|some) time|your calendar|schedule a call)\b/gi, "a quick look")
      .replace(/\b15[- ]minute\b/gi, "quick");
    changes.push("replaced the call ask with a written reply ask");
  }

  // Placeholders and empty values.
  const beforePlaceholders = body;
  body = body
    .replace(/\{\{[^}]*\}\}/g, "")
    .replace(/\[(?:name|first name|company|business|role|title|city|service)\]/gi, "")
    .replace(/\b(undefined|null|n\/a)\b/gi, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n");
  subject = subject
    .replace(/\{\{[^}]*\}\}/g, "")
    .replace(/\[(?:name|company|business|role|title|city|service)\]/gi, "")
    .replace(/\b(undefined|null|n\/a)\b/gi, "")
    .trim();
  if (body !== beforePlaceholders) changes.push("removed the unresolved placeholders");

  // Plain English instead of jargon the prospect would never say.
  const jargonFix = replaceJargon(body);
  if (jargonFix.replaced.length > 0) {
    body = jargonFix.text;
    changes.push(`replaced ${Array.from(new Set(jargonFix.replaced)).join(", ")} with plain English`);
  }

  // Clean a label + raw URL pair into one readable link.
  const beforeUrl = body;
  body = body.replace(/([A-Za-z][\w &]{2,24})\s*\((https?:\/\/[^\s)]+)\)/g, (match, label: string) => {
    const lower = label.toLowerCase();
    if (/linkedin|facebook|instagram|twitter|youtube|portfolio/.test(lower)) return label.trim();
    return match;
  });
  if (body !== beforeUrl) changes.push("removed the duplicated raw link");

  // Subject quality & first-word Sentence Case enforcement ($0 deterministic fix).
  const subjCheck = validateAndNormalizeSubject(subject, {
    companyName: input.lead?.business ?? null,
    contactName: input.lead?.contact_name ?? null,
    kind: input.message.kind,
  });
  if (subjCheck.onlyCaseFixed && subjCheck.normalizedSubject) {
    subject = subjCheck.normalizedSubject;
    if (!changes.some((note) => /subject/i.test(note))) {
      changes.push("capitalized the first word of the subject line");
    }
  } else if (!subjCheck.valid) {
    subject = buildHumanFallbackSubject({
      companyName: input.lead?.business ?? null,
      contactName: input.lead?.contact_name ?? null,
      hooks: input.lead?.research?.appreciation_hooks,
      issues: (input.lead?.research?.verified_site_issues ?? []).map((issue) => String(issue?.issue ?? "")),
      kind: input.message.kind,
    });
    if (!changes.some((note) => /subject/i.test(note))) {
      changes.push("wrote a concise, natural human subject line");
    }
  }

  // Exactly one canonical signature, whatever closings arrived.
  const sender = splitSenderName(input.senderName || "");
  if (sender.full) {
    body = enforceSingleCanonicalSignOff(body, sender.full, { company: input.senderCompany ?? "" });
  }

  if (body.trim() === originalBody.trim() && subject === originalSubject) return null;

  // Pre-validate: a suggestion we would not pass ourselves is not offered.
  const recheck = inspectEmailDeterministically({
    ...input,
    message: { ...input.message, subject, body },
  });
  if (!recheck.passed) return null;

  return {
    subject,
    body,
    summary: changes.length > 0 ? changes.join(" · ") : "Cleaned up the copy so it passes every check",
  };
}
