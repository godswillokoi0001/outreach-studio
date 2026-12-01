/**
 * Shared Gmail bounce / NDR (Non-Delivery Report) detector.
 *
 * One strict source of truth used by:
 * - Gmail reply sync (to block bounces from ever entering Conversations / Replies)
 * - Existing reply cleanup (to purge false bounce rows and revert false 'replied' leads)
 * - Server bounce reconciliation (`syncGmailBounces`)
 * - Pre-send recipient deliverability evidence (`extractBounceEvidence`)
 */

export interface BounceDetectionInput {
  from?: string | null;
  subject?: string | null;
  snippet?: string | null;
  body?: string | null;
  headers?: Record<string, string | undefined> | null;
}

export interface BounceDetectionResult {
  isBounce: boolean;
  bouncedRecipients: string[];
  reason: string;
}

const DAEMON_FROM_RE =
  /(?:mailer-daemon|postmaster|mail-delivery|delivery-subsystem|mail\s+delivery\s+subsystem|noreply[^@]*bounce|no-reply[^@]*bounce|returned-mail)/i;

const BOUNCE_SUBJECT_RE =
  /delivery\s+status\s+notification|undeliverable|undelivered\s+mail\s+returned|mail\s+delivery\s+failed|returned\s+mail|failure\s+notice|address\s+not\s+found/i;

const BOUNCE_BODY_RE =
  /address\s+not\s+found|550[\s-]?5\.1\.1|user\s+unknown|recipient\s+address\s+rejected|mailbox\s+unavailable|does\s+not\s+exist|domain\s+couldn['’]?t\s+be\s+found|message\s+blocked|delivery\s+status\s+notification|undelivered\s+mail\s+returned/i;

const AUTO_SUBMITTED_RE = /auto-(?:replied|generated)/i;
const DELIVERY_REPORT_CT_RE = /multipart\/report|report-type\s*=\s*["']?delivery-status["']?/i;

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const DAEMON_ADDRESS_RE =
  /^(?:mailer-daemon|postmaster|no-?reply|do-?not-?reply|delivery-subsystem|returned-mail|bounce[^@]*)@/i;

function normalizedHeaders(headers?: Record<string, string | undefined> | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === "string" && v.trim()) out[k.toLowerCase()] = v.trim();
  }
  return out;
}

function sanitizeExtractedEmail(raw: string | null | undefined): string {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/^<|>$/g, "")
    .replace(/^mailto:/i, "")
    .replace(/[.,;:]+$/, "")
    .toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(cleaned)) return "";
  if (DAEMON_ADDRESS_RE.test(cleaned)) return "";
  return cleaned;
}

function extractTargetedRecipients(text: string, headers: Record<string, string>): string[] {
  const found: string[] = [];
  const push = (raw: string | null | undefined) => {
    const email = sanitizeExtractedEmail(raw);
    if (email && !found.includes(email)) found.push(email);
  };

  for (const key of ["x-failed-recipients", "final-recipient", "original-recipient"]) {
    const val = headers[key];
    if (!val) continue;
    for (const part of val.split(/[,;\s]+/)) {
      const stripped = part.replace(/^rfc822;/i, "");
      for (const m of stripped.match(EMAIL_RE) ?? []) push(m);
    }
  }

  const targetedPatterns = [
    /Final-Recipient:\s*(?:rfc822;\s*)?([^\s<>;"']+@[^\s<>;"']+)/gi,
    /Original-Recipient:\s*(?:rfc822;\s*)?([^\s<>;"']+@[^\s<>;"']+)/gi,
    /X-Failed-Recipients:\s*([^\r\n]+)/gi,
    /Your message wasn['’]t delivered to\s+([^\s<>,"'\r\n]+@[a-z0-9.-]+\.[a-z]{2,})/gi,
    /wasn['’]t delivered to\s+([^\s<>,"'\r\n]+@[a-z0-9.-]+\.[a-z]{2,})/gi,
    /The following address(?:es)? failed:\s*([^\s<>,"'\r\n]+@[a-z0-9.-]+\.[a-z]{2,})/gi,
    /Delivery to the following recipient(?:s)? failed(?: permanently)?:\s*([^\s<>,"'\r\n]+@[a-z0-9.-]+\.[a-z]{2,})/gi,
  ];

  for (const re of targetedPatterns) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const segment = match[1] ?? "";
      for (const addr of segment.match(EMAIL_RE) ?? []) push(addr);
    }
  }

  if (found.length > 0) return found.slice(0, 12);

  // Fallback: collect non-daemon email addresses mentioned in the bounce body.
  for (const addr of text.match(EMAIL_RE) ?? []) push(addr);
  return found.slice(0, 12);
}

function parseBounceReason(combined: string): string {
  if (/address\s+not\s+found|address\s+couldn['’]?t\s+be\s+found/i.test(combined)) {
    return "Invalid email address (bounced: Address not found)";
  }
  if (/550[\s-]?5\.1\.1/i.test(combined)) {
    return "Invalid email address (bounced: 550 5.1.1 — recipient mailbox does not exist)";
  }
  if (/recipient\s+address\s+rejected/i.test(combined)) {
    return "Invalid email address (bounced: Recipient address rejected)";
  }
  if (/user\s+unknown|mailbox\s+unavailable|does\s+not\s+exist/i.test(combined)) {
    return "Invalid email address (bounced: Mailbox does not exist or is unavailable)";
  }
  if (/domain\s+couldn['’]?t\s+be\s+found/i.test(combined)) {
    return "Invalid email address (bounced: Recipient domain could not be found)";
  }
  if (/message\s+blocked/i.test(combined)) {
    return "Delivery blocked by recipient mail server (bounced: Message blocked)";
  }
  return "Invalid email address (bounced by recipient mail server)";
}

/** Strict detector returning true for any automated bounce / NDR message. */
export function isBounceOrDaemonMessage(input: BounceDetectionInput): boolean {
  const headers = normalizedHeaders(input.headers);
  const from = [input.from, headers.from, headers["return-path"], headers.sender]
    .filter(Boolean)
    .join(" ");
  const subject = [input.subject, headers.subject].filter(Boolean).join(" ");
  const bodyAndSnippet = [input.snippet, input.body].filter(Boolean).join("\n");

  if (from && DAEMON_FROM_RE.test(from)) return true;
  if (subject && BOUNCE_SUBJECT_RE.test(subject)) return true;
  if (bodyAndSnippet && BOUNCE_BODY_RE.test(bodyAndSnippet)) return true;

  const autoSubmitted = headers["auto-submitted"] ?? "";
  const contentType = headers["content-type"] ?? "";
  if (AUTO_SUBMITTED_RE.test(autoSubmitted) && DELIVERY_REPORT_CT_RE.test(contentType)) {
    return true;
  }

  // Also check if raw header lines appear inside a serialized body/snippet.
  if (
    /Auto-Submitted:\s*auto-(?:replied|generated)/i.test(bodyAndSnippet) &&
    DELIVERY_REPORT_CT_RE.test(bodyAndSnippet)
  ) {
    return true;
  }

  return false;
}

/** Detect a bounce/NDR message, extract bounced recipient email(s), and parse the exact reason. */
export function detectBounceMessage(input: BounceDetectionInput): BounceDetectionResult {
  if (!isBounceOrDaemonMessage(input)) {
    return { isBounce: false, bouncedRecipients: [], reason: "" };
  }
  const headers = normalizedHeaders(input.headers);
  const combined = [input.subject, headers.subject, input.snippet, input.body]
    .filter(Boolean)
    .join("\n");
  const bouncedRecipients = extractTargetedRecipients(combined, headers);
  const reason = parseBounceReason(combined);
  return { isBounce: true, bouncedRecipients, reason };
}
