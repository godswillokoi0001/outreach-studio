/**
 * Structured send-failure diagnosis and schema-safe metadata helpers.
 *
 * Every failed email carries a non-null `failureCategory`, `failureReason`, and
 * `recommendedAction`. Structured metadata is stored safely inside the
 * existing `messages.last_send_error` (plain text) and `messages.gatekeeper_report`
 * (existing JSONB column) — zero new DB columns required.
 */

import type { Lead, Message, ResearchResult } from "./types";

export type FailureCategory =
  | "spam_blocked"
  | "invalid_email"
  | "protocol_or_copy"
  | "gmail_auth"
  | "transient_send"
  | "suppressed_or_replied";

export interface SendFailureDiagnosis {
  failureCategory: FailureCategory;
  failureReason: string;
  recommendedAction: string;
  bouncedEmail?: string;
  bouncedEmails?: string[];
  cantBeFixed?: boolean;
  cantBeFixedReason?: string;
  fixesApplied?: string[];
}

export interface ClassifyFailureContext {
  email?: string | null;
  bouncedEmail?: string | null;
  bouncedEmails?: string[] | null;
  isBounce?: boolean;
  gatekeeperReasons?: string[] | null;
}

function cleanLine(value: unknown, max = 260): string {
  const raw = value instanceof Error ? value.message : typeof value === "string" ? value : "";
  const text = raw.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function normalizeEmailList(emails: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of emails) {
    const clean = String(item ?? "")
      .trim()
      .replace(/^<|>$/g, "")
      .replace(/^mailto:/i, "")
      .toLowerCase();
    if (!clean || !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

const COPY_OR_PROTOCOL_ERROR_RE =
  /\b(?:paragraph|sentence|bridge|jumps?\s+in|no\s+connection|connection\s+to\s+the\s+first|i\s+noticed|opener|greeting|sign[- ]?off|subject|mission|protocol|gatekeeper|research|placeholder|parroted|jargon|flow|first[- ]line|call\s+ask|copy|missing\s+stored\s+research|unscored|below_min_score|below\s+the\s+campaign\s+minimum\s+score|disqualified)\b/i;

const PERMANENT_UNFIXABLE_RE =
  /no valid replacement(?: email)?(?: exists| was found)|already replied or opted out|opted out or (?:was )?marked do not contact|missing prospect record/i;

/**
 * Receiver spam/policy rejection (550 5.7.1, "message blocked", content
 * filter, blocklist, sender-authentication failure). This is about the
 * SENDER's reputation/authentication, not the recipient address: resending
 * the same content from the same sender makes it worse, so these rows are
 * suppressed from every auto-retry path.
 */
export const SPAM_BLOCKED_RE =
  /\b(?:spam|junk mail|content filter|message (?:was )?(?:blocked|rejected)|blocked (?:by|due to|for)|policy (?:rejection|violation)|blocklist|blacklist|denylist|sender (?:reputation|authentication)|authentication (?:failed|failure)|spf (?:fail|failed)|dkim (?:fail|failed)|dmarc (?:fail|failed|policy)|550[\s-]?5\.7\.\d|5\.7\.1|unsolicited|bulk mail)\b/i;

export function isSpamBlockedFailure(error: unknown): boolean {
  return SPAM_BLOCKED_RE.test(cleanLine(error));
}

function unwrapTransientInterruptWrapper(text: string): string {
  const m = text.match(/^Temporary Gmail delivery interruption \((.+)\)\.?$/i);
  return m?.[1]?.trim() || text;
}

/** True when a failed row represents a permanently unfixable blocker (exhausted email hunt or opted-out/replied). */
export function isFailureUnfixable(
  message: Pick<Message, "status" | "error" | "last_send_error" | "gatekeeper_report" | "to_email">,
  leadEmail?: string | null,
): boolean {
  const report =
    message.gatekeeper_report && typeof message.gatekeeper_report === "object"
      ? (message.gatekeeper_report as unknown as Record<string, unknown>)
      : null;
  if (report?.cantBeFixed === true) return true;
  if (report?.failureCategory === "suppressed_or_replied") return true;
  if (report?.failureCategory === "spam_blocked") return true;
  const combined = [
    typeof report?.cantBeFixedReason === "string" ? report.cantBeFixedReason : "",
    typeof report?.failureReason === "string" ? report.failureReason : "",
    message.last_send_error ?? "",
    message.error ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  if (PERMANENT_UNFIXABLE_RE.test(combined)) return true;
  const diag = classifySendFailure(message.last_send_error || message.error, {
    email: message.to_email || leadEmail,
    isBounce: message.status === "bounced",
  });
  return diag.failureCategory === "suppressed_or_replied" || diag.failureCategory === "spam_blocked";
}

/**
 * Classify any send/bounce/dispatch error into a plain-English reason and
 * concrete recommended action. Never returns null.
 */
export function classifySendFailure(
  error: unknown,
  context: ClassifyFailureContext = {},
): SendFailureDiagnosis {
  const rawDetail = cleanLine(error);
  const email = String(context.bouncedEmail || context.email || "")
    .trim()
    .toLowerCase();
  const bouncedEmails = normalizeEmailList([
    ...(context.bouncedEmails ?? []),
    context.bouncedEmail ?? undefined,
  ]);
  const bouncedEmail = bouncedEmails[0] || (context.isBounce && email ? email : undefined);

  // 1. Replied / opted out / suppressed
  if (
    /\b(?:replied|already replied|opted?\s*out|unsubscribed|suppressed|suppression list|do not contact|converted)\b/i.test(
      rawDetail,
    )
  ) {
    return {
      failureCategory: "suppressed_or_replied",
      failureReason: "Prospect already replied or opted out.",
      recommendedAction: "Do not resend — archive or review conversation.",
      ...(bouncedEmail ? { bouncedEmail } : {}),
      ...(bouncedEmails.length ? { bouncedEmails } : {}),
    };
  }

  // 1b. Spam-filter / policy block at the receiver. Checked before the
  // invalid-address branch: a 550 spam rejection also says "rejected", but
  // the address may be perfectly valid — the sender is the problem.
  if (SPAM_BLOCKED_RE.test(rawDetail)) {
    return {
      failureCategory: "spam_blocked",
      failureReason:
        "Blocked by the receiver's spam filter — this is a sender reputation/authentication problem, not a bad address. Do not resend the same email from the same sender.",
      recommendedAction:
        "Do not retry. Check SPF, DKIM and DMARC for the sending domain and the sender's reputation, fix authentication first, and only then write a fresh email.",
      cantBeFixed: true,
      cantBeFixedReason:
        "Spam-filter blocked: suppressed from auto-retry so the same sender/content is never resent.",
      ...(bouncedEmail ? { bouncedEmail } : {}),
      ...(bouncedEmails.length ? { bouncedEmails } : {}),
    };
  }

  // 2. Gmail auth / token expired / insufficient scopes
  if (
    /\b(?:invalid_grant|unauthorized|unauthenticated|insufficient authentication scopes|expired|revoked|not connected|connect google|reconnect google|reconnect gmail)\b|\b40[13]\b/i.test(
      rawDetail,
    )
  ) {
    return {
      failureCategory: "gmail_auth",
      failureReason: "Gmail connection expired or disconnected.",
      recommendedAction: "Reconnect Google in Integrations, then click Fix & Re-run.",
    };
  }

  // 3. Invalid / bounced / unverified email address
  if (
    context.isBounce ||
    /\b(?:bounced?|address not found|550[\s-]?5\.1\.1|user unknown|recipient address rejected|mailbox unavailable|does not exist|domain couldn['’]?t be found|no live mail servers|no valid email|no verified email|missing (?:a )?(?:valid |usable )?(?:recipient|email)|missing email|invalid (?:recipient )?email|guessed|synthetic|placeholder|not valid|could not verify current email|needs contact verification)\b/i.test(
      rawDetail,
    )
  ) {
    const labelEmail = bouncedEmail || email || "unknown address";
    const isExplicitBounce =
      context.isBounce || /\b(?:bounced?|address not found|550[\s-]?5\.1\.1|user unknown|recipient address rejected|mailbox unavailable|does not exist)\b/i.test(rawDetail);

    const failureReason = isExplicitBounce
      ? rawDetail && /bounced/i.test(rawDetail)
        ? rawDetail.includes(labelEmail)
          ? rawDetail
          : `${rawDetail}: ${labelEmail}`
        : `Email address bounced (Address not found): ${labelEmail}`
      : `Incorrect or undeliverable email address (${labelEmail})`;

    return {
      failureCategory: "invalid_email",
      failureReason,
      recommendedAction: isExplicitBounce
        ? "Automatically find a valid email from their website and re-send or schedule."
        : "Find a valid email on their website/online, replace it, and resend or schedule.",
      ...(bouncedEmail ? { bouncedEmail } : {}),
      ...(bouncedEmails.length ? { bouncedEmails } : {}),
    };
  }

  // 4. Protocol / Gatekeeper / copy / research / qualification
  if (
    (context.gatekeeperReasons && context.gatekeeperReasons.length > 0) ||
    COPY_OR_PROTOCOL_ERROR_RE.test(rawDetail)
  ) {
    const specific =
      context.gatekeeperReasons?.find((r) => Boolean(r && r.trim()))?.trim() ||
      unwrapTransientInterruptWrapper(rawDetail) ||
      "Greeting or copy failed send protocol";
    return {
      failureCategory: "protocol_or_copy",
      failureReason: specific,
      recommendedAction: "Auto-repair the email copy/greeting and resend or schedule.",
    };
  }

  // 5. Transient Gmail / network / rate limit / daily cap
  const detail = rawDetail || "unexpected delivery error";
  return {
    failureCategory: "transient_send",
    failureReason: `Temporary Gmail delivery interruption (${detail}).`,
    recommendedAction: "Verify email & retry sending or schedule for the next slot.",
  };
}

/** Merge structured failure metadata safely into existing `messages.gatekeeper_report` JSONB. */
export function mergeDiagnosisIntoGatekeeperReport(
  existingReport: unknown,
  diagnosis: SendFailureDiagnosis,
): Record<string, unknown> {
  const base =
    existingReport && typeof existingReport === "object" && !Array.isArray(existingReport)
      ? { ...(existingReport as Record<string, unknown>) }
      : {};
  const merged: Record<string, unknown> = {
    ...base,
    failureCategory: diagnosis.failureCategory,
    failureReason: diagnosis.failureReason,
    recommendedAction: diagnosis.recommendedAction,
    ...(diagnosis.bouncedEmail ? { bouncedEmail: diagnosis.bouncedEmail } : {}),
    ...(diagnosis.bouncedEmails?.length
      ? {
          bouncedEmails: normalizeEmailList([
            ...((Array.isArray(base.bouncedEmails) ? base.bouncedEmails : []) as string[]),
            ...diagnosis.bouncedEmails,
          ]),
        }
      : {}),
  };
  if (diagnosis.cantBeFixed) {
    merged.cantBeFixed = true;
    if (diagnosis.cantBeFixedReason) {
      merged.cantBeFixedReason = diagnosis.cantBeFixedReason;
    }
  } else if (diagnosis.cantBeFixed === false) {
    delete merged.cantBeFixed;
    delete merged.cantBeFixedReason;
  }
  if (Array.isArray(diagnosis.fixesApplied)) {
    merged.fixesApplied = diagnosis.fixesApplied;
  }
  return merged;
}

/** Read or derive the structured diagnosis for any failed/bounced message row. */
export function readFailureDiagnosisFromMessage(
  message: Pick<Message, "status" | "error" | "last_send_error" | "gatekeeper_report" | "to_email">,
  leadEmail?: string | null,
): SendFailureDiagnosis {
  const report =
    message.gatekeeper_report && typeof message.gatekeeper_report === "object"
      ? (message.gatekeeper_report as unknown as Record<string, unknown>)
      : null;

  const category = report?.failureCategory;
  const reason = typeof report?.failureReason === "string" ? report.failureReason.trim() : "";
  const action = typeof report?.recommendedAction === "string" ? report.recommendedAction.trim() : "";
  const bouncedEmail = typeof report?.bouncedEmail === "string" ? report.bouncedEmail.trim() : undefined;
  const bouncedEmails = Array.isArray(report?.bouncedEmails)
    ? normalizeEmailList(report.bouncedEmails as string[])
    : bouncedEmail
      ? [bouncedEmail]
      : undefined;
  const inferredUnfixable =
    report?.cantBeFixed === true ||
    category === "suppressed_or_replied" ||
    category === "spam_blocked" ||
    SPAM_BLOCKED_RE.test([message.last_send_error ?? "", message.error ?? ""].join(" ")) ||
    PERMANENT_UNFIXABLE_RE.test(
      [reason, message.last_send_error ?? "", message.error ?? ""].filter(Boolean).join(" "),
    );
  const cantBeFixed = inferredUnfixable;
  const cantBeFixedReason =
    typeof report?.cantBeFixedReason === "string"
      ? report.cantBeFixedReason.trim()
      : inferredUnfixable
        ? reason || message.last_send_error || message.error || undefined
        : undefined;
  const fixesApplied = Array.isArray(report?.fixesApplied)
    ? (report.fixesApplied as unknown[]).map((v) => String(v ?? "").trim()).filter(Boolean)
    : undefined;

  if (
    (category === "spam_blocked" ||
      category === "invalid_email" ||
      category === "protocol_or_copy" ||
      category === "gmail_auth" ||
      category === "transient_send" ||
      category === "suppressed_or_replied") &&
    reason &&
    action
  ) {
    // Self-heal legacy rows stored before spam blocks had their own category.
    if (
      category !== "spam_blocked" &&
      SPAM_BLOCKED_RE.test([message.last_send_error ?? "", message.error ?? ""].join(" "))
    ) {
      return classifySendFailure(message.last_send_error || message.error, {
        email: message.to_email || leadEmail,
        bouncedEmail,
        bouncedEmails,
        isBounce: message.status === "bounced",
      });
    }
    // Self-heal legacy rows that misclassified copy/bridge errors as transient_send.
    if (category === "transient_send" && COPY_OR_PROTOCOL_ERROR_RE.test(reason)) {
      const cleanedCopyReason = unwrapTransientInterruptWrapper(reason);
      return {
        failureCategory: "protocol_or_copy",
        failureReason: cleanedCopyReason,
        recommendedAction: "Auto-repair the email copy/greeting and resend or schedule.",
        ...(bouncedEmail ? { bouncedEmail } : {}),
        ...(bouncedEmails?.length ? { bouncedEmails } : {}),
        ...(cantBeFixed ? { cantBeFixed: true } : {}),
        ...(cantBeFixedReason ? { cantBeFixedReason } : {}),
        ...(fixesApplied?.length ? { fixesApplied } : {}),
      };
    }
    return {
      failureCategory: category,
      failureReason: reason,
      recommendedAction: action,
      ...(bouncedEmail ? { bouncedEmail } : {}),
      ...(bouncedEmails?.length ? { bouncedEmails } : {}),
      ...(cantBeFixed ? { cantBeFixed: true } : {}),
      ...(cantBeFixedReason ? { cantBeFixedReason } : {}),
      ...(fixesApplied?.length ? { fixesApplied } : {}),
    };
  }

  const derived = classifySendFailure(message.last_send_error || message.error, {
    email: message.to_email || leadEmail,
    bouncedEmail,
    bouncedEmails,
    isBounce: message.status === "bounced",
  });
  return {
    ...derived,
    ...(cantBeFixed ? { cantBeFixed: true } : {}),
    ...(cantBeFixedReason ? { cantBeFixedReason } : {}),
    ...(fixesApplied?.length ? { fixesApplied } : {}),
  };
}

/** Read previously bounced emails stored on a lead (in `research.bounced_emails` or `notes`/`extra`). */
export function getLeadBouncedEmails(
  lead: Pick<Lead, "research" | "notes" | "extra"> | { research?: unknown; notes?: string | null; extra?: string | null } | null | undefined,
): string[] {
  if (!lead) return [];
  const found: string[] = [];
  const research = lead.research as (ResearchResult & { bounced_emails?: unknown }) | null | undefined;
  if (research && Array.isArray(research.bounced_emails)) {
    found.push(...research.bounced_emails.map((v) => String(v ?? "")));
  }
  for (const blob of [lead.notes, lead.extra]) {
    if (typeof blob !== "string" || !blob) continue;
    const matches = blob.matchAll(/\[bounced:\s*([^\]]+)\]/gi);
    for (const match of matches) {
      if (match[1]) found.push(...match[1].split(/[\s,;]+/));
    }
  }
  return normalizeEmailList(found);
}

/** Append a bounced email to `lead.research.bounced_emails` without touching `lead.website`. */
export function appendLeadBouncedEmailToResearch(
  lead: Pick<Lead, "research" | "business" | "industry" | "notes" | "extra"> | null | undefined,
  bouncedEmails: string | string[],
): ResearchResult & { bounced_emails: string[] } {
  const list = Array.isArray(bouncedEmails) ? bouncedEmails : [bouncedEmails];
  const merged = normalizeEmailList([...getLeadBouncedEmails(lead), ...list]);
  const existing = lead?.research;
  if (existing && typeof existing === "object") {
    return {
      ...existing,
      bounced_emails: merged,
    };
  }
  return {
    business_name_confirmed: Boolean(lead?.business),
    industry: lead?.industry ?? "",
    summary: "",
    website_status: "not_checked",
    website_facts: [],
    verified_facts: [],
    findings: [],
    inferences: [],
    opportunities: [],
    recommended_angle: "",
    confidence: 0,
    insufficient_data: true,
    notes: "",
    bounced_emails: merged,
  };
}
