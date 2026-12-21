/**
 * Pre-send repair for scheduled email.
 *
 * A scheduled row is old copy: it may have been scheduled before a rule was
 * tightened, or written when the greeting still carried a scraped nav string.
 * Failing it at send time is what produced "scheduled → failed" with nothing the
 * user could see. This module repairs it instead:
 *
 *   1. deterministic cleanup ($0): recipient sanitising, placeholder removal,
 *      greeting repair and one canonical sign-off,
 *   2. the exact Gatekeeper + protocol rules used everywhere else,
 *   3. one fast self-healing rewrite (<= 12s) when a fixable copy rule still
 *      fails, re-checked before it is accepted.
 *
 * If the copy still cannot pass, the caller parks the row as `approved` +
 * `gatekeeper_status = 'held'` with the reason and a ready suggestion — never
 * `failed`.
 */

import { sanitizeGatekeeperCopy, verifyGatekeeperCopy } from "./gatekeeper/repair";
import { gateScheduledSend, type DeterministicInspectionInput } from "./gatekeeper/inspect";
import type { GatekeeperLead, GatekeeperReport } from "./gatekeeper/types";
import { receiptReasons, runProtocol } from "./protocol/pipeline";
import { buildHumanFallbackSubject, humanTitleCase, validateAndNormalizeSubject } from "./outreach-rules";
import { contentHash } from "./gatekeeper/hash";

export const FAST_SELF_HEAL_TIMEOUT_MS = 12_000;

export interface ScheduledCopy {
  id: string;
  lead_id?: string | null;
  subject?: string | null;
  body?: string | null;
  kind?: "initial" | "followup" | "reply";
  status?: string;
}

export interface ScheduledRepairContext {
  message: ScheduledCopy;
  lead: GatekeeperLead | null;
  senderName: string;
  senderCompany?: string | null;
  senderRole?: string | null;
}

export interface ScheduledRepairResult {
  passed: boolean;
  subject: string;
  body: string;
  reasons: string[];
  report: GatekeeperReport | null;
  /** "deterministic" when no model was called, "self_heal" after one rewrite. */
  source: "deterministic" | "self_heal";
}

/**
 * Trim a stored recipient into the address Gmail accepts.
 *
 * Real rows arrive as `" Ada <ada@example.com> "`, `ada@example.com.` or with a
 * newline from a spreadsheet cell. An unsanitised value is a send failure the
 * user never caused.
 */
export function sanitizeRecipientEmail(raw: string | null | undefined): string | null {
  let value = String(raw ?? "").trim();
  if (!value) return null;
  const angled = /<([^<>]+)>/.exec(value);
  if (angled?.[1]) value = angled[1];
  value = value
    .replace(/^mailto:/i, "")
    .replace(/[\s"'`;]+/g, "")
    .replace(/[.,;:]+$/g, "")
    .trim()
    .toLowerCase();
  if (!value || !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(value)) return null;
  return value;
}

function inspectionInput(context: ScheduledRepairContext, subject: string, body: string): DeterministicInspectionInput {
  return {
    message: {
      id: context.message.id,
      lead_id: context.message.lead_id ?? context.lead?.id ?? "",
      subject,
      body,
      kind: context.message.kind ?? "initial",
      status: context.message.status ?? "scheduled",
    },
    lead: context.lead,
    senderName: context.senderName,
    senderCompany: context.senderCompany ?? "",
    allowCallAsk: false,
  };
}

/**
 * Check the EXACT approved copy — no sanitising, greeting/sign-off repair,
 * subject replacement, protocol normalisation, or rewrite. Scheduling an
 * approved email must queue byte-for-byte the copy that was approved (and,
 * when a verified hash was stored, only when it still matches). Any failure
 * holds the original copy unchanged; fixing is an explicit user action.
 */
export function checkExactScheduledCopy(
  context: ScheduledRepairContext & { verifiedHash?: string | null },
): ScheduledRepairResult {
  const subject = context.message.subject ?? "";
  const body = context.message.body ?? "";
  const reasons: string[] = [];
  if (context.verifiedHash && context.verifiedHash !== contentHash(subject, body)) {
    reasons.push("The approved copy changed after its Gatekeeper pass, so it needs a fresh check before scheduling.");
  }
  const gate = gateScheduledSend(inspectionInput(context, subject, body));
  if (!gate.allowed) reasons.push(gate.reason ?? "Held by the Gatekeeper before scheduling.");
  const protocol = runProtocol({
    message: {
      id: context.message.id,
      subject,
      body,
      kind: context.message.kind ?? "initial",
      status: context.message.status ?? "approved",
    },
    lead: context.lead as unknown as Parameters<typeof runProtocol>[0]["lead"],
    senderName: context.senderName,
    senderCompany: context.senderCompany ?? "",
    senderRole: context.senderRole ?? "",
    intent: "schedule",
  });
  if (!protocol.passed) {
    for (const reason of receiptReasons(protocol)) if (!reasons.includes(reason)) reasons.push(reason);
  } else if (protocol.subject !== subject || protocol.body !== body) {
    reasons.push("The exact approved copy needs changes to pass, so it is held unchanged for an explicit fix.");
  }
  return {
    passed: reasons.length === 0,
    subject,
    body,
    reasons: Array.from(new Set(reasons)).slice(0, 6),
    report: gate.report,
    source: "deterministic",
  };
}

/** Deterministic repair + the shared rules, with no network or model call. */
export function repairScheduledCopy(context: ScheduledRepairContext): ScheduledRepairResult {
  const originalSubject = context.message.subject ?? "";
  const originalBody = context.message.body ?? "";
  const cleaned =
    sanitizeGatekeeperCopy({
      subject: originalSubject,
      body: originalBody,
      lead: context.lead,
      senderName: context.senderName,
      senderCompany: context.senderCompany ?? "",
    }) ?? { subject: originalSubject, body: originalBody };

  let body = cleaned.body;
  let subject = cleaned.subject;
  const subjectCheck = validateAndNormalizeSubject(subject, {
    companyName: context.lead?.business,
    contactName: context.lead?.contact_name,
  });
  if (subjectCheck.soundsGenerated) {
    subject = buildHumanFallbackSubject({
      companyName: context.lead?.business,
      contactName: context.lead?.contact_name,
      kind: context.message.kind,
      issues: [body],
    });
  } else if (subjectCheck.onlyCaseFixed) {
    subject = humanTitleCase(subjectCheck.normalizedSubject);
  }
  const reasons: string[] = [];
  let gate = gateScheduledSend(inspectionInput(context, subject, body));
  if (!gate.allowed && gate.report?.suggestedBody) {
    subject = gate.report.suggestedSubject || subject;
    body = gate.report.suggestedBody;
    gate = gateScheduledSend(inspectionInput(context, subject, body));
  }
  if (!gate.allowed) reasons.push(gate.reason ?? "Held by the Gatekeeper before sending.");
  const protocol = runProtocol({
    message: {
      id: context.message.id,
      subject,
      body,
      kind: context.message.kind ?? "initial",
      status: context.message.status ?? "scheduled",
    },
    lead: context.lead as unknown as Parameters<typeof runProtocol>[0]["lead"],
    senderName: context.senderName,
    senderCompany: context.senderCompany ?? "",
    senderRole: context.senderRole ?? "",
    intent: "schedule",
  });
  if (protocol.passed) {
    body = protocol.body;
    subject = protocol.subject;
  } else {
    for (const reason of receiptReasons(protocol)) if (!reasons.includes(reason)) reasons.push(reason);
  }

  const passed = gate.allowed && protocol.passed;
  return {
    passed,
    subject,
    body,
    reasons: Array.from(new Set(reasons)).slice(0, 6),
    report: gate.report,
    source: "deterministic",
  };
}

/**
 * One fast self-healing rewrite, bounded to 12 seconds.
 *
 * The deterministic repair runs first; only copy that is still fixable reaches
 * the model. A timeout or a failed model answer simply returns the deterministic
 * verdict, so the caller always has a reason to show.
 */
export async function fastSelfHealScheduledCopy(
  context: ScheduledRepairContext,
  options: {
    timeoutMs?: number;
    knowledge?: { masterKnowledge?: string; samples?: string };
    extraFailedReasons?: string[];
    attempt?: number;
    forceRewrite?: boolean;
  } = {},
): Promise<ScheduledRepairResult> {
  const deterministic = repairScheduledCopy(context);
  if (deterministic.passed && !options.forceRewrite) return deterministic;
  if (!context.lead) return deterministic;

  const timeoutMs = Math.max(1_000, options.timeoutMs ?? FAST_SELF_HEAL_TIMEOUT_MS);
  const failedReasons = Array.from(
    new Set(
      [...(options.extraFailedReasons ?? []), ...deterministic.reasons]
        .map((r) => String(r ?? "").trim())
        .filter(Boolean),
    ),
  );

  // Imported lazily: the scheduler must stay loadable in tests without the LLM
  // gateway, and a repair that cannot load simply keeps the deterministic hold.
  let attempt: Promise<{ subject: string; body: string } | null>;
  try {
    const { generateVerifiedGatekeeperFix } = await import("./gatekeeper/repair");
    attempt = generateVerifiedGatekeeperFix({
      ownerId: "scheduler",
      message: inspectionInput(context, deterministic.subject, deterministic.body).message,
      lead: context.lead,
      senderName: context.senderName,
      senderCompany: context.senderCompany ?? "",
      allowCallAsk: false,
      knowledge: {
        masterKnowledge: options.knowledge?.masterKnowledge ?? "",
        samples: options.knowledge?.samples ?? "",
      },
      failedReasons,
      previousBody: context.message.body ?? "",
      attempts: Math.max(1, options.attempt ?? 1),
    }).then((fix) => (fix ? { subject: fix.subject, body: fix.body } : null));
  } catch {
    return deterministic;
  }

  let fix: { subject: string; body: string } | null = null;
  try {
    fix = await Promise.race([
      attempt,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
  } catch {
    fix = null;
  }
  if (!fix) return deterministic;

  let verification = verifyGatekeeperCopy({
    message: inspectionInput(context, fix.subject, fix.body).message,
    lead: context.lead,
    senderName: context.senderName,
    senderCompany: context.senderCompany ?? "",
    senderRole: context.senderRole ?? "",
    allowCallAsk: false,
  });
  if (
    !verification.passed &&
    (verification.normalizedSubject !== fix.subject || verification.normalizedBody !== fix.body)
  ) {
    fix = { subject: verification.normalizedSubject, body: verification.normalizedBody };
    verification = verifyGatekeeperCopy({
      message: inspectionInput(context, fix.subject, fix.body).message,
      lead: context.lead,
      senderName: context.senderName,
      senderCompany: context.senderCompany ?? "",
      senderRole: context.senderRole ?? "",
      allowCallAsk: false,
    });
  }
  if (!verification.passed) {
    return {
      ...deterministic,
      subject: fix.subject,
      body: fix.body,
      reasons: verification.reasons.length ? verification.reasons : deterministic.reasons,
      source: "self_heal",
    };
  }

  return {
    passed: true,
    subject: fix.subject,
    body: fix.body,
    reasons: [],
    report: null,
    source: "self_heal",
  };
}

/** The report persisted for a row that still cannot pass, with a ready fix. */
export function heldReportFor(
  result: ScheduledRepairResult,
  fallback: ScheduledRepairResult,
): GatekeeperReport {
  const base = result.report ?? fallback.report;
  const reasons = result.reasons.length ? result.reasons : fallback.reasons;
  const report: GatekeeperReport = {
    checkedAt: new Date().toISOString(),
    passed: false,
    score: base?.score ?? 0,
    checks: base?.checks ?? [],
    reasons,
    fixable: "auto_fixable",
    suggestedSubject: result.subject,
    suggestedBody: result.body,
    fixSummary: "Repaired copy that could not pass the Gatekeeper before sending.",
  };
  return report;
}
