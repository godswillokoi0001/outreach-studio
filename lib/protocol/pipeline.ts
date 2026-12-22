/**
 * The one non-bypassable outreach protocol.
 *
 * Compose, Rewrite, Refine, Rewrite Studio, Autopilot, Gatekeeper, Schedule and
 * Send all produce or verify a `ProtocolReceipt` from this module. The five
 * stages are deterministic wherever they can be; the AI only ever *writes* a
 * candidate, never decides whether it is compliant.
 *
 * Nothing here talks to the network, the database or a model, so it can run
 * identically in the browser gate, the server route, the scheduler and a test.
 */

import {
  describeGreetingProblem,
  evaluateGreetingName,
  isTeamGreetingName,
  safeGreeting,
} from "../contact-name";
import { formatOutboundEmailMime, hasRawMarkdownLink } from "../email-mime";
import {
  countClosingSalutations,
  enforceSingleCanonicalSignOff,
  hasSenderContext,
  normalizeRuleText,
  validateAndNormalizeSubject,
  validateOutreachCopy,
  type OutreachRuleViolation,
} from "../outreach-rules";

/* ------------------------------------------------------------------ */
/* Types                                                              */
/* ------------------------------------------------------------------ */

export type ProtocolIntent = "draft" | "rewrite" | "refine" | "approve" | "schedule" | "send";
export type ProtocolFixability = "auto_fixable" | "human_only_blocker";

export type ProtocolStageId = 1 | 2 | 3 | 4 | 5;

export interface ProtocolStage {
  stage: ProtocolStageId;
  name: string;
  passed: boolean;
  /** Plain-English reasons, empty when the stage passed. */
  reasons: string[];
  /** True when Stage 4 changed the copy deterministically (sign-off/links). */
  remedied?: boolean;
}

export interface ProtocolReceipt {
  receiptId: string;
  messageId: string;
  intent: ProtocolIntent;
  issuedAt: string;
  /** A receipt is only valid for a short window; sends re-run the protocol. */
  expiresAt: string;
  stages: ProtocolStage[];
  passed: boolean;
  /** The exact copy Stage 4 approved; this is what may be saved or sent. */
  subject: string;
  body: string;
  fixability: ProtocolFixability;
  /** Digest of the approved copy, so a stale receipt cannot be replayed. */
  digest: string;
}

export interface ProtocolLeadEvidence {
  sourceUrl: string;
  quote?: string;
}

export interface ProtocolLead {
  id?: string;
  business?: string | null;
  website?: string | null;
  email?: string | null;
  contact_name?: string | null;
  role?: string | null;
  contact_name_verified?: boolean | null;
  contact_name_evidence?: ProtocolLeadEvidence | null;
  status?: string | null;
  research?: {
    summary?: string;
    research_status?: string;
    website_status?: string;
    website_facts?: string[];
    appreciation_hooks?: string[];
    verified_site_issues?: {
      issue?: string;
      proof?: string;
      severity?: "major" | "minor";
      source_url?: string;
    }[];
    audit_evidence?: { issue?: string; proof?: string }[];
    needs_manual_research?: boolean;
    manual_research_reason?: string;
  } | null;
}

export interface ProtocolMessage {
  id: string;
  subject: string;
  body: string;
  kind: "initial" | "followup" | "reply";
  /** Current stored status, when known. */
  status?: string;
}

export interface ProtocolInput {
  message: ProtocolMessage;
  lead: ProtocolLead | null;
  senderName: string;
  senderCompany?: string | null;
  senderRole?: string | null;
  intent?: ProtocolIntent;
  /** True for cron/autopilot/server work that has no human in the loop. */
  background?: boolean;
  /** Set only by an authorized, user-launched Autopilot mission. */
  missionAuthorized?: boolean;
  /** Passed for bulk actions so an empty scope can never approve "everything". */
  explicitIds?: string[];
  allowCallAsk?: boolean;
  nowMs?: number;
}

/** A user-facing refusal that maps to HTTP 400. */
export class ProtocolViolation extends Error {
  readonly status = 400;
  readonly code = "protocol_violation";
  constructor(message: string) {
    super(message);
    this.name = "ProtocolViolation";
  }
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                      */
/* ------------------------------------------------------------------ */

const STOPPED_STATUSES = new Set([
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

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const PLACEHOLDER_RE =
  /\{\{[^{}\n]{0,80}\}\}|\[(?:first|last|full|your|company|business|name|role|title|city|service|prospect)[^\]\n]{0,24}\]|\b(?:n\/a|undefined|null)\b/i;

const META_OPENER_RE =
  /\b(?:i came across|wanted to reach out|hope this finds you well|i saw your listing|i was browsing your|checking out your (?:site|website)|i stumbled (?:up)?on)\b/i;

const FLAW_FIRST_RE =
  /^your\s+(?:website|site|page|homepage|nav|navigation|menu|form|booking|checkout|link|footer)\b[^.!?]{0,80}\b(?:is|has|looks|lacks|missing|doesn't|does not|broken|broken|fails?|slow|outdated)\b/i;

const RAW_MARKDOWN_LINK_RE = /\[[^\]\n]{1,160}\]\((?:https?:\/\/|mailto:|tel:)[^\s)]*\)/i;

const VISITOR_SLOGAN_RE =
  /\b(?:you are welcome here|you'?re welcome here|all are welcome|come as you are|join us (?:this|every|each|for|on)|we invite you to|welcome home|plan your visit|visit us (?:this|every)|sunday worship)\b/i;

export function isVisitorSlogan(text: string | null | undefined): boolean {
  return VISITOR_SLOGAN_RE.test(normalizeRuleText(text ?? ""));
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

function hash(value: string): string {
  let h = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    h ^= value.charCodeAt(index);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

let receiptCounter = 0;

function newReceiptId(nowMs: number): string {
  receiptCounter += 1;
  return `rcpt_${nowMs.toString(36)}_${receiptCounter.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/* ------------------------------------------------------------------ */
/* Scoping guard (Stage 5, callable from routes before any write)      */
/* ------------------------------------------------------------------ */

/**
 * Bulk approve/schedule endpoints must reject empty or missing ids with a 400.
 * Every caller uses this, so "approve everything" can never be expressed by
 * omitting a field.
 */
export function scopeIds(ids: unknown, action = "approve"): string[] {
  const list = Array.isArray(ids)
    ? Array.from(new Set(ids.map((id) => String(id ?? "").trim()).filter(Boolean)))
    : [];
  if (list.length === 0) {
    throw new ProtocolViolation(`Select at least one email to ${action}.`);
  }
  return list;
}

/* ------------------------------------------------------------------ */
/* Stage 1 — Contact, entity & salutation                              */
/* ------------------------------------------------------------------ */

function greetingNameOf(body: string): string | null {
  const match = normalizeRuleText(body).match(
    /^\s*(?:hi|hello|hey|dear|good morning|good afternoon)\s+([^,\n!]{1,60})[,!]/i,
  );
  const name = (match?.[1] ?? "").trim();
  return name || null;
}

/** Evidence only counts when it lives on the prospect's own domain. */
export function evidenceIsOnOwnDomain(lead: ProtocolLead | null): boolean {
  const evidence = lead?.contact_name_evidence;
  if (!evidence?.sourceUrl || !String(evidence.quote ?? "").trim()) return false;
  const source = hostOf(evidence.sourceUrl);
  const own = hostOf(lead?.website);
  if (!source) return false;
  if (/yelp\.|mapquest\.|bbb\.org|yellowpages\.|manta\.|chamberofcommerce\.|facebook\.|linkedin\.|instagram\.|twitter\.|x\.com|google\./i.test(source)) {
    return false;
  }
  return Boolean(own) && source === own;
}

const GREETING_LINE_RE = /^\s*(?:hi|hello|hey|dear|good morning|good afternoon)[^,\n!]{0,60}[,!]/i;

function stage1(input: ProtocolInput): { stage: ProtocolStage; body: string } {
  const reasons: string[] = [];
  let body = normalizeRuleText(input.message.body);
  let remedied = false;
  const lead = input.lead;
  const email = String(lead?.email ?? "").trim();
  const status = String(lead?.status ?? "").toLowerCase();
  // A manual refine edits a message that already passed contact checks when it
  // was drafted or approved; the send guard re-checks contact live.
  const requiresContact = input.intent !== "refine";

  if (requiresContact) {
    if (!lead) {
      reasons.push("This email has no linked prospect record, so no fact can be verified.");
    } else {
      if (!EMAIL_RE.test(email)) {
        reasons.push("This prospect has no valid recipient email address.");
      }
      if (STOPPED_STATUSES.has(status)) {
        reasons.push(`This contact is marked "${status.replace(/_/g, " ")}", so it cannot be emailed again.`);
      }
    }
  }

  const greetingName = greetingNameOf(body);
  const generic = !greetingName || /^(?:there|team|all|friends|again)$/i.test(greetingName) || isTeamGreetingName(greetingName, { website: lead?.website, email: lead?.email });

  if (greetingName && !generic) {
    const verdict = evaluateGreetingName({
      greetingName,
      contactName: lead?.contact_name ?? null,
      companyName: lead?.business ?? null,
      role: lead?.role ?? null,
      verified: lead?.contact_name_verified === true,
      website: lead?.website ?? null,
      email: lead?.email ?? null,
    });
    if (!verdict.ok) {
      // Polluted scraped text is a hard Stage 1 failure, but the receipt still
      // carries the safe greeting so the 1-click fix can pass on re-check.
      const replacement = lead?.contact_name_verified === true
        ? safeGreeting({
            contactName: lead?.contact_name ?? null,
            companyName: lead?.business ?? null,
            role: lead?.role ?? null,
            verified: true,
            website: lead?.website ?? null,
            email: lead?.email ?? null,
          })
        : "Hello team,";
      reasons.push(`${describeGreetingProblem(verdict, greetingName)} Use "${replacement}".`);
      body = body.replace(GREETING_LINE_RE, replacement);
      remedied = true;
    } else if (lead?.contact_name_verified !== true) {
      // Unverified names are downgraded deterministically to Hello team
      // before the copy is ever judged; no AI is needed. A verified contact
      // greeting is left alone here (Gatekeeper evidence checks still apply).
      body = body.replace(GREETING_LINE_RE, "Hello team,");
      remedied = true;
    }
  }

  return {
    stage: {
      stage: 1,
      name: "Contact, entity & salutation",
      passed: reasons.length === 0,
      reasons,
      ...(remedied ? { remedied } : {}),
    },
    body,
  };
}

/* ------------------------------------------------------------------ */
/* Stage 2 — Research integrity                                        */
/* ------------------------------------------------------------------ */

export interface WriterResearch {
  hooks: string[];
  issues: { issue: string; proof: string; severity: "major" | "minor" }[];
  needsManualResearch: boolean;
  reasons: string[];
}

/**
 * The only research a writer may ever see: slogans and evidence-free claims
 * removed. A hook with no proof is not a fact, it is a guess.
 */
export function sanitizeResearchForWriter(research: ProtocolLead["research"]): WriterResearch {
  const reasons: string[] = [];
  const hooks = (research?.appreciation_hooks ?? [])
    .map((hook) => String(hook ?? "").trim())
    .filter((hook) => {
      if (!hook) return false;
      if (isVisitorSlogan(hook)) {
        reasons.push(`Dropped the visitor slogan "${hook.slice(0, 60)}" from the appreciation hooks.`);
        return false;
      }
      if (/\b(?:privacy policy|cookie policy|terms of service|gdpr|sitemap)\b/i.test(hook)) {
        reasons.push("Dropped a policy-page quote from the appreciation hooks.");
        return false;
      }
      return true;
    });

  const issues = (research?.verified_site_issues ?? [])
    .map((issue) => ({
      issue: String(issue?.issue ?? "").trim(),
      proof: String(issue?.proof ?? "").trim(),
      severity: issue?.severity === "minor" ? ("minor" as const) : ("major" as const),
    }))
    .filter((issue) => {
      if (!issue.issue) return false;
      if (!issue.proof) {
        reasons.push(`Dropped the unproven claim "${issue.issue.slice(0, 60)}".`);
        return false;
      }
      return true;
    });

  const needsManualResearch = research?.needs_manual_research === true || (hooks.length === 0 && issues.length === 0);
  if (research?.needs_manual_research) {
    reasons.push(
      research.manual_research_reason?.trim() ||
        "No verified fact exists for this prospect yet, so no email may be written.",
    );
  } else if (needsManualResearch) {
    reasons.push("No verified appreciation hook or site issue exists, so any personal detail would be invented.");
  }

  return { hooks, issues, needsManualResearch, reasons };
}

function stage2(input: ProtocolInput): ProtocolStage {
  // Replies, same-thread follow-ups, and explicit manual refinements are not
  // cold Touch 1 outreach: their context comes from the thread, and the send
  // guard still blocks any stopped contact.
  if (input.message.kind === "reply" || input.message.kind === "followup" || input.intent === "refine") {
    return { stage: 2, name: "Research integrity", passed: true, reasons: [] };
  }
  const research = input.lead?.research ?? null;
  // Approval and send judge an existing copy: with no research record there is
  // no stored fact to falsify, and the copy's own claims are still judged by
  // Stage 3. Drafting and rewriting are refused without a research record.
  if (!research && (input.intent === "approve" || input.intent === "send")) {
    return { stage: 2, name: "Research integrity", passed: true, reasons: [] };
  }
  const sanitized = sanitizeResearchForWriter(research);
  const reasons: string[] = [];
  // An explicitly limited record (site unreachable / no public site) is a valid
  // honest-observation-only path: the prompt forbids inventing site flaws and
  // the copy is still judged by Stage 3. Only an explicit manual-research flag
  // or a completely missing record refuses the draft.
  const honestLimitedRecord =
    research?.research_status === "limited_public_info" && research?.needs_manual_research !== true;
  if (!research) {
    reasons.push("No research record is stored for this prospect, so no claim can be verified.");
  } else if (sanitized.needsManualResearch && !honestLimitedRecord) {
    reasons.push(...sanitized.reasons);
  }
  return {
    stage: 2,
    name: "Research integrity",
    passed: reasons.length === 0,
    reasons,
  };
}

/* ------------------------------------------------------------------ */
/* Stage 3 — Copywriting & Master Knowledge                            */
/* ------------------------------------------------------------------ */

function siteCopyOf(lead: ProtocolLead | null): string {
  const facts = lead?.research?.website_facts ?? [];
  return facts
    .filter((fact) => /^(?:meta description|main heading|homepage headline)\s*:/i.test(String(fact ?? "")))
    .map((fact) => String(fact).replace(/^[^:]+:\s*/, ""))
    .join(" ")
    .trim();
}

export function deterministicCopyViolations(input: ProtocolInput): OutreachRuleViolation[] {
  return validateOutreachCopy({
    body: input.message.body,
    kind: input.message.kind,
    leadCompany: input.lead?.business ?? null,
    leadSiteText: siteCopyOf(input.lead),
    allowCallAsk: input.allowCallAsk,
  });
}

function stage3(input: ProtocolInput): ProtocolStage {
  const body = normalizeRuleText(input.message.body);
  const reasons: string[] = [];

  const placeholder = body.match(PLACEHOLDER_RE);
  if (placeholder) reasons.push(`Unresolved placeholder left in the copy: "${placeholder[0]}".`);

  for (const violation of deterministicCopyViolations(input)) {
    reasons.push(violation.reason);
  }

  const opening = body.replace(/^\s*(?:hi|hello|hey|dear)[^,\n]{0,40}[,!]\s*/i, "").split(/\n\s*\n/)[0] ?? "";
  if (META_OPENER_RE.test(opening)) {
    reasons.push("Sentence 1 is a meta opener (\"I came across…\", \"wanted to reach out\") instead of something real.");
  }
  if (FLAW_FIRST_RE.test(opening)) {
    reasons.push("Sentence 1 opens on a website flaw; warm, specific appreciation must come first.");
  }

  // Stage 3 is also where the approved Touch 1 CTA is protected: a free look,
  // preview or mockup with a brief sender line is valid, never "premature".
  if (
    /\b(?:mock ?up|preview|concept|free look|homepage idea)\b/i.test(body) &&
    !hasSenderContext(body) &&
    (deterministicCopyViolations(input).length > 0 || !input.lead?.research?.appreciation_hooks?.length)
  ) {
    reasons.push("The mockup/preview offer arrives with no brief line about who is sending it.");
  }

  return {
    stage: 3,
    name: "Copywriting & Master Knowledge",
    passed: reasons.length === 0,
    reasons: Array.from(new Set(reasons)),
  };
}

/* ------------------------------------------------------------------ */
/* Stage 4 — Formatting, links & sign-off (always deterministic)       */
/* ------------------------------------------------------------------ */

function stage4(input: ProtocolInput, body: string, subject: string): { stage: ProtocolStage; body: string; subject: string } {
  const reasons: string[] = [];
  const sender = String(input.senderName ?? "").trim();

  const canonical = enforceSingleCanonicalSignOff(body, sender, {
    company: input.senderCompany ?? "",
    role: input.senderRole ?? "",
  });
  let finalSubject = subject;
  const isThreadReplySubject =
    input.message.kind === "followup" &&
    /^re:\s+\S/i.test(subject) &&
    !/verified\s+google\s+listing|google\s+listing|unnamed\s+prospect/i.test(subject);
  const subjectCheck = validateAndNormalizeSubject(subject, {
    companyName: input.lead?.business,
    contactName: input.lead?.contact_name,
    kind: input.message.kind,
  });
  if (isThreadReplySubject) {
    finalSubject = subject.trim();
  } else if (subjectCheck.onlyCaseFixed && subjectCheck.normalizedSubject) {
    finalSubject = subjectCheck.normalizedSubject;
  } else if (subjectCheck.soundsGenerated) {
    reasons.push(`subject_sounds_generated: ${subjectCheck.reasons[0] ?? "Write a short, natural human subject line."}`);
  }
  const remedied = canonical !== body || finalSubject !== subject;
  const finalBody = canonical;

  if (countClosingSalutations(finalBody) > 1) {
    reasons.push("The email still carries more than one closing sign-off after formatting.");
  }
  if (!finalBody.trim() || !finalSubject.trim()) {
    reasons.push("The email is missing a subject or a body.");
  }
  if (RAW_MARKDOWN_LINK_RE.test(finalSubject)) {
    reasons.push("The subject line contains raw Markdown link syntax.");
  }

  // Prove the MIME builder really renders a single anchor and no literal
  // brackets; a body-level `[Label](url)` is repaired here, not sent raw.
  if (RAW_MARKDOWN_LINK_RE.test(finalBody)) {
    const raw = formatOutboundEmailMime({
      to: input.lead?.email ?? "prospect@example.com",
      from: "sender@example.com",
      fromName: sender || "Sender",
      subject: finalSubject,
      body: finalBody,
      rfcMessageId: `<protocol.${hash(finalBody)}@example.com>`,
    });
    if (hasRawMarkdownLink(raw)) {
      reasons.push("A Markdown link would reach the inbox as literal brackets instead of a clickable hyperlink.");
    }
  }

  const stage: ProtocolStage = {
    stage: 4,
    name: "Formatting, links & sign-off",
    passed: reasons.length === 0,
    reasons,
    remedied,
  };
  return { stage, body: finalBody, subject: finalSubject };
}

/* ------------------------------------------------------------------ */
/* Stage 5 — Approval lock                                             */
/* ------------------------------------------------------------------ */

const SENDABLE_PREDECESSOR_STATUSES = new Set([
  "",
  "rewritten",
  "pending_approval",
  "approved",
  "scheduled",
  "sending",
]);

function stage5(input: ProtocolInput): ProtocolStage {
  const reasons: string[] = [];
  const id = String(input.message.id ?? "").trim();
  if (!id) reasons.push("This email has no message id, so its approval cannot be traced.");
  if (Array.isArray(input.explicitIds) && input.explicitIds.length === 0) {
    reasons.push("No emails were selected. Bulk approval and scheduling need explicit ids.");
  }
  if (input.background === true && input.missionAuthorized !== true) {
    reasons.push("A background job may only approve inside an authorized Autopilot mission.");
  }
  const status = String(input.message.status ?? "").toLowerCase();
  if (!SENDABLE_PREDECESSOR_STATUSES.has(status)) {
    reasons.push(`An email with status "${status}" cannot be approved or sent again.`);
  }
  return {
    stage: 5,
    name: "Approval lock",
    passed: reasons.length === 0,
    reasons,
  };
}

/* ------------------------------------------------------------------ */
/* The pipeline                                                       */
/* ------------------------------------------------------------------ */

function fixabilityOf(input: ProtocolInput, stages: ProtocolStage[]): ProtocolFixability {
  const stageOne = stages[0];
  const lead = input.lead;
  const emailValid = EMAIL_RE.test(String(lead?.email ?? "").trim());
  const stopped = STOPPED_STATUSES.has(String(lead?.status ?? "").toLowerCase());
  const deadSite =
    !lead?.research &&
    (!lead?.website || lead.research?.website_status === "unreachable");
  if (!lead || !emailValid || stopped || deadSite) return "human_only_blocker";
  if (stageOne && !stageOne.passed && stageOne.reasons.some((reason) => /valid recipient|marked "/i.test(reason))) {
    return "human_only_blocker";
  }
  return "auto_fixable";
}

/** Run all five stages and return the only receipt that may be saved or sent. */
export function runProtocol(input: ProtocolInput, options: { ttlMs?: number } = {}): ProtocolReceipt {
  const nowMs = input.nowMs ?? Date.now();
  const intent: ProtocolIntent = input.intent ?? "draft";
  const normalizedMessage: ProtocolMessage = {
    ...input.message,
    subject: normalizeRuleText(input.message.subject ?? "").trim(),
    body: normalizeRuleText(input.message.body ?? ""),
  };
  const normalizedInput: ProtocolInput = { ...input, message: normalizedMessage };

  const stageOne = stage1(normalizedInput);
  // From here on the copy is the salutation-repaired one: an unverified name
  // can never leak into the judged body.
  const repaired: ProtocolInput = { ...normalizedInput, message: { ...normalizedMessage, body: stageOne.body } };
  const stageTwo = stage2(repaired);
  const stageThree = stage3(repaired);
  const formatted = stage4(repaired, repaired.message.body, repaired.message.subject);
  const created: ProtocolStage[] = [stageOne.stage, stageTwo, stageThree, formatted.stage];
  const five = stage5(normalizedInput);
  const stages = [...created, five];
  const passed = stages.every((stage) => stage.passed);
  const body = formatted.body;
  const subject = formatted.subject;

  return {
    receiptId: newReceiptId(nowMs),
    messageId: normalizedMessage.id,
    intent,
    issuedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + (options.ttlMs ?? 15 * 60_000)).toISOString(),
    stages,
    passed,
    subject,
    body,
    fixability: fixabilityOf(normalizedInput, stages),
    digest: hash(`${normalizedMessage.id}|${subject}|${body}|${stages.map((s) => (s.passed ? 1 : 0)).join("")}`),
  };
}

export interface ProtocolVerification {
  ok: boolean;
  reasons: string[];
  receipt: ProtocolReceipt;
}

/**
 * Verify a previously issued receipt against the exact copy about to be saved
 * or sent. A receipt for different copy, an expired receipt or a failed stage
 * is rejected — the caller then re-runs `runProtocol` on the live copy.
 */
export function verifyProtocolReceipt(
  receipt: ProtocolReceipt,
  input: ProtocolInput,
  nowMs = Date.now(),
): ProtocolVerification {
  const fresh = runProtocol({ ...input, nowMs });
  const reasons: string[] = [];
  if (new Date(receipt.expiresAt).getTime() < nowMs) reasons.push("The protocol receipt has expired.");
  if (!receipt.passed || receipt.stages.some((stage) => !stage.passed)) {
    reasons.push("The protocol receipt did not pass every stage.");
  }
  if (receipt.digest !== fresh.digest) reasons.push("The copy changed after it was checked.");
  return { ok: reasons.length === 0 && fresh.passed, reasons, receipt: fresh };
}

/** Flatten a receipt into plain-English reasons for any UI or log. */
export function receiptReasons(receipt: ProtocolReceipt): string[] {
  return receipt.stages.filter((stage) => !stage.passed).flatMap((stage) => stage.reasons);
}
