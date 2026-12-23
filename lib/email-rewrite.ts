import { findUnresolvedPlaceholders, stripUnresolvedPlaceholders } from "./outreach-utils";
import { isInitialOutreachMessage, type Message } from "./types";

export type RewriteScope = "all" | "selected" | "unapproved";

export type RewriteItemStatus =
  | "pending"
  | "rewritten"
  | "accepted"
  | "needs_attention"
  | "held_by_gatekeeper"
  | "system_retry"
  | "skipped"
  | "rejected"
  | "failed";

/**
 * Rewrite Studio only ever produces `ready` (or `skipped` for a record with no
 * contact path). Gatekeeper outcomes belong to Schedule/Send, never a rewrite.
 * The legacy values stay in the union so older saved workspaces still parse.
 */
export type RewriteOutcome =
  | "ready"
  | "skipped"
  | "held_by_gatekeeper"
  | "system_retry"
  | "auto_deleted";

export interface KnowledgeSectionStatus {
  key:
    | "business_overview"
    | "offer_pricing"
    | "proof_credibility"
    | "ideal_customer"
    | "brand_voice"
    | "messaging_guidelines"
    | "sample_emails";
  label: string;
  present: boolean;
  charCount: number;
}

export interface KnowledgeGapItem {
  key: string;
  label: string;
  promptToFill: string;
}

export interface RewritePreflightSummary {
  scope: RewriteScope;
  totalReviewableEmails: number;
  inScopeEmails: number;
  uniqueLeadsCount: number;
  messageIdsInScope: string[];
  sectionsUsed: KnowledgeSectionStatus[];
  gaps: KnowledgeGapItem[];
  sampleEmailsFound: number;
  kbEmpty: boolean;
}

export interface LeadRewriteAnalysis {
  whoTheyAre: {
    decisionMaker: string;
    role: string;
    seniority: string;
    company: string;
    industry: string;
    size: string;
    location: string;
  };
  needsAndPainPoints: string[];
  qualificationSummary: {
    score: number | null;
    tier: string;
    buyingIntentSignals: string[];
    timingOrTriggers: string[];
  };
  pastEngagement: {
    emailsSent: number;
    repliesCount: number;
    opensCount: number;
    clicksCount: number;
    summary: string;
  };
  verifiedHooks: { hook: string; source: string }[];
  chosenPattern: {
    framework: string;
    frameworkReason: string;
    toneAndFormality: string;
    toneReason: string;
    lengthAndStructure: string;
    lengthReason: string;
    subjectLineApproach: string;
    subjectReason: string;
    ctaStyle: string;
    ctaReason: string;
    followUpTiming: string;
    followUpReason: string;
    overallReason: string;
  };
}

export interface RewriteCheckResult {
  passed: boolean;
  attempts: number;
  issues: string[];
  criteria: {
    kbGroundedOnly: boolean;
    noPlaceholdersOrWrongNames: boolean;
    matchesBrandVoice: boolean;
    clearCtaAndLengthFit: boolean;
    compliancePresent: boolean;
  };
}

export interface RewriteVersionEntry {
  versionId: string;
  createdAt: string;
  source: "original" | "ai_rewrite" | "ai_regenerate" | "manual_edit";
  subject: string;
  body: string;
  instruction?: string;
  status: RewriteItemStatus;
  checkIssues?: string[];
}

/**
 * The evidence behind a rewrite, shown to the user as "Research Verified".
 * Every field points at something that exists on the prospect's site, so the
 * copy in the draft can be checked without opening the website.
 */
export interface RewriteProofReceipt {
  verifiedAt: string;
  /**
   * Honest research state behind the badge. "verified" only when research
   * completeness (summary, timestamp, website check, sourced evidence, no
   * entity mismatch) actually holds; otherwise limited/not checked.
   */
  researchStatus?: "verified" | "limited_public_info" | "not_checked";
  /** Live page the proof was confirmed on. */
  sourceUrl: string;
  /** The live check that ran immediately before drafting. */
  liveCheck: "reachable" | "unreachable" | "not_checked";
  confirmedHook: string | null;
  confirmedIssue: string | null;
  issueProof: string | null;
  issueSeverity: "major" | "minor" | null;
  nameProofStatus: "verified" | "not_verified";
}

export interface EmailRewriteItem {
  messageId: string;
  leadId: string;
  campaignId: string | null;
  business: string;
  leadEmail: string | null;
  /** Live lead status, refreshed by the server when the Studio loads. */
  leadStatus?: string | null;
  /** Live qualification score, when the lead has one. */
  leadScore?: number | null;
  /**
   * Why this contact must not be approved/scheduled (disqualified, opted
   * out, missing/invalid email…), refreshed server-side from the live lead.
   * A blocked item is never "Ready to approve" and never counted as ready.
   */
  contactBlocker?: string | null;
  /** Live Gatekeeper verdict for the saved message, refreshed server-side. */
  gatekeeperStatus?: string | null;
  /** Held/blocked reason, so Studio never contradicts Email Review. */
  gatekeeperReason?: string | null;
  kind: Message["kind"];
  step: number;
  originalSubject: string;
  originalBody: string;
  rewrittenSubject: string;
  rewrittenBody: string;
  subjectOptions: string[];
  status: RewriteItemStatus;
  statusReason?: string;
  outcome?: RewriteOutcome;
  analysis: LeadRewriteAnalysis | null;
  check: RewriteCheckResult | null;
  versions: RewriteVersionEntry[];
  kbGapsNoted: string[];
  /** Saved with the item (and the message) so the proof is auditable later. */
  rewriteProof?: RewriteProofReceipt;
  acceptedAt?: string;
  rejectedAt?: string;
  updatedAt: string;
}

export interface CrossLeadPatternInsight {
  pattern: string;
  segment: string;
  explanation: string;
  isRecommendation: boolean;
}

export interface CrossLeadPatternSummary {
  basedOnEngagementData: boolean;
  label: string;
  patterns: CrossLeadPatternInsight[];
}

/**
 * A message the server verified as saved AND approved. The review page merges
 * these rows straight into its own state before it re-fetches.
 */
export interface ApprovedRewriteMessage {
  id: string;
  subject: string;
  body: string;
  status: string;
  approved_at: string | null;
  /** Present when the Studio also scheduled the row through the Gatekeeper. */
  scheduled_for?: string | null;
  schedule_timezone?: string | null;
}

export interface EmailRewriteWorkspaceState {
  ownerId: string;
  activeJobId: string | null;
  lastScope: RewriteScope;
  pausedForQuota: boolean;
  pausedMessage: string | null;
  kbSectionsUsed: KnowledgeSectionStatus[];
  kbGaps: KnowledgeGapItem[];
  crossLeadSummary: CrossLeadPatternSummary | null;
  itemsByMessageId: Record<string, EmailRewriteItem>;
  /** Permanent deletions performed by the Studio, kept as an auditable receipt. */
  autoDeleted?: RewriteAutoDeleteReceipt[];
  updatedAt: string;
}

export interface RewriteAutoDeleteReceipt {
  messageId: string;
  prospect: string;
  reason: string;
  deletedAt: string;
}

export interface DiffToken {
  type: "equal" | "add" | "remove";
  text: string;
}

/**
 * Pure client-safe word/whitespace diff for highlighting changes between
 * original email text and AI-rewritten email text side-by-side.
 */
export function diffEmailText(before: string, after: string): DiffToken[] {
  const a = before.split(/(\s+)/).filter((t) => t.length > 0);
  const b = after.split(/(\s+)/).filter((t) => t.length > 0);

  // Guard quadratic DP on ultra-long bodies
  if (a.length > 450 || b.length > 450) {
    return [
      { type: "remove", text: before },
      { type: "add", text: after },
    ];
  }

  const m = a.length;
  const n = b.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  const raw: DiffToken[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      raw.push({ type: "equal", text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      raw.push({ type: "remove", text: a[i] });
      i++;
    } else {
      raw.push({ type: "add", text: b[j] });
      j++;
    }
  }
  while (i < m) {
    raw.push({ type: "remove", text: a[i++] });
  }
  while (j < n) {
    raw.push({ type: "add", text: b[j++] });
  }

  // Merge adjacent tokens of the same type for clean rendering
  const merged: DiffToken[] = [];
  for (const tok of raw) {
    const prev = merged[merged.length - 1];
    if (prev && prev.type === tok.type) {
      prev.text += tok.text;
    } else {
      merged.push({ ...tok });
    }
  }
  return merged;
}

const BANNED_REWRITE_SLOP_RE =
  /\b(?:hope this (?:email|note|message) finds you well|i came across your website|i was browsing your site|game[- ]changer|synergy|delve into|unlock your potential|revolutionize your|circle back|touch base)\b/i;

function firstParagraph(body: string): string {
  const lines = (body ?? "").replace(/\r\n/g, "\n").split("\n");
  const greetingIdx = lines.findIndex((line) => /^\s*(?:hi|hello|hey|dear)\b/i.test(line));
  const rest = lines.slice(greetingIdx >= 0 ? greetingIdx + 1 : 0).join("\n").trim();
  return (rest.split(/\n\s*\n/)[0] ?? rest).slice(0, 400);
}

/** Append the opt-out line deterministically when the footer setting is ON:
 * relying on the model to include it held otherwise-good drafts. */
export function ensureOptOutFooter(body: string): string {
  const text = String(body ?? "").trimEnd();
  if (!text || OPTOUT_PHRASE_RE.test(text)) return text;
  const ps = "P.S. If you'd rather not hear from me again, just reply STOP to opt out.";
  // Before the sign-off: a PS after the signature makes canonical sign-off
  // enforcement duplicate the closing.
  const signOff = text.match(/\n\n(Best|Warmly|Thanks|Thank you|Regards|Kind regards|Cheers|Sincerely),?\n[^\n]{1,60}\s*$/i);
  if (signOff && signOff.index !== undefined) {
    return `${text.slice(0, signOff.index)}\n\n${ps}${text.slice(signOff.index)}`;
  }
  return `${text}\n\n${ps}`;
}

const OPTOUT_PHRASE_RE =
  /\b(?:opt[\s-]?out|unsubscribe|stop|no longer|prefer not|let me know if (?:not|you'?d rather)|say (?:no|stop)|drop me a no)\b/i;

/**
 * Deterministic verification gates enforced on every AI rewrite & manual edit.
 */
export function runDeterministicRewriteAudit(input: {
  subject: string;
  body: string;
  kind: Message["kind"];
  leadBusiness: string | null;
  leadContactName: string | null;
  senderName: string;
  senderCompany: string;
  otherLeadBusinesses?: string[];
  sampleEmails?: string[];
  includeOptOutFooter?: boolean;
  /** Knowledge base + verified lead record: claims must be traceable to it. */
  groundingText?: string;
  /** Verified mission/craft facts — appreciation must come before fault-finding. */
  appreciationHooks?: string[];
  /** The draft being replaced, so a rewrite cannot recycle its opener or subject. */
  previousSubject?: string;
  previousBody?: string;
}): {
  passed: boolean;
  noPlaceholdersOrWrongNames: boolean;
  clearCtaAndLengthFit: boolean;
  compliancePresent: boolean;
  issues: string[];
} {
  const issues: string[] = [];
  const subj = input.subject.trim();
  const body = input.body.trim();
  const combined = `${subj}\n${body}`;

  // 1. Placeholders or wrong company / invented names
  let noPlaceholdersOrWrongNames = true;
  const unresolved = findUnresolvedPlaceholders(combined);
  if (unresolved.length > 0) {
    noPlaceholdersOrWrongNames = false;
    issues.push(`Unresolved placeholder(s) remaining: ${unresolved.join(", ")}.`);
  }

  // Guard against unverified/generic bracket tokens not caught elsewhere
  if (/\[[A-Za-z][A-Za-z0-9 _/-]{1,35}\]/.test(combined)) {
    noPlaceholdersOrWrongNames = false;
    issues.push("Square-bracket placeholder left inside subject or body.");
  }

  // Placeholder stripping used to leave "Hi ," behind, which then got sent.
  if (
    /^(?:hi|hello|hey|dear)\s*[,:]\s*$/im.test(body) ||
    /^(?:hi|hello|hey|dear)\s+(?:n\/?a|unknown|info|church office|no contact name)\s*,/im.test(body)
  ) {
    noPlaceholdersOrWrongNames = false;
    issues.push('Greeting is empty or addresses an unverified name (never "Hi ,").');
  }

  // If lead had NO contact_name, reject greeting with a fabricated person name (allow Hi/Hello/Hi there/Team/Company)
  if (!input.leadContactName?.trim()) {
    const greetMatch = body.match(/^(?:hi|hello|hey|dear)\s+([A-Z][a-z]{2,20})(?:[,\s!]|$)/m);
    if (
      greetMatch?.[1] &&
      !["There", "Team", "Folks", "Everyone", "Friends"].includes(greetMatch[1]) &&
      !(input.leadBusiness && input.leadBusiness.toLowerCase().includes(greetMatch[1].toLowerCase()))
    ) {
      noPlaceholdersOrWrongNames = false;
      issues.push(
        `Greeting addresses "${greetMatch[1]}" even though this lead record has no verified contact name.`,
      );
    }
  }

  // Check if another prospect's company name accidentally leaked in
  const ownBiz = (input.leadBusiness ?? "").trim().toLowerCase();
  for (const other of input.otherLeadBusinesses ?? []) {
    const cleanOther = other.trim().toLowerCase();
    if (cleanOther.length >= 6 && cleanOther !== ownBiz && combined.toLowerCase().includes(cleanOther)) {
      noPlaceholdersOrWrongNames = false;
      issues.push(`Wrong company name "${other}" appeared in email meant for "${input.leadBusiness}".`);
    }
  }

  // Fabricated proof/metrics: a percentage or a guarantee the KB and verified
  // record never state. Caught deterministically instead of by an LLM auditor.
  const grounding = (input.groundingText ?? "").toLowerCase().replace(/\s+/g, " ");
  const claimMatches =
    body.match(/\b\d{1,3}(?:\.\d+)?\s*%[^.,;\n]{0,40}|\bguaranteed\b[^.,;\n]{0,40}/gi) ?? [];
  for (const claim of claimMatches) {
    const probe = claim.trim().toLowerCase().replace(/\s+/g, " ");
    if (probe.length < 3) continue;
    const traceable = grounding.length > 0 && grounding.includes(probe.slice(0, 24));
    if (!traceable) {
      noPlaceholdersOrWrongNames = false;
      issues.push(`Fabricated performance claim "${claim.trim()}" is not present in the knowledge base or verified research.`);
      break;
    }
  }

  // 2. Clear CTA, non-copy-paste sample check, banned slop, and length fit
  let clearCtaAndLengthFit = true;
  const words = body.split(/\s+/).filter(Boolean).length;
  if (!subj) {
    clearCtaAndLengthFit = false;
    issues.push("Missing subject line.");
  }
  if (words < 20 || words > 230) {
    clearCtaAndLengthFit = false;
    issues.push(`Body length (${words} words) is outside the crisp 20-230 word range.`);
  }
  if (BANNED_REWRITE_SLOP_RE.test(body)) {
    clearCtaAndLengthFit = false;
    issues.push("Contains generic AI opener or cliché phrasing.");
  }
  if (!body.includes("?") && !/\b(?:worth a|open to|make sense|send over|reply|let me know|happy to share)\b/i.test(body)) {
    clearCtaAndLengthFit = false;
    issues.push("Missing a clear low-friction call to action or question.");
  }

  // God-Level first line: warm appreciation before any fault-finding.
  const opener = firstParagraph(body);
  const hasHooks = (input.appreciationHooks ?? []).length > 0;
  if (hasHooks && /^\s*(?:your|the)\s+(?:site|website|page|homepage|nav|navigation|menu|design|form|booking|link)\b[^.!?]{0,90}\b(?:broken|missing|fails?|doesn'?t work|isn'?t working|404|slow|outdated|unstyled|tiny|lacks?|confus\w*)/i.test(opener)) {
    clearCtaAndLengthFit = false;
    issues.push("Opens with a fault report; lead with genuine appreciation of their work first.");
  }
  if (/\b(?:i came across your (?:website|site|page)|i saw your listing|i left a comment on your (?:post|profile)|love your brand|amazing website)\b/i.test(opener)) {
    clearCtaAndLengthFit = false;
    issues.push("Opener is a banned meta-opener or generic compliment; use a specific verified appreciation.");
  }

  // A rewrite must beat the previous draft, not reskin its opening.
  if (input.previousBody) {
    const nextWords = new Set(opener.toLowerCase().match(/[a-z][a-z0-9'-]{3,}/g) ?? []);
    const previousWords = new Set(
      firstParagraph(input.previousBody).toLowerCase().match(/[a-z][a-z0-9'-]{3,}/g) ?? [],
    );
    if (nextWords.size > 0 && previousWords.size > 0) {
      let shared = 0;
      for (const word of nextWords) if (previousWords.has(word)) shared += 1;
      const overlap = shared / nextWords.size;
      if (overlap >= 0.6) {
        clearCtaAndLengthFit = false;
        issues.push(
          `Rewrite repeats ${Math.round(overlap * 100)}% of the previous opening line; pick a fresher verified appreciation hook.`,
        );
      }
    }
    if (input.previousSubject && subj && input.previousSubject.trim().toLowerCase() === subj.toLowerCase()) {
      clearCtaAndLengthFit = false;
      issues.push("Rewrite reused the previous subject line; write a fresh subject.");
    }
  }

  // Ensure sample emails were NOT copied verbatim
  const normBody = body.toLowerCase().replace(/\s+/g, " ").trim();
  for (const sample of input.sampleEmails ?? []) {
    const normSample = sample.toLowerCase().replace(/\s+/g, " ").trim();
    if (normSample.length >= 50 && normBody.includes(normSample.slice(0, Math.min(100, normSample.length)))) {
      clearCtaAndLengthFit = false;
      issues.push("Email copied too closely from a Knowledge Base sample instead of tailoring to this lead.");
      break;
    }
  }

  // 3. Compliance & sender identity check
  let compliancePresent = true;
  if (input.includeOptOutFooter === true && input.kind !== "reply") {
    if (!OPTOUT_PHRASE_RE.test(body)) {
      compliancePresent = false;
      issues.push("Missing clear opt-out or unsubscribe line required by your footer setting.");
    }
  }
  const hasSender =
    (input.senderName && body.toLowerCase().includes(input.senderName.split(" ")[0].toLowerCase())) ||
    (input.senderCompany && body.toLowerCase().includes(input.senderCompany.toLowerCase())) ||
    /\n\s*[A-Z][a-z]{1,20}(?:\s+[A-Z][a-z]{1,20})?\s*$/.test(body);
  if (!hasSender) {
    compliancePresent = false;
    issues.push("Missing sender name/company sign-off.");
  }

  return {
    passed: noPlaceholdersOrWrongNames && clearCtaAndLengthFit && compliancePresent,
    noPlaceholdersOrWrongNames,
    clearCtaAndLengthFit,
    compliancePresent,
    issues,
  };
}

export function sanitizeRewrittenText(raw: string): string {
  return stripUnresolvedPlaceholders(raw);
}

/* ------------------------------------------------------------------ */
/* Deterministic rewrite finalizers                                    */
/* These run on every generated draft so a truncated generation, a     */
/* dangling fragment, or an I-heavy paragraph never reaches the gate.  */
/* ------------------------------------------------------------------ */

/** Words a truncated generation commonly stops on ("…one-tap layout for the"). */
const DANGLING_TAIL_WORD_RE =
  /(?:^|\s)(?:the|a|an|and|or|but|to|of|for|with|that|this|these|those|your|you|i|we|our|my|is|are|was|were|be|been|being|will|would|can|could|should|in|on|at|by|from|as|it|if|so|then|when|while|because|about|into|over|after|very|just|also|there|their|them)\s*$/i;

/**
 * Start index of a trailing signature block (blank line + up to four short
 * lines, none of which ends a sentence). Returns the body length when the tail
 * is ordinary prose, so prose is never mistaken for a signature.
 */
function signatureTailStart(body: string): number {
  const match = body.match(/\n\n([^\n]{1,90}(?:\n[^\n]{1,90}){0,3})\s*$/);
  if (!match || match.index === undefined) return body.length;
  const lines = (match[1] ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0 || lines.length > 4) return body.length;
  if (lines.some((line) => /[.!?]["')\]]?$/.test(line))) return body.length;
  if (lines.join(" ").split(/\s+/).filter(Boolean).length > 14) return body.length;
  return match.index;
}

/**
 * Remove a truncated tail: cut an unfinished final sentence back to the last
 * completed one, then drop a dangling word like "the". Prose only — a signature
 * block is preserved untouched.
 */
export function stripTruncatedRewriteTail(body: string): string {
  const source = String(body ?? "").replace(/\r\n/g, "\n").trimEnd();
  if (!source.trim()) return source;

  const sigStart = signatureTailStart(source);
  const signature = source.slice(sigStart);
  let prose = source.slice(0, sigStart).trimEnd();
  if (!prose.trim()) return source;

  if (!/[.!?]["')\]]?$/.test(prose)) {
    // The previous complete sentence may end at a space OR at a line break.
    let lastStop = -1;
    for (const match of prose.matchAll(/[.!?](?=\s|$)/g)) {
      lastStop = match.index ?? lastStop;
    }
    if (lastStop > 0) {
      const candidate = prose.slice(0, lastStop + 1).trimEnd();
      if (candidate.split(/\s+/).filter(Boolean).length >= 20) prose = candidate;
    }
  }

  // Remove dangling connectors until the tail ends on a real word.
  let previous = "";
  while (prose !== previous) {
    previous = prose;
    prose = prose
      .replace(DANGLING_TAIL_WORD_RE, "")
      .replace(/[,;:\-\u2013\u2014\s]+$/g, "")
      .trimEnd();
  }
  if (prose && !/[.!?]["')\]]?$/.test(prose)) prose = `${prose}.`;

  return `${prose}${signature}`;
}

/** Self-centered filler sentences that only inflate the I/my/we count. */
const SELF_CENTERED_FILLER_RE =
  /^(?:(?:i|we)\s+(?:just\s+|really\s+|actually\s+)?(?:wanted to|thought i'?d|figured i'?d|was going to|am reaching out|'m reaching out|hope(?:d)?(?: this| you)|have been|'ve been)|(?:i|we)\s+decided to)\b[^.!?]*[.!?]/i;

function pronounCounts(text: string): { i: number; you: number } {
  return {
    i: (text.match(/\b(?:i|me|my|we|our|us)\b/gi) ?? []).length,
    you: (text.match(/\b(?:you|your|yours|you're|youre)\b/gi) ?? []).length,
  };
}

/**
 * Keep the draft prospect-first: drop self-centered filler, and while the
 * I/we count still leads, drop the shortest sender-only sentences (never a
 * question, never the greeting, never a sentence about the prospect).
 */
export function balanceRewritePronouns(body: string): string {
  const source = String(body ?? "").replace(/\r\n/g, "\n").trimEnd();
  if (!source.trim()) return source;
  const blocks = source.split(/\n\s*\n/);
  const greetingIdx = /^\s*(?:hi|hello|hey|dear|good morning|good afternoon)\b/i.test(blocks[0] ?? "")
    ? 0
    : -1;

  const paragraphs = blocks.map((block, index) => {
    if (index === greetingIdx) return block;
    const sentences = block.split(/(?<=[.!?])\s+/).filter(Boolean);
    const kept = sentences.filter((sentence) => !SELF_CENTERED_FILLER_RE.test(sentence.trim()));
    return (kept.length > 0 ? kept : sentences).join(" ");
  });

  let next = paragraphs.join("\n\n");
  let ratio = pronounCounts(next);
  let guard = 0;
  while (ratio.i > 0 && ratio.i >= ratio.you && guard < 6) {
    guard += 1;
    let removed = false;
    for (let blockIdx = paragraphs.length - 1; blockIdx >= 0 && !removed; blockIdx -= 1) {
      if (blockIdx === greetingIdx) continue;
      const sentences = paragraphs[blockIdx]!.split(/(?<=[.!?])\s+/).filter(Boolean);
      if (sentences.length < 2) continue;
      let targetIdx = -1;
      for (let idx = 0; idx < sentences.length; idx += 1) {
        const counts = pronounCounts(sentences[idx]!);
        const words = sentences[idx]!.split(/\s+/).filter(Boolean).length;
        if (counts.i > 0 && counts.you === 0 && words <= 16 && !/\?/.test(sentences[idx]!)) {
          targetIdx = idx;
          break;
        }
      }
      if (targetIdx < 0) continue;
      sentences.splice(targetIdx, 1);
      paragraphs[blockIdx] = sentences.join(" ");
      next = paragraphs.join("\n\n");
      const remainingWords = next.split(/\s+/).filter(Boolean).length;
      if (remainingWords < 55) {
        // Never trim the email below a sendable length.
        paragraphs[blockIdx] = sentences.join(" ");
        return next;
      }
      ratio = pronounCounts(next);
      removed = true;
    }
    if (!removed) break;
  }

  return next;
}

/**
 * Keep Touch 1 inside the 130-word hard maximum by dropping whole sentences
 * from the longest body paragraph. The greeting, the closing and the ask stay.
 */
export function enforceRewriteLength(body: string, maxWords = 130): string {
  const source = String(body ?? "").replace(/\r\n/g, "\n").trimEnd();
  const count = (text: string) => text.split(/\s+/).filter(Boolean).length;
  if (count(source) <= maxWords) return source;
  const blocks = source.split(/\n\s*\n/);
  if (blocks.length < 3) return source;
  const isGreeting = /^\s*(?:hi|hello|hey|dear|good morning|good afternoon)\b/i.test(blocks[0] ?? "");
  const start = isGreeting ? 1 : 0;
  const end = blocks.length - 2; // keep the final block (ask + closing)
  for (let pass = 0; pass < 40 && count(blocks.join("\n\n")) > maxWords; pass += 1) {
    let bestIdx = -1;
    let bestWords = 0;
    for (let idx = start; idx <= end; idx += 1) {
      const blockSentences = (blocks[idx] ?? "").split(/(?<=[.!?])\s+/).filter(Boolean);
      // Never dismantle the ask: a block needs at least two sentences to give one up.
      if (blockSentences.length < 2) continue;
      const words = count(blocks[idx] ?? "");
      if (words > bestWords) {
        bestWords = words;
        bestIdx = idx;
      }
    }
    if (bestIdx < 0) break;
    const sentences = (blocks[bestIdx] ?? "").split(/(?<=[.!?])\s+/).filter(Boolean);
    sentences.pop();
    blocks[bestIdx] = sentences.join(" ");
  }
  return blocks.join("\n\n");
}

export function rewriteStatusLabel(status: RewriteItemStatus): string {
  switch (status) {
    case "pending":
      return "Pending";
    case "rewritten":
      return "Ready";
    case "accepted":
      return "Saved";
    case "held_by_gatekeeper":
    case "needs_attention":
      return "Sent to Gatekeeper";
    case "skipped":
      return "Skipped";
    case "system_retry":
      return "System / Retry";
    case "rejected":
      return "Rejected";
    case "failed":
      return "Failed";
  }
}

export function rewriteStatusTone(
  status: RewriteItemStatus,
): "ok" | "warn" | "bad" | "info" | undefined {
  switch (status) {
    case "rewritten":
      return "ok";
    case "accepted":
      return "info";
    case "held_by_gatekeeper":
    case "needs_attention":
    case "system_retry":
      return "warn";
    case "skipped":
      return undefined;
    case "failed":
    case "rejected":
      return "bad";
    default:
      return undefined;
  }
}

export function filterReviewableMessageIds(
  messages: Array<Pick<Message, "id" | "kind" | "status"> & { step?: number | null; parent_message_id?: string | null }>,
  scope: RewriteScope,
  selectedIds: string[],
): string[] {
  const reviewable = messages.filter(
    (m) => isInitialOutreachMessage(m) && m.status !== "sent" && m.status !== "sending",
  );
  if (scope === "selected") {
    const chosen = new Set(selectedIds);
    return reviewable.filter((m) => chosen.has(m.id)).map((m) => m.id);
  }
  if (scope === "unapproved") {
    return reviewable
      .filter((m) => m.status !== "approved")
      .map((m) => m.id);
  }
  return reviewable.map((m) => m.id);
}

export interface RewriteLeadBlockerInput {
  email?: string | null;
  status?: string | null;
  do_not_contact?: boolean | null;
  /** Explicit verification failure blocks ready; unknown (null) does not. */
  email_verified?: boolean | null;
  score?: number | null;
  score_reason?: {
    category?: string | null;
    tier?: string | null;
    disqualify_reason?: string | null;
    disqualification_reason?: string | null;
  } | null;
}

const REWRITE_EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * The one contact-blocker rule for Rewrite Studio, mirroring the promote
 * path (lib/promote-server.ts) so the Studio can never label an email
 * "Ready to approve" that scheduling will refuse. Disqualified/converted/
 * stopped contacts are blocked here exactly as they are at promote time;
 * rewriting copy cannot clear any of these.
 */
export function rewriteContactBlocker(lead: RewriteLeadBlockerInput | null | undefined): string | null {
  if (!lead) return "Missing prospect record";
  const status = String(lead.status ?? "").toLowerCase();
  if (status === "replied") return "Contact already replied";
  if (
    status === "suppressed" ||
    status === "opted_out" ||
    status === "unsubscribed" ||
    status === "do_not_contact" ||
    lead.do_not_contact === true
  ) {
    return "Contact opted out";
  }
  if (status === "disqualified") {
    const detail: string[] = [];
    if (typeof lead.score === "number") detail.push(`score ${lead.score}/100`);
    const category = lead.score_reason?.category;
    if (category) detail.push(String(category).replace(/_/g, " "));
    const reason = lead.score_reason?.disqualification_reason || lead.score_reason?.disqualify_reason;
    if (reason) detail.push(String(reason));
    return detail.length
      ? `Contact is disqualified (${detail.join(" · ")})`
      : "Contact is disqualified";
  }
  if (status === "converted") return "Contact is converted";
  if (status === "stopped") return "Contact is stopped";
  const email = (lead.email ?? "").trim();
  if (!email) return "Missing email address";
  if (!REWRITE_EMAIL_SHAPE.test(email)) return "Invalid email address";
  if (lead.email_verified === false) {
    return "Recipient email could not be verified — find a real email on their website or online before approving";
  }
  if (status === "bounced") return "Email previously bounced";
  return null;
}

/**
 * A Studio item counts as ready only when rewritten, not contact-blocked,
 * and not Gatekeeper-held/blocked. Studio-ready must never contradict a
 * held verdict in Email Review.
 */
export function isRewriteItemReady(item: {
  status: RewriteItemStatus;
  contactBlocker?: string | null;
  gatekeeperStatus?: string | null;
}): boolean {
  if (item.status !== "rewritten" || item.contactBlocker) return false;
  return item.gatekeeperStatus !== "held" && item.gatekeeperStatus !== "blocked";
}

export function rewriteItemBlocker(item: {
  contactBlocker?: string | null;
  gatekeeperStatus?: string | null;
  gatekeeperReason?: string | null;
}): string | null {
  if (item.contactBlocker) return item.contactBlocker;
  if (item.gatekeeperStatus === "held" || item.gatekeeperStatus === "blocked") {
    return item.gatekeeperReason || `Held by the Gatekeeper (${item.gatekeeperStatus})`;
  }
  return null;
}

export interface StudioRowState {
  /** Why this row cannot be approved/scheduled, or null. */
  blocker: string | null;
  blocked: boolean;
  /** Rewritten and not blocked: counts as Ready and can schedule/save. */
  ready: boolean;
  /** Ready, or already saved as a draft and not blocked. */
  actionable: boolean;
}

/**
 * The single ready/blocked derivation for a Studio row. Counts, filters,
 * ready-id lists, badges and action buttons all read this, so a
 * Gatekeeper-held or contact-blocked row can never be "Ready" in one
 * place and "Blocked" in another.
 */
export function deriveStudioRowState(item: {
  status: RewriteItemStatus;
  contactBlocker?: string | null;
  gatekeeperStatus?: string | null;
  gatekeeperReason?: string | null;
  /** Local promotion hold, when the server has not refreshed the row yet. */
  promoteHold?: string | null;
}): StudioRowState {
  const blocker =
    rewriteItemBlocker(item) ??
    item.promoteHold ??
    (item.status === "held_by_gatekeeper"
      ? item.gatekeeperReason || "Held by the Gatekeeper"
      : null);
  const blocked = Boolean(blocker) && item.status !== "accepted";
  const ready =
    !blocked &&
    isRewriteItemReady({
      status: item.status,
      contactBlocker: blocker,
      gatekeeperStatus: item.gatekeeperStatus,
    });
  return {
    blocker: blocked ? blocker : null,
    blocked,
    ready,
    actionable: ready || (item.status === "accepted" && !blocker),
  };
}

/** Selections for rows that no longer exist are ghosts: drop them. */
export function pruneGhostSelections(
  selectedIds: string[],
  existingIds: Iterable<string>,
): string[] {
  const existing = new Set(existingIds);
  return selectedIds.filter((id) => existing.has(id));
}

export interface RewriteStudioCounts {
  ready: number;
  pending: number;
  retry: number;
  saved: number;
  skipped: number;
  blocked: number;
  total: number;
}

/**
 * One bucket per row, so the Studio counts always add up to the queue
 * total. Contact-blocked rows are their own bucket — never ready, never
 * pending — whatever their rewrite status.
 */
export function countRewriteStudioItems(
  items: Array<{
    status: RewriteItemStatus;
    contactBlocker?: string | null;
    gatekeeperStatus?: string | null;
    gatekeeperReason?: string | null;
    promoteHold?: string | null;
  }>,
): RewriteStudioCounts {
  const counts: RewriteStudioCounts = {
    ready: 0, pending: 0, retry: 0, saved: 0, skipped: 0, blocked: 0, total: items.length,
  };
  for (const item of items) {
    const state = deriveStudioRowState(item);
    if (state.blocked) {
      counts.blocked += 1;
    } else if (state.ready) counts.ready += 1;
    else if (item.status === "accepted") counts.saved += 1;
    else if (item.status === "skipped") counts.skipped += 1;
    else if (item.status === "pending") counts.pending += 1;
    else counts.retry += 1;
  }
  return counts;
}

export interface RewriteJobOutcome {
  /** Terminal job state derived from the job's own item outcomes. */
  status: "succeeded" | "completed_with_errors" | "failed";
  total: number;
  rewritten: number;
  accepted: number;
  skipped: number;
  needsAttention: number;
  held: number;
  failed: number;
  systemRetry: number;
  /** Targets never attempted (circuit breaker, missing workspace item...). */
  notAttempted: number;
  /** One honest line, safe to show as the job's error/summary message. */
  summary: string;
}

/**
 * Derive a bulk rewrite job's terminal state and counts from ONLY that
 * job's target items — never the whole workspace, which may hold other
 * jobs' items. A job where every item failed is `failed`, a mix is
 * `completed_with_errors`, and `succeeded` requires every target to have
 * been rewritten/accepted/skipped with nothing left over.
 */
export function deriveRewriteJobOutcome(
  itemsByMessageId: Record<string, { status: RewriteItemStatus } | undefined>,
  targetIds: readonly string[],
  opts?: { stoppedReason?: string | null },
): RewriteJobOutcome {
  const uniqueTargets = Array.from(new Set(targetIds.filter(Boolean)));
  const counts = {
    total: uniqueTargets.length,
    rewritten: 0,
    accepted: 0,
    skipped: 0,
    needsAttention: 0,
    held: 0,
    failed: 0,
    systemRetry: 0,
    notAttempted: 0,
  };
  for (const id of uniqueTargets) {
    const status = itemsByMessageId[id]?.status;
    switch (status) {
      case "rewritten": counts.rewritten += 1; break;
      case "accepted": counts.accepted += 1; break;
      case "skipped": counts.skipped += 1; break;
      case "needs_attention": counts.needsAttention += 1; break;
      case "held_by_gatekeeper": counts.held += 1; break;
      case "failed":
      case "rejected": counts.failed += 1; break;
      case "system_retry": counts.systemRetry += 1; break;
      case "pending":
      case undefined: counts.notAttempted += 1; break;
      default: counts.failed += 1; break;
    }
  }

  const done = counts.rewritten + counts.accepted;
  const errors =
    counts.failed + counts.systemRetry + counts.needsAttention + counts.held + counts.notAttempted;
  const status: RewriteJobOutcome["status"] =
    errors === 0
      ? "succeeded"
      : done === 0 && counts.failed + counts.systemRetry > 0
        ? "failed"
        : "completed_with_errors";

  const parts = [`${done} of ${counts.total} rewritten`];
  if (counts.skipped > 0) parts.push(`${counts.skipped} skipped`);
  if (counts.failed > 0) parts.push(`${counts.failed} failed`);
  if (counts.systemRetry > 0) parts.push(`${counts.systemRetry} need retry`);
  if (counts.needsAttention > 0) parts.push(`${counts.needsAttention} need attention`);
  if (counts.held > 0) parts.push(`${counts.held} held`);
  if (counts.notAttempted > 0) parts.push(`${counts.notAttempted} not attempted`);
  const summary = opts?.stoppedReason
    ? `${parts.join(" · ")} — stopped: ${opts.stoppedReason}`
    : parts.join(" · ");

  return { status, ...counts, summary };
}
