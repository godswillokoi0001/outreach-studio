/** Pure helpers for the Email Verification tool UI (paste -> verify -> import). */

export type VerificationState = "verified" | "risky" | "unverifiable" | "invalid";

export interface VerificationResultRow {
  email: string;
  state: VerificationState;
  reason: string;
  evidence?: string;
  checkedAt?: string;
  mxRecords?: string[];
  smtpCode?: number | null;
}

/**
 * Addresses per verify-emails request. Small on purpose: SMTP handshakes
 * time out at ~4s each, so 100/chunk blew the route's 60s maxDuration and
 * the whole chunk was lost (live 0/420). 20/chunk at server concurrency 10
 * finishes in ~8s worst case and progress is visible.
 */
export const VERIFY_CHUNK_SIZE = 20;
export const VERIFY_MAX_EMAILS = 2000;

/** Extract emails from pasted text / CSV content: any separator, dedupe
 * case-insensitively, preserve first-seen order. Non-email tokens ignored. */
export function parsePastedEmails(text: string): string[] {
  const found = String(text ?? "").match(/[^\s,;<>"]+@[^\s,;<>"]+/g) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of found) {
    const email = raw.trim().replace(/^[([{]+|[)\]}.]+$/g, "").toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    out.push(email);
    if (out.length >= VERIFY_MAX_EMAILS) break;
  }
  return out;
}

export function chunkEmails(emails: string[], size = VERIFY_CHUNK_SIZE): string[][] {
  const chunkSize = Math.max(1, Math.floor(size) || VERIFY_CHUNK_SIZE);
  const chunks: string[][] = [];
  for (let i = 0; i < emails.length; i += chunkSize) {
    chunks.push(emails.slice(i, i + chunkSize));
  }
  return chunks;
}

export function countByState(results: VerificationResultRow[]): Record<VerificationState, number> {
  const counts: Record<VerificationState, number> = {
    verified: 0,
    risky: 0,
    unverifiable: 0,
    invalid: 0,
  };
  for (const r of results) {
    if (r.state in counts) counts[r.state] += 1;
  }
  return counts;
}

/** True when verification proved live MX records for the domain, even if
 * the mailbox itself could not be confirmed (SMTP blocked/timeout). */
export function hasMxRecords(row: Pick<VerificationResultRow, "mxRecords">): boolean {
  return Array.isArray(row.mxRecords) && row.mxRecords.some((mx) => String(mx ?? "").trim().length > 0);
}

export function countUnverifiableMx(results: VerificationResultRow[]): number {
  return results.filter((r) => r.state === "unverifiable" && hasMxRecords(r)).length;
}

/**
 * Import-gate decision for one verification verdict.
 * - verified -> research queue (sendable pipeline)
 * - risky -> needs_contact (existing behaviour)
 * - unverifiable WITH live MX -> needs_contact ONLY when the user
 *   explicitly opts in (includeUnverifiableMx); never sendable,
 *   qualified or drafted until the address is actually verified.
 * - invalid (incl. no-MX), unverifiable without MX, or no verdict ->
 *   reject; never added.
 */
export function importGateDecision(
  verdict: Pick<VerificationResultRow, "state" | "mxRecords"> | null | undefined,
  options?: { includeUnverifiableMx?: boolean },
): "verified" | "needs_contact" | "reject" {
  if (!verdict) return "reject";
  if (verdict.state === "verified") return "verified";
  if (verdict.state === "risky") return "needs_contact";
  if (verdict.state === "unverifiable" && options?.includeUnverifiableMx && hasMxRecords(verdict)) {
    return "needs_contact";
  }
  return "reject";
}

/** Rows eligible for campaign import: verified always; risky only when the
 * user explicitly opts in; unverifiable-with-MX only on its own explicit
 * opt-in (both land as needs_contact via importSheetRows).
 * Invalid/no-MX are never importable. */
export function importableResults(
  results: VerificationResultRow[],
  includeRisky: boolean,
  includeUnverifiableMx = false,
): VerificationResultRow[] {
  return results.filter(
    (r) =>
      r.state === "verified" ||
      (includeRisky && r.state === "risky") ||
      (includeUnverifiableMx && r.state === "unverifiable" && hasMxRecords(r)),
  );
}

/** True when SMTP appears blocked server-side: everything with MX came back
 * unverifiable and nothing verified/risky — a provider is needed, and the
 * UI must say so instead of implying the addresses are bad. */
export function smtpAppearsBlocked(results: VerificationResultRow[]): boolean {
  if (results.length === 0) return false;
  const counts = countByState(results);
  return counts.unverifiable > 0 && counts.verified === 0 && counts.risky === 0;
}

/**
 * Human-readable server error detail for the banner: message plus HTTP
 * status/code and any raw detail the server returned (e.g. a platform
 * FUNCTION_INVOCATION_TIMEOUT body), so failures are diagnosable instead
 * of a bare "Request failed".
 */
export function formatVerifyError(err: unknown): string {
  const rec = (err && typeof err === "object" ? err : {}) as Record<string, unknown>;
  const message =
    err instanceof Error && err.message.trim()
      ? err.message.trim()
      : typeof rec.error === "string" && rec.error.trim()
        ? rec.error.trim()
        : "Verification request failed.";
  const parts = [message];
  const status = typeof rec.status === "number" ? rec.status : null;
  if (status && !message.includes(String(status))) parts.push(`HTTP ${status}`);
  const code = typeof rec.code === "string" && rec.code.trim() ? rec.code.trim() : null;
  if (code && !message.includes(code)) parts.push(code);
  const detail = typeof rec.detail === "string" ? rec.detail.trim() : "";
  if (detail && !message.includes(detail)) parts.push(detail.slice(0, 300));
  return parts.join(" — ");
}

function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function resultsToCsv(results: VerificationResultRow[]): string {
  const header = "email,state,reason,mx,smtp_code,checked_at";
  const lines = results.map((r) =>
    [
      r.email,
      r.state,
      r.reason ?? "",
      (r.mxRecords ?? []).join(" "),
      r.smtpCode == null ? "" : String(r.smtpCode),
      r.checkedAt ?? "",
    ]
      .map(csvCell)
      .join(","),
  );
  return [header, ...lines].join("\n") + "\n";
}

export function verifiedCsv(results: VerificationResultRow[]): string {
  return resultsToCsv(results.filter((r) => r.state === "verified"));
}

/** Rows for importSheetRows: header + one row per importable email. Business
 * name is derived from the domain only as a placeholder label; research
 * replaces it with the real church name. */
export function importRowsFor(
  results: VerificationResultRow[],
  includeRisky: boolean,
  includeUnverifiableMx = false,
): string[][] {
  const rows = importableResults(results, includeRisky, includeUnverifiableMx).map((r) => {
    const domain = r.email.split("@")[1] ?? "";
    return [domain, r.email];
  });
  return [["Church Name", "Email"], ...rows];
}
