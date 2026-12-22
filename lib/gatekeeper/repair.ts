/**
 * Verified Gatekeeper repair.
 *
 * A suggested fix is worthless if it fails the Gatekeeper the moment it is
 * applied — that is exactly what produced the "Fix → Schedule → Held again"
 * loop. Every fix produced here is:
 *
 *   1. deterministically cleaned ($0): polluted greeting, duplicate sign-offs,
 *      unresolved placeholders and broken label+URL pairs,
 *   2. checked against Layer 1 *and* the deterministic protocol BEFORE it is
 *      offered,
 *   3. retried up to three times with the exact remaining failures fed back to
 *      the writer, and
 *   4. required to differ from the copy that was rejected.
 *
 * `verifyGatekeeperCopy` is the single verification used by both the repair loop
 * and the post-save release check, so a fix can never pass in one place and fail
 * in the other.
 */

import { evaluateGreetingName } from "../contact-name";
import {
  buildHumanFallbackSubject,
  enforceSingleCanonicalSignOff,
  validateAndNormalizeSubject,
} from "../outreach-rules";
import { receiptReasons, runProtocol, type ProtocolLead } from "../protocol/pipeline";
import { splitSenderName } from "../signoff";
import { assessResearchCompleteness } from "../research-completeness";
import { greetingOf, inspectEmailDeterministically } from "./inspect";
import { auditEmailSemantics, type GatekeeperSemanticInput } from "./semantic";
import type {
  GatekeeperCheck,
  GatekeeperFix,
  GatekeeperLead,
  GatekeeperMessageInput,
} from "./types";

export type GatekeeperAudit = (input: {
  ownerId: string;
  email: GatekeeperSemanticInput;
}) => ReturnType<typeof auditEmailSemantics>;

export interface VerifyCopyInput {
  message: GatekeeperMessageInput;
  lead: GatekeeperLead | null;
  senderName: string;
  senderCompany: string;
  senderRole?: string;
  allowCallAsk: boolean;
}

export interface VerifyCopyResult {
  passed: boolean;
  checks: GatekeeperCheck[];
  reasons: string[];
  /** Protocol-normalised copy (schedule intent). A pass requires input === this. */
  normalizedSubject: string;
  normalizedBody: string;
}

/** Layer 1 + the deterministic protocol: no LLM, identical verdict every time. */
export function verifyGatekeeperCopy(input: VerifyCopyInput): VerifyCopyResult {
  const deterministic = inspectEmailDeterministically({
    message: input.message,
    lead: input.lead,
    senderName: input.senderName,
    senderCompany: input.senderCompany,
    allowCallAsk: input.allowCallAsk,
  });
  const checks: GatekeeperCheck[] = [...deterministic.checks];
  // Research completeness is part of the pass verdict everywhere: the fix
  // path used to release copy the full inspection then held for incomplete
  // research, so the same hash passed in one place and failed in another.
  if (input.lead) {
    const researchCheck = assessResearchCompleteness({
      research: input.lead.research as never,
      researchAt: input.lead.research_at,
      researchOk: input.lead.research_ok,
    });
    if (!researchCheck.complete) {
      checks.push({
        id: "proof_confirmed",
        label: "Research incomplete",
        passed: false,
        reason: `Research is incomplete (missing: ${researchCheck.missing.join(", ")}). Finish research before this email can pass.`,
        layer: "deterministic",
      });
    }
  }
  const reasons: string[] = [];
  for (const check of checks) if (!check.passed && check.reason) reasons.push(check.reason);
  let normalizedSubject = input.message.subject ?? "";
  let normalizedBody = input.message.body ?? "";

  if (input.lead) {
    const protocol = runProtocol({
      message: {
        id: input.message.id,
        subject: input.message.subject ?? "",
        body: input.message.body ?? "",
        kind: input.message.kind,
        status: input.message.status,
      },
      lead: input.lead as unknown as ProtocolLead,
      senderName: input.senderName,
      senderCompany: input.senderCompany,
      senderRole: input.senderRole ?? "",
      // Same intent scheduling uses: a fix/approve pass must be a schedule pass.
      intent: "schedule",
    });
    normalizedSubject = protocol.subject;
    normalizedBody = protocol.body;
    if (!protocol.passed) {
      for (const reason of receiptReasons(protocol)) if (!reasons.includes(reason)) reasons.push(reason);
      checks.push({
        id: "semantic_quality",
        label: "Protocol",
        passed: false,
        reason: reasons[0] ?? "The outreach protocol rejected this copy.",
        layer: "deterministic",
      });
    } else if (
      protocol.subject !== (input.message.subject ?? "") ||
      protocol.body !== (input.message.body ?? "")
    ) {
      // Protocol would normalise greeting/sign-off/subject. That normalised
      // text is the only schedulable copy; the un-normalised input must not
      // be hashed/passed, or scheduling holds it unchanged. Callers adopt
      // normalizedSubject/Body before saving.
      const reason =
        "Copy needs protocol normalisation (greeting, sign-off or subject) before it can pass; use the normalised copy.";
      reasons.push(reason);
      checks.push({
        id: "semantic_quality",
        label: "Protocol normalisation",
        passed: false,
        reason,
        layer: "deterministic",
      });
    }
  }

  return {
    passed: checks.every((check) => check.passed),
    checks,
    reasons: Array.from(new Set(reasons)).slice(0, 6),
    normalizedSubject,
    normalizedBody,
  };
}

const PLACEHOLDER_BODY = [
  /\{\{[^}]*\}\}/g,
  /\[(?:name|first name|company|business|role|title|city|service)\]/gi,
  /\b(undefined|null|n\/a)\b/gi,
];

const GREETING_PATTERN = /^\s*(hi|hello|hey|dear|good morning|good afternoon)\s+[^,\n!]{1,40}[,!]/i;

/**
 * The $0 half of a repair. Always applied to model output, user edits and stored
 * suggestions so nothing reaches Layer 1 with a fault we can fix for free.
 */
export function sanitizeGatekeeperCopy(input: {
  subject: string;
  body: string;
  lead: GatekeeperLead | null;
  senderName: string;
  senderCompany: string;
  senderRole?: string;
  kind?: GatekeeperMessageInput["kind"];
}): { subject: string; body: string } | null {
  let body = String(input.body ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  let subject = String(input.subject ?? "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

  for (const pattern of PLACEHOLDER_BODY) {
    body = body.replace(pattern, "");
    subject = subject.replace(pattern, "");
  }

  // Polluted / unverified greeting -> the verified first name, or "Hi there,".
  const greeting = greetingOf(body);
  if (greeting?.name) {
    const evidence = input.lead?.contact_name_evidence ?? null;
    const evidenceOk =
      Boolean(input.lead?.contact_name_verified) && Boolean(evidence?.quote?.trim());
    const verdict = evaluateGreetingName({
      greetingName: greeting.name,
      contactName: input.lead?.contact_name ?? null,
      companyName: input.lead?.business ?? null,
      role: input.lead?.role ?? null,
      verified: evidenceOk,
      website: input.lead?.website ?? null,
      email: input.lead?.email ?? null,
    });
    if (!verdict.ok) body = body.replace(GREETING_PATTERN, verdict.suggested);
  }

  // Exactly one canonical sign-off, whatever closings arrived.
  const sender = splitSenderName(input.senderName || "");
  if (sender.full) {
    body = enforceSingleCanonicalSignOff(body, sender.full, { company: input.senderCompany ?? "", role: input.senderRole ?? "" });
  }

  body = body
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  subject = subject.replace(/\s+/g, " ").trim();

  if (body.length < 40) return null;
  const subjCheck = validateAndNormalizeSubject(subject, {
    companyName: input.lead?.business ?? null,
    contactName: input.lead?.contact_name ?? null,
    kind: input.kind,
  });
  const finalSubject =
    subjCheck.valid || subjCheck.onlyCaseFixed
      ? subjCheck.normalizedSubject
      : buildHumanFallbackSubject({
          companyName: input.lead?.business ?? null,
          contactName: input.lead?.contact_name ?? null,
          hooks: input.lead?.research?.appreciation_hooks,
          issues: (input.lead?.research?.verified_site_issues ?? []).map((issue) => String(issue?.issue ?? "")),
          kind: input.kind,
        });
  return { subject: finalSubject, body };
}

export interface GenerateVerifiedFixInput {
  ownerId: string;
  message: GatekeeperMessageInput;
  lead: GatekeeperLead | null;
  senderName: string;
  senderCompany: string;
  senderRole?: string;
  allowCallAsk: boolean;
  knowledge: { masterKnowledge: string; samples: string };
  /** Exact failures from the rejected copy, fed back to the writer. */
  failedReasons: string[];
  /** The rejected copy: an identical rewrite is never returned as a fix. */
  previousBody?: string;
  /** Internal attempts across healthy providers (default 3). */
  attempts?: number;
  audit?: GatekeeperAudit;
}

export async function generateVerifiedGatekeeperFix(
  input: GenerateVerifiedFixInput,
): Promise<GatekeeperFix | null> {
  const lead = input.lead;
  if (!lead) return null;
  const audit = input.audit ?? auditEmailSemantics;
  const previous = String(input.previousBody ?? input.message.body ?? "").trim();
  let feedback = input.failedReasons.map((reason) => String(reason ?? "").trim()).filter(Boolean).slice(0, 4);

  for (let attempt = 0; attempt < (input.attempts ?? 3); attempt += 1) {
    const semantic = await audit({
      ownerId: input.ownerId,
      email: {
        subject: input.message.subject ?? "",
        body: input.message.body ?? "",
        business: lead.business ?? "",
        contactName: lead.contact_name ?? null,
        hooks: lead.research?.appreciation_hooks ?? [],
        issues: (lead.research?.verified_site_issues ?? []).map((issue) => ({
          issue: String(issue.issue ?? ""),
          proof: String(issue.proof ?? ""),
          severity: issue.severity,
        })),
        masterKnowledge: input.knowledge.masterKnowledge,
        samples: input.knowledge.samples,
        ...(feedback.length > 0 ? { feedback } : {}),
      },
    });

    const raw = semantic.suggested;
    if (!raw) {
      feedback = [
        "Return a complete replacement email with a subject and a body.",
        ...(semantic.reasons ?? []),
      ].slice(0, 4);
      continue;
    }

    const previousSubject = String(input.message.subject ?? "").trim();
    const cleaned = sanitizeGatekeeperCopy({
      subject:
        raw.subject && raw.subject.trim() !== previousSubject
          ? raw.subject
          : buildHumanFallbackSubject({
              companyName: lead.business,
              contactName: lead.contact_name,
              hooks: lead.research?.appreciation_hooks,
              issues: (lead.research?.verified_site_issues ?? []).map((i) => String(i.issue ?? "")),
              kind: input.message.kind,
            }),
      body: raw.body,
      lead,
      senderName: input.senderName,
      senderCompany: input.senderCompany,
      senderRole: input.senderRole,
      kind: input.message.kind,
    });
    if (!cleaned) {
      feedback = ["The replacement was too short. Write the full email."];
      continue;
    }
    const postCleanSubj = validateAndNormalizeSubject(cleaned.subject, {
      companyName: lead.business,
      contactName: lead.contact_name,
      kind: input.message.kind,
    });
    if (!postCleanSubj.valid) {
      cleaned.subject = buildHumanFallbackSubject({
        companyName: lead.business,
        contactName: lead.contact_name,
        hooks: lead.research?.appreciation_hooks,
        issues: (lead.research?.verified_site_issues ?? []).map((i) => String(i.issue ?? "")),
        kind: input.message.kind,
      });
    }
    const prevSubjVerdict = validateAndNormalizeSubject(previousSubject, {
      companyName: lead.business,
      contactName: lead.contact_name,
      kind: input.message.kind,
    });
    if (cleaned.body.trim() === previous && prevSubjVerdict.valid) {
      feedback = [
        "The replacement was identical to the rejected copy. Write genuinely different copy.",
        ...(semantic.reasons ?? []),
      ].slice(0, 4);
      continue;
    }

    let verdict = verifyGatekeeperCopy({
      message: { ...input.message, subject: cleaned.subject, body: cleaned.body },
      lead,
      senderName: input.senderName,
      senderCompany: input.senderCompany,
      senderRole: input.senderRole,
      allowCallAsk: false,
    });
    if (
      !verdict.passed &&
      (verdict.normalizedSubject !== cleaned.subject || verdict.normalizedBody !== cleaned.body)
    ) {
      cleaned.subject = verdict.normalizedSubject;
      cleaned.body = verdict.normalizedBody;
      verdict = verifyGatekeeperCopy({
        message: { ...input.message, subject: cleaned.subject, body: cleaned.body },
        lead,
        senderName: input.senderName,
        senderCompany: input.senderCompany,
        senderRole: input.senderRole,
        allowCallAsk: false,
      });
    }
    if (verdict.passed) {
      return {
        subject: cleaned.subject,
        body: cleaned.body,
        summary:
          semantic.reasons[0] ??
          "Rewrote the copy from your verified research and Master Knowledge",
      };
    }
    feedback = verdict.reasons.slice(0, 4);
  }

  return null;
}
