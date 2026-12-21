import { connect } from "node:net";
import { verifyEmailDeliverability } from "../search/emailVerify";
import { classifyEmailType } from "../search/emailClassify";

/**
 * Import-time email verification (2026-12-21 direction): every sheet
 * prospect is verified BEFORE being added as a sendable prospect.
 * Syntax -> disposable/placeholder -> domain MX -> SMTP handshake
 * (EHLO/MAIL FROM/RCPT TO, no message sent) -> catch-all probe.
 * Honest states only: verified | risky | unverifiable | invalid, each
 * with evidence and a timestamp. Nothing here invents verification:
 * a timeout or blocked port 25 is "unverifiable", never "verified".
 *
 * Timing budget (live fix 2026-12-21): the route runs under a 60s
 * maxDuration, so a batch must never hang past it. Per-email SMTP
 * timeout ~4s, concurrency 10, and an overall ~50s deadline after
 * which unfinished addresses return as unverifiable/timeout partial
 * results instead of the function being killed with nothing.
 */

export type EmailVerificationState = "verified" | "risky" | "unverifiable" | "invalid";

export interface SmtpVerification {
  email: string;
  state: EmailVerificationState;
  reason: string;
  evidence: string;
  checkedAt: string;
  mxRecords: string[];
  emailType: string;
  catchAll: boolean | null;
  smtpCode: number | null;
}

/** Per-email SMTP handshake budget. */
export const VERIFY_PER_EMAIL_TIMEOUT_MS = 4_000;
/** Parallel SMTP handshakes per batch. */
export const VERIFY_CONCURRENCY = 10;
/** Overall batch deadline; stays safely under the route's 60s maxDuration. */
export const VERIFY_DEADLINE_MS = 50_000;
/** Minimum time left before a catch-all probe is worth starting. */
const CATCH_ALL_MIN_REMAINING_MS = 250;

/** Provider seam: when SMTP egress (port 25) is blocked by the host, a
 * verification provider can implement SmtpTransport / replace this module's
 * transport without changing callers or states. Until then, blocked SMTP
 * honestly reports "unverifiable" — never faked as verified. */
export function smtpTransportFromEnv(): SmtpTransport | null {
  // Reserved: EMAIL_VERIFICATION_PROVIDER_URL/API key wiring lands here.
  return null;
}

/** Transport seam for tests: returns SMTP reply codes for RCPT probes. */
export interface SmtpTransport {
  rcpt(host: string, email: string, timeoutMs: number): Promise<{ code: number; line: string }>;
}

const defaultTransport: SmtpTransport = {
  rcpt(host, email, timeoutMs) {
    return new Promise((resolve, reject) => {
      const socket = connect(25, host);
      let buffer = "";
      let step = 0;
      const timer = setTimeout(() => { socket.destroy(); reject(new Error("SMTP timeout")); }, timeoutMs);
      const send = (line: string) => socket.write(`${line}\r\n`);
      socket.on("error", (err) => { clearTimeout(timer); reject(err); });
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split("\r\n").filter(Boolean);
        const last = lines[lines.length - 1] ?? "";
        if (!/^\d{3} /.test(last)) return; // multiline reply still arriving
        const code = Number(last.slice(0, 3));
        buffer = "";
        if (step === 0) { step = 1; send("EHLO knowrevo.site"); }
        else if (step === 1) { step = 2; send("MAIL FROM:<verify@knowrevo.site>"); }
        else if (step === 2) { step = 3; send(`RCPT TO:<${email}>`); }
        else {
          clearTimeout(timer);
          send("QUIT");
          socket.end();
          resolve({ code, line: last.slice(0, 200) });
        }
      });
    });
  },
};

export interface VerifyEmailOptions {
  transport?: SmtpTransport;
  timeoutMs?: number;
  now?: Date;
  deliverability?: typeof verifyEmailDeliverability;
  /** Absolute epoch-ms deadline; SMTP/probe budgets shrink to fit it. */
  deadlineAt?: number;
}

function deadlineResult(
  base: { email: string; checkedAt: string; mxRecords: string[]; emailType: string; catchAll: null; smtpCode: null },
  evidence: string,
): SmtpVerification {
  return {
    ...base,
    state: "unverifiable",
    reason: "Verification deadline reached before this mailbox could be checked (timeout); not confirmed. Re-run to retry.",
    evidence,
  };
}

export async function verifyEmailSmtp(
  rawEmail: string,
  options?: VerifyEmailOptions,
): Promise<SmtpVerification> {
  const email = String(rawEmail ?? "").trim().toLowerCase();
  const checkedAt = (options?.now ?? new Date()).toISOString();
  const base = { email, checkedAt, mxRecords: [] as string[], emailType: classifyEmailType(email), catchAll: null, smtpCode: null };
  const deliverability = await (options?.deliverability ?? verifyEmailDeliverability)(email).catch(() => null);
  if (!deliverability || !deliverability.syntaxValid) {
    return { ...base, state: "invalid", reason: "Invalid email syntax.", evidence: deliverability?.reason ?? "syntax check failed" };
  }
  if (deliverability.disposable) {
    return { ...base, state: "invalid", reason: "Disposable or placeholder domain.", evidence: deliverability.reason ?? email };
  }
  if (!deliverability.mxVerified) {
    return { ...base, state: "invalid", reason: `Domain has no live MX mail servers.`, evidence: deliverability.reason ?? deliverability.domain };
  }
  const transport = options?.transport ?? defaultTransport;
  const timeoutMs = options?.timeoutMs ?? VERIFY_PER_EMAIL_TIMEOUT_MS;
  const host = deliverability.mxRecords[0];
  const remainingMs = () =>
    options?.deadlineAt === undefined ? timeoutMs : options.deadlineAt - Date.now();
  if (remainingMs() <= 0) {
    return deadlineResult({ ...base, mxRecords: deliverability.mxRecords }, `${host}: deadline before SMTP handshake`);
  }
  let rcpt: { code: number; line: string };
  try {
    rcpt = await transport.rcpt(host, email, Math.max(1, Math.min(timeoutMs, remainingMs())));
  } catch (err) {
    return {
      ...base, mxRecords: deliverability.mxRecords, state: "unverifiable",
      reason: "SMTP handshake could not be completed (timeout or port 25 blocked); mailbox not confirmed.",
      evidence: `${host}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (rcpt.code >= 500) {
    return { ...base, mxRecords: deliverability.mxRecords, smtpCode: rcpt.code, state: "invalid", reason: "SMTP server rejected this mailbox.", evidence: `${host} ${rcpt.line}` };
  }
  if (rcpt.code >= 400) {
    return { ...base, mxRecords: deliverability.mxRecords, smtpCode: rcpt.code, state: "risky", reason: "SMTP server deferred verification (greylisting or rate limit); mailbox unconfirmed.", evidence: `${host} ${rcpt.line}` };
  }
  if (rcpt.code !== 250) {
    // 251/252 etc. accept without confirming the mailbox; no probe is run.
    return { ...base, mxRecords: deliverability.mxRecords, smtpCode: rcpt.code, state: "risky", reason: "SMTP server accepted without confirming this mailbox; unconfirmed.", evidence: `${host} ${rcpt.line}` };
  }
  // Catch-all probe: a random mailbox must be rejected, else acceptance
  // proves nothing. Only after a 250, and only when time permits — if the
  // probe cannot run, the mailbox stays unconfirmed (risky), never verified.
  if (remainingMs() < CATCH_ALL_MIN_REMAINING_MS) {
    return { ...base, mxRecords: deliverability.mxRecords, smtpCode: rcpt.code, state: "risky", reason: "SMTP accepted this mailbox, but the catch-all probe was skipped (verification deadline); unconfirmed.", evidence: `${host} ${rcpt.line}; probe skipped, deadline` };
  }
  const probe = `knowrevo-probe-${Math.random().toString(36).slice(2, 10)}@${deliverability.domain}`;
  let catchAll: boolean | null = null;
  try {
    const probeResult = await transport.rcpt(host, probe, Math.max(1, Math.min(timeoutMs, remainingMs())));
    catchAll = probeResult.code < 400;
  } catch { catchAll = null; }
  if (catchAll === null) {
    return { ...base, mxRecords: deliverability.mxRecords, smtpCode: rcpt.code, catchAll, state: "risky", reason: "SMTP accepted this mailbox, but the catch-all probe could not be completed; unconfirmed.", evidence: `${host} ${rcpt.line}; probe failed` };
  }
  if (catchAll) {
    return { ...base, mxRecords: deliverability.mxRecords, smtpCode: rcpt.code, catchAll, state: "risky", reason: "Domain is catch-all: it accepts any address, so this mailbox cannot be confirmed.", evidence: `${host} accepted ${email} and random probe` };
  }
  if (base.emailType === "role_inbox") {
    return { ...base, mxRecords: deliverability.mxRecords, smtpCode: rcpt.code, catchAll, state: "risky", reason: "Role inbox (shared mailbox); deliverable but not a named person.", evidence: `${host} ${rcpt.line}` };
  }
  return { ...base, mxRecords: deliverability.mxRecords, smtpCode: rcpt.code, catchAll, state: "verified", reason: "MX and SMTP RCPT accepted; not catch-all.", evidence: `${host} ${rcpt.line}` };
}

export interface VerifyEmailsOptions {
  transport?: SmtpTransport;
  timeoutMs?: number;
  concurrency?: number;
  deliverability?: typeof verifyEmailDeliverability;
  /** Overall batch budget; unfinished addresses return as timeout partials. */
  deadlineMs?: number;
}

export interface VerifyEmailsDetailed {
  results: SmtpVerification[];
  /** True when the deadline cut the batch short. */
  partial: boolean;
  /** Addresses returned as unverifiable because the deadline hit. */
  timedOutCount: number;
  elapsedMs: number;
  deadlineMs: number;
}

/**
 * Bounded-concurrency batch with a hard overall deadline. Every input
 * address always gets a result row: anything unfinished at the deadline
 * is unverifiable/timeout, so callers never hang or lose the whole chunk.
 */
export async function verifyEmailsSmtpDetailed(
  emails: string[],
  options?: VerifyEmailsOptions,
): Promise<VerifyEmailsDetailed> {
  const startedAt = Date.now();
  const deadlineMs = Math.max(1, options?.deadlineMs ?? VERIFY_DEADLINE_MS);
  const deadlineAt = startedAt + deadlineMs;
  const unique = Array.from(new Set(emails.map((e) => String(e ?? "").trim().toLowerCase()).filter(Boolean))).slice(0, 500);
  const results = new Map<string, SmtpVerification>();
  const timedOut = new Set<string>();
  const concurrency = Math.max(1, Math.min(20, options?.concurrency ?? VERIFY_CONCURRENCY));
  let index = 0;

  const timeoutRow = (email: string): SmtpVerification => {
    timedOut.add(email);
    return deadlineResult(
      {
        email,
        checkedAt: new Date().toISOString(),
        mxRecords: [],
        emailType: classifyEmailType(email),
        catchAll: null,
        smtpCode: null,
      },
      `deadline ${deadlineMs}ms reached`,
    );
  };

  async function worker() {
    while (index < unique.length) {
      const email = unique[index++];
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        results.set(email, timeoutRow(email));
        continue;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const check = verifyEmailSmtp(email, { ...options, deadlineAt });
      // The loser of the race must never surface as an unhandled rejection.
      check.catch(() => undefined);
      const raced = await Promise.race([
        check,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), remaining);
        }),
      ]);
      if (timer) clearTimeout(timer);
      results.set(email, raced ?? timeoutRow(email));
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, worker));
  return {
    results: unique.map((email) => results.get(email) ?? timeoutRow(email)),
    partial: timedOut.size > 0,
    timedOutCount: timedOut.size,
    elapsedMs: Date.now() - startedAt,
    deadlineMs,
  };
}

/** Bounded-concurrency batch; respects provider/time limits. */
export async function verifyEmailsSmtp(
  emails: string[],
  options?: VerifyEmailsOptions,
): Promise<SmtpVerification[]> {
  return (await verifyEmailsSmtpDetailed(emails, options)).results;
}
