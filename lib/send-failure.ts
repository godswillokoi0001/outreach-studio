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
  | "missing_email"
  | "unverifiable_recipient"
  | "not_qualified"
  | "protocol_or_copy"
  | "gmail_auth"
  | "transient_send"
  | "suppressed_or_replied";

/**
 * Note on `not_qualified`: it also covers the unscored / needs-re-qualification
 * case, which research CAN clear. That variant is told apart by
 * `cantBeFixed: false` on the diagnosis, so always check the flag (or
 * `isFailureUnfixable`), not the category alone.
 */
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
  /**
   * True when the caller already ran the full address hunt (website, sitemap,
   * public web) and found nothing usable. A missing/unverifiable address is
   * then a human-only dead end (`cantBeFixed`), not another auto-retry.
   */
  searchExhausted?: boolean;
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
  /\b(?:paragraph|sentence|bridge|jumps?\s+in|no\s+connection|connection\s+to\s+the\s+first|i\s+noticed|opener|greeting|sign[- ]?off|subject|mission|protocol|gatekeeper|research|placeholder|parroted|jargon|flow|first[- ]line|call\s+ask|copy|missing\s+stored\s+research)\b/i;

/**
 * Qualification dead ends. Copy repair, address hunts and retries can never
 * clear these — only a person reviewing the lead (or deleting the email) can.
 * Checked BEFORE the copy/protocol branch: "disqualified" used to match the
 * copy regex and promise an auto-repair that could never pass.
 */
const NOT_QUALIFIED_RE =
  /\bdisqualified\b|\bnot[_ ]qualified\b|\bbelow[_ ]min[_ ]score\b|below the campaign minimum|below the minimum (?:required )?score|kill[- ]switch/i;

/**
 * Not-yet-qualified (infrastructure/research failure, never scored). Unlike a
 * true disqualification this CAN be fixed — by research and re-qualification,
 * not by rewriting copy. Must be checked before NOT_QUALIFIED_RE because the
 * infrastructure wording literally contains "not disqualified on evidence".
 */
const UNSCORED_RE =
  /not disqualified on evidence|needs research and re-qualification|has not been qualified yet|\bunscored\b|not yet (?:scored|qualified)/i;

/** No address on file at all. Research/a hunt may still find one. */
const MISSING_EMAIL_RE =
  /missing (?:a )?(?:valid |usable )?(?:recipient|email address)|(?:recipient )?email address is missing|no (?:valid |usable )?email address|has no email|no email on file|missing recipient email/i;

/**
 * An address exists but cannot be verified as real/deliverable. Requires
 * recipient/email/address context so an unverified greeting NAME (copy-fixable
 * with a safe greeting) never lands here.
 */
const UNVERIFIABLE_RECIPIENT_RE =
  /(?:recipient|email|address)[^.]{0,40}(?:could not be verified|cannot be verified|can't be verified|unverifiable|not verified)|could not verify (?:the )?(?:current )?(?:email|recipient|address)|needs contact verification|no verified email/i;

/** The address hunt already ran everywhere and found nothing usable. */
const SEARCH_EXHAUSTED_RE =
  /no valid replacement|searched [^.]*no valid|could not find (?:a )?(?:valid |verified )?(?:email|address)|no (?:valid |verified )?(?:email|address) (?:exists|was found|found)|all (?:recovery )?tiers|search exhausted|hunt exhausted/i;

const PERMANENT_UNFIXABLE_RE =
  /no valid replacement(?: email)?(?: exists| was found)|already replied or opted out|opted out or (?:was )?marked do not contact|missing prospect record|no linked prospect/i;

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

/**
 * Strong spam-block wording, safe to match inside Gatekeeper reasons (where a
 * copy critique may merely say an email "reads like spam"). The live string
 * "Email address blocked by spam filter — this usually means the recipient
 * domain blocks outreach emails, or our sender address is flagged" must
 * classify identically on every read, wherever it was stored.
 */
export const SPAM_BLOCKED_STRONG_RE =
  /blocked by (?:a |the )?(?:spam|junk|content) filter|spam filter|sender address is flagged|recipient domain blocks|550[\s-]?5\.7\.\d|5\.7\.1|message (?:was )?(?:blocked|rejected)|blocklist|blacklist|denylist|policy (?:rejection|violation)/i;

function unwrapTransientInterruptWrapper(text: string): string {
  const m = text.match(/^Temporary Gmail delivery interruption \((.+)\)\.?$/i);
  return m?.[1]?.trim() || text;
}

/**
 * True when a failed row is a human-only dead end for automation: opted
 * out/replied/suppressed, disqualified/not qualified/below the campaign
 * minimum, or a missing/unverifiable address whose hunt already ran dry.
 * Legacy rows mislabelled as copy/transient failures are re-derived from
 * their stored reason text, so a disqualified contact is never offered
 * another pointless auto-repair.
 */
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
  const diag = classifySendFailure(combined || message.last_send_error || message.error, {
    email: message.to_email || leadEmail,
    isBounce: message.status === "bounced",
  });
  return (
    diag.cantBeFixed === true ||
    diag.failureCategory === "suppressed_or_replied" ||
    diag.failureCategory === "spam_blocked"
  );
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
  // Human-only blockers are often only spelled out in the Gatekeeper reasons,
  // while the headline error stays generic ("Held by Gatekeeper").
  const gatekeeperText = (context.gatekeeperReasons ?? []).filter(Boolean).join(" ");
  const haystack = [rawDetail, gatekeeperText].filter(Boolean).join(" ");
  const searchExhausted = context.searchExhausted === true || SEARCH_EXHAUSTED_RE.test(haystack);

  // 1. Replied / opted out / suppressed / stopped — never email again. The
  // Gatekeeper-reasons side only counts explicit contact-safety wording, so a
  // copy critique mentioning a reply can never suppress a live prospect.
  if (
    /\b(?:replied|already replied|opted?\s*out|unsubscribed|suppressed|suppression list|do not contact|converted)\b|contact is (?:stopped|converted)|marked "(?:stopped|converted|suppressed|opted out|unsubscribed|do not contact)"/i.test(
      rawDetail,
    ) ||
    /already replied|opted?\s*out|unsubscribed|suppressed|do not contact|contact is (?:stopped|converted|replied)|marked "(?:stopped|converted|suppressed|opted out|unsubscribed|do not contact|replied)"/i.test(
      gatekeeperText,
    )
  ) {
    const reason = "Prospect already replied or opted out.";
    return {
      failureCategory: "suppressed_or_replied",
      failureReason: reason,
      recommendedAction:
        "Can't be fixed automatically — do not resend. Review the conversation or delete this email.",
      cantBeFixed: true,
      cantBeFixedReason: reason,
      ...(bouncedEmail ? { bouncedEmail } : {}),
      ...(bouncedEmails.length ? { bouncedEmails } : {}),
    };
  }

  // 1b. Spam-filter / policy block at the receiver. Checked before the
  // invalid-address branch: a 550 spam rejection also says "rejected", but
  // the address may be perfectly valid — the sender is the problem.
  if (SPAM_BLOCKED_RE.test(rawDetail) || SPAM_BLOCKED_STRONG_RE.test(gatekeeperText)) {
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

  // 3. Not yet qualified (unscored / infrastructure failure). Research and
  // re-qualification can fix this; copy repair cannot. Checked before the
  // disqualified branch — its wording contains "not disqualified".
  if (UNSCORED_RE.test(haystack)) {
    return {
      failureCategory: "not_qualified",
      failureReason:
        "This prospect has not been qualified yet, so the email cannot be approved or sent.",
      recommendedAction:
        "Run research and re-qualification for this lead in Leads, then check the email again. Rewriting the copy cannot fix this.",
      cantBeFixed: false,
    };
  }

  // 4. Disqualified / not qualified / below the campaign minimum. Human-only:
  // no rewrite, address hunt or retry can make this contact eligible.
  if (NOT_QUALIFIED_RE.test(haystack)) {
    const detail =
      (context.gatekeeperReasons ?? []).find((r) => NOT_QUALIFIED_RE.test(r))?.trim() ||
      (NOT_QUALIFIED_RE.test(rawDetail) ? unwrapTransientInterruptWrapper(rawDetail) : "");
    const reason = detail || "Contact is disqualified / not qualified.";
    return {
      failureCategory: "not_qualified",
      failureReason: reason,
      recommendedAction:
        "Can't be fixed automatically — the contact is disqualified or not qualified. Review the lead in Leads (re-qualify it only if the evidence changed) or delete this email.",
      cantBeFixed: true,
      cantBeFixedReason: reason,
    };
  }

  // 5. Gmail auth / token expired / insufficient scopes
  if (
    /\b(?:invalid_grant|unauthorized|unauthenticated|insufficient authentication scopes|expired|revoked|not connected|connect google|reconnect google|reconnect gmail)\b|\b40[13]\b/i.test(
      rawDetail,
    )
  ) {
    return {
      failureCategory: "gmail_auth",
      failureReason: "Gmail connection expired or disconnected.",
      recommendedAction: "Reconnect Google in Integrations, then click Fix & Re-run.",
      cantBeFixed: false,
    };
  }

  // 6. Missing email address — distinct from a wrong one. A hunt/research may
  // still find an address; once that search has run dry it is human-only.
  if (!context.isBounce && MISSING_EMAIL_RE.test(haystack)) {
    const reason = searchExhausted
      ? "No email address on file, and searching their website and the public web found no valid replacement."
      : "No email address on file for this prospect.";
    return {
      failureCategory: "missing_email",
      failureReason: reason,
      recommendedAction: searchExhausted
        ? "Can't be fixed automatically — add a verified email address in Leads, or delete this email."
        : "Fix & retry searches their website and the public web for a verified address; or add one in Leads.",
      cantBeFixed: searchExhausted,
      ...(searchExhausted ? { cantBeFixedReason: reason } : {}),
    };
  }

  // 7. Unverifiable recipient — an address exists but cannot be confirmed as
  // real. Fixable by finding a verified address, until the hunt is exhausted.
  if (!context.isBounce && UNVERIFIABLE_RECIPIENT_RE.test(haystack)) {
    const labelEmail = email || "unknown address";
    const reason = searchExhausted
      ? `Recipient email could not be verified (${labelEmail}), and searching their website and the public web found no valid replacement.`
      : `Recipient email could not be verified (${labelEmail}).`;
    return {
      failureCategory: "unverifiable_recipient",
      failureReason: reason,
      recommendedAction: searchExhausted
        ? "Can't be fixed automatically — add a verified email address in Leads, or delete this email."
        : "Fix & retry hunts for a verified address on their website/online; or add one in Leads. Do not send to the unverified address.",
      cantBeFixed: searchExhausted,
      ...(searchExhausted ? { cantBeFixedReason: reason } : {}),
      ...(bouncedEmail ? { bouncedEmail } : {}),
      ...(bouncedEmails.length ? { bouncedEmails } : {}),
    };
  }

  // 8. Invalid / bounced email address. A bare "placeholder" is copy, not an
  // address problem, so only placeholder/synthetic/guessed ADDRESSES land here.
  if (
    context.isBounce ||
    /\b(?:bounced?|address not found|550[\s-]?5\.1\.1|user unknown|recipient address rejected|mailbox unavailable|does not exist|domain couldn['’]?t be found|no live mail servers|no valid email|invalid (?:recipient )?email|(?:guessed|synthetic|placeholder) (?:email|address)|not valid)\b/i.test(
      haystack,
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
      recommendedAction: searchExhausted
        ? "Can't be fixed automatically — the address hunt already ran dry. Add a verified email address in Leads, or delete this email."
        : isExplicitBounce
          ? "Automatically find a valid email from their website and re-send or schedule."
          : "Find a valid email on their website/online, replace it, and resend or schedule.",
      cantBeFixed: searchExhausted,
      ...(searchExhausted ? { cantBeFixedReason: failureReason } : {}),
      ...(bouncedEmail ? { bouncedEmail } : {}),
      ...(bouncedEmails.length ? { bouncedEmails } : {}),
    };
  }

  // 9. Protocol / Gatekeeper / copy / research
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
      cantBeFixed: false,
    };
  }

  // 10. Transient Gmail / network / rate limit / daily cap
  const detail = rawDetail || "unexpected delivery error";
  return {
    failureCategory: "transient_send",
    failureReason: `Temporary Gmail delivery interruption (${detail}).`,
    recommendedAction: "Verify email & retry sending or schedule for the next slot.",
    cantBeFixed: false,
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
  // A spam block is sticky: a later diagnosis that clears cantBeFixed must
  // never resurrect the row as auto-fixable (the Failed tab flipped between
  // "needs a person" and "all auto-fixable" across reads).
  const stickySpam =
    diagnosis.failureCategory === "spam_blocked" || base.failureCategory === "spam_blocked";
  if (stickySpam) {
    merged.failureCategory = "spam_blocked";
    merged.cantBeFixed = true;
    merged.cantBeFixedReason =
      diagnosis.cantBeFixedReason ||
      (typeof base.cantBeFixedReason === "string" ? base.cantBeFixedReason : "") ||
      "Spam-filter blocked: suppressed from auto-retry so the same sender/content is never resent.";
  } else if (diagnosis.cantBeFixed) {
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
  const combinedText = [reason, message.last_send_error ?? "", message.error ?? ""]
    .filter(Boolean)
    .join(" ");
  // Re-derive from the stored words: legacy rows labelled copy/transient/invalid
  // whose reason actually says disqualified, opted out, missing or unverifiable
  // must read back as what they are, not what they were first called.
  const reclassified = classifySendFailure(combinedText, {
    email: message.to_email || leadEmail,
    bouncedEmail,
    bouncedEmails,
    isBounce: message.status === "bounced",
  });
  const inferredUnfixable =
    report?.cantBeFixed === true ||
    category === "suppressed_or_replied" ||
    category === "spam_blocked" ||
    reclassified.cantBeFixed === true ||
    SPAM_BLOCKED_RE.test([message.last_send_error ?? "", message.error ?? ""].join(" ")) ||
    PERMANENT_UNFIXABLE_RE.test(combinedText);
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

  const knownCategory =
    category === "spam_blocked" ||
    category === "invalid_email" ||
    category === "missing_email" ||
    category === "unverifiable_recipient" ||
    category === "not_qualified" ||
    category === "protocol_or_copy" ||
    category === "gmail_auth" ||
    category === "transient_send" ||
    category === "suppressed_or_replied";

  // Self-heal legacy mislabels: a human-only blocker (incl. spam blocks
  // stored before they had their own category), or a missing/unverifiable
  // address filed under invalid_email, wins over the stored category.
  const reclassifiedWins =
    reclassified.failureCategory !== category &&
    ((reclassified.cantBeFixed === true &&
      (reclassified.failureCategory === "not_qualified" ||
        reclassified.failureCategory === "suppressed_or_replied" ||
        reclassified.failureCategory === "spam_blocked")) ||
      (category === "invalid_email" &&
        (reclassified.failureCategory === "missing_email" ||
          reclassified.failureCategory === "unverifiable_recipient")));
  if (reclassifiedWins) {
    return {
      ...reclassified,
      ...(bouncedEmail && !reclassified.bouncedEmail ? { bouncedEmail } : {}),
      ...(bouncedEmails?.length && !reclassified.bouncedEmails ? { bouncedEmails } : {}),
      ...(cantBeFixed ? { cantBeFixed: true } : {}),
      ...(cantBeFixedReason ? { cantBeFixedReason } : {}),
      ...(fixesApplied?.length ? { fixesApplied } : {}),
    };
  }

  if (knownCategory && reason && action) {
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

  const derived =
    reason &&
    (reclassified.failureCategory === "not_qualified" ||
      reclassified.failureCategory === "suppressed_or_replied" ||
      reclassified.failureCategory === "spam_blocked" ||
      reclassified.failureCategory === "missing_email" ||
      reclassified.failureCategory === "unverifiable_recipient")
      ? reclassified
      : classifySendFailure(message.last_send_error || message.error || reason, {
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
