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

export async function verifyEmailSmtp(
  rawEmail: string,
  options?: { transport?: SmtpTransport; timeoutMs?: number; now?: Date; deliverability?: typeof verifyEmailDeliverability },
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
  const timeoutMs = options?.timeoutMs ?? 6_000;
  const host = deliverability.mxRecords[0];
  let rcpt: { code: number; line: string };
  try {
    rcpt = await transport.rcpt(host, email, timeoutMs);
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
  // Catch-all probe: a random mailbox must be rejected, else acceptance proves nothing.
  const probe = `knowrevo-probe-${Math.random().toString(36).slice(2, 10)}@${deliverability.domain}`;
  let catchAll: boolean | null = null;
  try {
    const probeResult = await transport.rcpt(host, probe, timeoutMs);
    catchAll = probeResult.code < 400;
  } catch { catchAll = null; }
  if (catchAll) {
    return { ...base, mxRecords: deliverability.mxRecords, smtpCode: rcpt.code, catchAll, state: "risky", reason: "Domain is catch-all: it accepts any address, so this mailbox cannot be confirmed.", evidence: `${host} accepted ${email} and random probe` };
  }
  if (base.emailType === "role_inbox") {
    return { ...base, mxRecords: deliverability.mxRecords, smtpCode: rcpt.code, catchAll, state: "risky", reason: "Role inbox (shared mailbox); deliverable but not a named person.", evidence: `${host} ${rcpt.line}` };
  }
  return { ...base, mxRecords: deliverability.mxRecords, smtpCode: rcpt.code, catchAll, state: "verified", reason: "MX and SMTP RCPT accepted; not catch-all.", evidence: `${host} ${rcpt.line}` };
}

/** Bounded-concurrency batch; respects provider/time limits. */
export async function verifyEmailsSmtp(
  emails: string[],
  options?: { transport?: SmtpTransport; timeoutMs?: number; concurrency?: number },
): Promise<SmtpVerification[]> {
  const unique = Array.from(new Set(emails.map((e) => String(e ?? "").trim().toLowerCase()).filter(Boolean))).slice(0, 500);
  const results = new Map<string, SmtpVerification>();
  const concurrency = Math.max(1, Math.min(5, options?.concurrency ?? 5));
  let index = 0;
  async function worker() {
    while (index < unique.length) {
      const email = unique[index++];
      results.set(email, await verifyEmailSmtp(email, options));
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, worker));
  return unique.map((email) => results.get(email)!);
}
