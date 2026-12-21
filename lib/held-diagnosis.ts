/**
 * Plain-English diagnosis for Gatekeeper-held / blocked emails.
 *
 * Every held row answers two questions in the list, not just in the drawer:
 * why is it held, and what happens next — auto-fix, a research/contact hunt,
 * or a person. The categorisation mirrors what the auto-fix actually attempts
 * (copy rewrite + research refresh + verified-address hunt, then scheduling
 * only on a Gatekeeper pass), so the banner counts and the button scope can
 * never promise work that will not be tried.
 */

import { classifySendFailure, SPAM_BLOCKED_STRONG_RE } from "./send-failure";

/** Bounded auto-fix: after this many failed fix runs a person decides. */
export const MAX_AUTO_FIX_ATTEMPTS = 3;

export type HeldCategory = "fixable_copy" | "needs_research_or_contact" | "human_only";

export interface HeldDiagnosis {
  category: HeldCategory;
  /** Why this email is held, in plain words. */
  reason: string;
  /** The concrete next step, in plain words. */
  nextAction: string;
  /** Short label for banner summaries, e.g. "disqualified". */
  shortLabel: string;
  /** True when Auto-fix & schedule will genuinely attempt this row. */
  autoFixable: boolean;
  /** Persisted auto-fix attempts already spent on this email. */
  autoFixAttempts: number;
  maxAutoFixAttempts: number;
}

/** Attempts spent, read defensively from a stored gatekeeper report. */
export function autoFixAttemptsOf(report: unknown): number {
  const rec = reportRecord(report);
  const value = rec?.autoFixAttempts;
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

/**
 * Merge guard for report writes: attempts are monotonic. A stale workspace
 * copy or a fresh inspection report must never reset the counter and
 * resurrect an exhausted email as auto-fixable (the retry loop).
 */
export function mergeGatekeeperReportAttempts<T extends Record<string, unknown>>(
  existingReport: unknown,
  nextReport: T,
): T & { autoFixAttempts: number } {
  const attempts = Math.max(autoFixAttemptsOf(existingReport), autoFixAttemptsOf(nextReport));
  const existing = reportRecord(existingReport);
  const exhausted = attempts >= MAX_AUTO_FIX_ATTEMPTS;
  return {
    ...nextReport,
    autoFixAttempts: attempts,
    // Exhaustion is sticky across merges/reloads too.
    ...(exhausted && existing?.cantBeFixed === true && nextReport.cantBeFixed !== true
      ? {
          cantBeFixed: true,
          cantBeFixedReason:
            typeof existing.cantBeFixedReason === "string"
              ? existing.cantBeFixedReason
              : `Auto-fix ran ${attempts} times and this email still cannot pass.`,
          fixable: "human_only_blocker",
        }
      : {}),
  };
}

export interface HeldDiagnosisInput {
  gatekeeperStatus?: string | null;
  /** `messages.gatekeeper_report` JSONB, read defensively. */
  gatekeeperReport?: unknown;
  leadEmail?: string | null;
  leadStatus?: string | null;
  leadDoNotContact?: boolean | null;
  leadEmailVerified?: boolean | null;
  lastSendError?: string | null;
  error?: string | null;
}

const EMAIL_SHAPE_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const RESEARCH_GAP_RE =
  /no live-verified research|no verified proof|no stored research|missing stored research|research (?:is )?(?:incomplete|missing|insufficient|stale)|insufficient (?:research|data)|website (?:is )?(?:unreachable|didn't respond|did not respond)|dead site|no site known/i;

const EMPTY_OR_ORPHAN_RE =
  /subject line is missing|email body is empty|no subject or body|missing prospect|no linked prospect|no longer exists/i;

function reportRecord(report: unknown): Record<string, unknown> | null {
  return report && typeof report === "object" && !Array.isArray(report)
    ? (report as Record<string, unknown>)
    : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map((v) => String(v ?? "").trim()).filter(Boolean)
    : [];
}

function humanOnly(reason: string, nextAction: string, shortLabel: string): Omit<HeldDiagnosis, "autoFixAttempts" | "maxAutoFixAttempts"> {
  return { category: "human_only", reason, nextAction, shortLabel, autoFixable: false };
}

function needsResearchOrContact(
  reason: string,
  nextAction: string,
  shortLabel: string,
): Omit<HeldDiagnosis, "autoFixAttempts" | "maxAutoFixAttempts"> {
  return {
    category: "needs_research_or_contact",
    reason,
    nextAction,
    shortLabel,
    autoFixable: true,
  };
}

/**
 * Categorise one held/blocked message. Human-only blockers (disqualified,
 * opted out/replied/suppressed, bounced-suppressed, unverifiable or missing
 * address after an exhausted search, empty/orphaned draft) are never
 * auto-attempted; copy and research/contact gaps are, because the auto-fix
 * really does rewrite, re-research and hunt for a verified address.
 */
export function diagnoseHeldMessage(input: HeldDiagnosisInput): HeldDiagnosis {
  const diagnosis = diagnoseHeldMessageInner(input);
  const autoFixAttempts = autoFixAttemptsOf(input.gatekeeperReport);
  return {
    ...diagnosis,
    autoFixAttempts,
    maxAutoFixAttempts: MAX_AUTO_FIX_ATTEMPTS,
    nextAction:
      diagnosis.autoFixable && autoFixAttempts > 0
        ? `${diagnosis.nextAction} Auto-fix attempts used: ${autoFixAttempts}/${MAX_AUTO_FIX_ATTEMPTS}.`
        : diagnosis.nextAction,
  };
}

function diagnoseHeldMessageInner(
  input: HeldDiagnosisInput,
): Omit<HeldDiagnosis, "autoFixAttempts" | "maxAutoFixAttempts"> {
  const report = reportRecord(input.gatekeeperReport);
  const reasons = stringList(report?.reasons);
  const failedCheckReasons = Array.isArray(report?.checks)
    ? (report.checks as Array<Record<string, unknown>>)
        .filter((check) => check && check.passed === false)
        .map((check) => String(check.reason ?? "").trim())
        .filter(Boolean)
    : [];
  const allReasons = Array.from(new Set([...reasons, ...failedCheckReasons]));
  const firstReason = allReasons[0] ?? "";
  const cantBeFixedReason =
    typeof report?.cantBeFixedReason === "string" ? report.cantBeFixedReason.trim() : "";
  const storedFailureReason =
    typeof report?.failureReason === "string" ? report.failureReason.trim() : "";
  const leadStatus = String(input.leadStatus ?? "").toLowerCase();
  const leadEmail = String(input.leadEmail ?? "").trim();

  // 0. Spam-filter blocks are needs-a-person on every read, wherever the
  // evidence lives (stored category, reasons, or send error). This branch
  // was missing, so spam rows fell through to "copy fixes" and the Failed
  // tab flipped between needs-a-person and all-auto-fixable.
  const spamEvidence = [
    storedFailureReason,
    cantBeFixedReason,
    ...allReasons,
    input.lastSendError ?? "",
    input.error ?? "",
  ].join(" ");
  if (report?.failureCategory === "spam_blocked" || SPAM_BLOCKED_STRONG_RE.test(spamEvidence)) {
    return humanOnly(
      storedFailureReason ||
        firstReason ||
        "Blocked by the receiver's spam filter — a sender reputation/authentication problem.",
      "Can't be fixed automatically — do not retry from the same sender. Check SPF, DKIM and DMARC for the sending domain, fix authentication first, and only then write a fresh email.",
      "spam-filter blocked",
    );
  }

  // 0b. Auto-fix is bounded: items that already exhausted their fix runs
  // become needs-a-person with the latest reason, not endless auto-fixable.
  const autoFixAttempts =
    typeof report?.autoFixAttempts === "number" ? report.autoFixAttempts : 0;
  if (autoFixAttempts >= MAX_AUTO_FIX_ATTEMPTS) {
    return humanOnly(
      firstReason ||
        storedFailureReason ||
        `Auto-fix ran ${autoFixAttempts} times and this email still cannot pass.`,
      `Auto-fix already ran ${autoFixAttempts} times without passing, so it won't be attempted again. Edit the copy or fix the contact in Leads, then check again, or delete it.`,
      "auto-fix exhausted",
    );
  }

  // 1. The lead's own status is decisive, whatever the stored reasons say.
  if (leadStatus === "disqualified") {
    return humanOnly(
      firstReason || "Contact is disqualified / not qualified.",
      "Can't be fixed automatically — review the lead in Leads (re-qualify it only if the evidence changed) or delete this email.",
      "disqualified",
    );
  }
  if (
    leadStatus === "replied" ||
    leadStatus === "opted_out" ||
    leadStatus === "unsubscribed" ||
    leadStatus === "suppressed" ||
    leadStatus === "do_not_contact" ||
    leadStatus === "converted" ||
    leadStatus === "stopped" ||
    input.leadDoNotContact === true
  ) {
    const label =
      leadStatus === "replied"
        ? "already replied"
        : leadStatus === "converted"
          ? "converted"
          : "opted out / suppressed";
    return humanOnly(
      firstReason || `Contact is ${label.replace(" / ", " or ")} and must not be emailed again.`,
      "Can't be fixed automatically — do not resend. Review the conversation or delete this email.",
      label,
    );
  }
  if (leadStatus === "bounced") {
    return humanOnly(
      firstReason || "This contact's email previously bounced, so they are suppressed.",
      "Can't be fixed automatically — add a verified email address in Leads, or delete this email.",
      "bounced / suppressed",
    );
  }

  // 2. A recorded dead end (exhausted hunt, permanent blocker) stays dead
  // until a person changes the contact — auto-fix must not re-attempt it.
  if (report?.cantBeFixed === true) {
    const reason = cantBeFixedReason || storedFailureReason || firstReason;
    const derived = classifySendFailure(reason, { email: leadEmail || null });
    const shortLabel =
      derived.failureCategory === "not_qualified"
        ? "disqualified"
        : derived.failureCategory === "suppressed_or_replied"
          ? "opted out / suppressed"
          : derived.failureCategory === "missing_email"
            ? "no email found"
            : derived.failureCategory === "unverifiable_recipient"
              ? "unverifiable recipient"
              : "can't be fixed";
    return humanOnly(
      reason || "This email can't be fixed automatically.",
      derived.cantBeFixed
        ? derived.recommendedAction
        : "Can't be fixed automatically — fix the contact in Leads, then check this email again, or delete it.",
      shortLabel,
    );
  }

  // 2b. Bounced-suppressed wording (lead row may not be loaded to say so).
  if (/cannot be emailed \(status: bounced\)|previously bounced/i.test(allReasons.join(" "))) {
    return humanOnly(
      firstReason || "This contact's email previously bounced, so they are suppressed.",
      "Can't be fixed automatically — add a verified email address in Leads, or delete this email.",
      "bounced / suppressed",
    );
  }

  // 3. Classify the stored words with the same rules as send failures, so a
  // held row and a failed row can never describe the same blocker two ways.
  const textDiagnosis = classifySendFailure(
    [input.lastSendError ?? "", input.error ?? ""].filter(Boolean).join(" "),
    { email: leadEmail || null, gatekeeperReasons: allReasons },
  );
  switch (textDiagnosis.failureCategory) {
    case "not_qualified":
      return textDiagnosis.cantBeFixed
        ? humanOnly(textDiagnosis.failureReason, textDiagnosis.recommendedAction, "disqualified")
        : needsResearchOrContact(
            textDiagnosis.failureReason,
            "Auto-fix refreshes the research and re-qualifies the lead; if it still doesn't qualify, review it in Leads.",
            "needs re-qualification",
          );
    case "suppressed_or_replied":
      return humanOnly(
        textDiagnosis.failureReason,
        textDiagnosis.recommendedAction,
        "opted out / suppressed",
      );
    case "spam_blocked":
      return humanOnly(
        textDiagnosis.failureReason,
        textDiagnosis.recommendedAction,
        "spam-filter blocked",
      );
    case "missing_email":
      return textDiagnosis.cantBeFixed
        ? humanOnly(textDiagnosis.failureReason, textDiagnosis.recommendedAction, "no email found")
        : needsResearchOrContact(
            textDiagnosis.failureReason,
            "Auto-fix hunts their website and the public web for a verified address, then checks and schedules only if it passes. Or add an address in Leads.",
            "missing email",
          );
    case "unverifiable_recipient":
      return textDiagnosis.cantBeFixed
        ? humanOnly(
            textDiagnosis.failureReason,
            textDiagnosis.recommendedAction,
            "unverifiable recipient",
          )
        : needsResearchOrContact(
            textDiagnosis.failureReason,
            "Auto-fix hunts for a verified address on their website/online, then checks and schedules only if it passes. Or add one in Leads.",
            "unverifiable recipient",
          );
    case "invalid_email":
      return textDiagnosis.cantBeFixed
        ? humanOnly(textDiagnosis.failureReason, textDiagnosis.recommendedAction, "no valid email")
        : needsResearchOrContact(
            textDiagnosis.failureReason,
            "Auto-fix hunts for a valid address on their website/online, then checks and schedules only if it passes. Or fix the address in Leads.",
            "invalid email",
          );
    case "gmail_auth":
      return humanOnly(
        textDiagnosis.failureReason,
        "Reconnect Google in Integrations, then run Fix & schedule on this email.",
        "Gmail disconnected",
      );
    default:
      break;
  }

  // 4. Empty or orphaned drafts cannot be repaired into a sendable email.
  const combinedReasons = allReasons.join(" ");
  if (EMPTY_OR_ORPHAN_RE.test(combinedReasons)) {
    return humanOnly(
      firstReason,
      "Can't be fixed automatically — review this draft and delete it, or fix the contact in Leads and check again.",
      "blocked draft",
    );
  }

  // 5. Address state on the lead itself, even when no reason was stored.
  if (!leadEmail || !EMAIL_SHAPE_RE.test(leadEmail)) {
    return needsResearchOrContact(
      leadEmail
        ? `The email address on file (${leadEmail}) is not a valid address.`
        : "No email address on file for this prospect.",
      "Auto-fix hunts their website and the public web for a verified address, then checks and schedules only if it passes. Or add an address in Leads.",
      leadEmail ? "invalid email" : "missing email",
    );
  }
  if (input.leadEmailVerified === false) {
    return needsResearchOrContact(
      `Recipient email could not be verified (${leadEmail}).`,
      "Auto-fix hunts for a verified address on their website/online, then checks and schedules only if it passes. Or add one in Leads.",
      "unverifiable recipient",
    );
  }

  // 6. Research gaps: auto-fix refreshes research before rewriting, so these
  // are genuinely attemptable — but say so, instead of calling them copy.
  if (RESEARCH_GAP_RE.test(combinedReasons)) {
    return needsResearchOrContact(
      firstReason,
      "Auto-fix refreshes the research, rewrites from verified facts, then checks and schedules only if it passes. If their site is unreachable, add research or a contact in Leads.",
      "needs research",
    );
  }

  // 7. Gatekeeper said a person is needed but no specific blocker matched:
  // treat it as a research/contact gap the hunt may clear, never as copy.
  if (report?.fixable === "human_only_blocker") {
    return needsResearchOrContact(
      firstReason || "Gatekeeper needs a valid recipient and live research before this can pass.",
      "Auto-fix hunts for a verified address and refreshes research, then checks again. If it still can't pass, fix the contact in Leads.",
      "needs research/contact",
    );
  }

  // 8. Blocked with no recorded reason: never auto-attempt blind.
  if (input.gatekeeperStatus === "blocked" && !firstReason) {
    return humanOnly(
      "Blocked by Gatekeeper — no reason was recorded.",
      "Review this email and the contact in Leads, then check it again, or delete it. It cannot be approved or sent while blocked.",
      "blocked — needs review",
    );
  }

  // 9. Everything else is copy the auto-fix can rewrite.
  return {
    category: "fixable_copy",
    reason: firstReason || "Gatekeeper held this email for copy fixes.",
    nextAction:
      "Auto-fix rewrites the copy, checks it again, and schedules it only if it passes.",
    shortLabel: "copy fixes",
    autoFixable: true,
  };
}

export interface HeldSummary {
  total: number;
  /** Rows Auto-fix & schedule will attempt (copy + research/contact). */
  autoFixable: number;
  fixableCopy: number;
  needsResearchOrContact: number;
  humanOnly: number;
  /** Deduped short labels for the human-only rows, in first-seen order. */
  humanOnlyLabels: string[];
  /** Banner line, e.g. "3 can be auto-fixed · 2 need a person (disqualified)". */
  text: string;
}

export function summarizeHeld(diagnoses: HeldDiagnosis[]): HeldSummary {
  const fixableCopy = diagnoses.filter((d) => d.category === "fixable_copy").length;
  const needsResearchOrContact = diagnoses.filter(
    (d) => d.category === "needs_research_or_contact",
  ).length;
  const humanOnlyRows = diagnoses.filter((d) => d.category === "human_only");
  const autoFixable = diagnoses.filter((d) => d.autoFixable).length;
  const humanOnlyLabels = Array.from(new Set(humanOnlyRows.map((d) => d.shortLabel)));

  const parts: string[] = [];
  if (autoFixable > 0) {
    parts.push(`${autoFixable} can be auto-fixed`);
  }
  if (humanOnlyRows.length > 0) {
    parts.push(
      `${humanOnlyRows.length} need${humanOnlyRows.length === 1 ? "s" : ""} a person (${humanOnlyLabels.join(", ")})`,
    );
  }

  return {
    total: diagnoses.length,
    autoFixable,
    fixableCopy,
    needsResearchOrContact,
    humanOnly: humanOnlyRows.length,
    humanOnlyLabels,
    text: parts.join(" · "),
  };
}
