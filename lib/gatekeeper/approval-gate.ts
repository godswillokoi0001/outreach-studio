/**
 * Backend enforcement of the Gatekeeper before approval and sending.
 *
 * One shared pure rule set so every API route, background worker and chat tool
 * refuses the same message for the same reason. ONLY `passed` is eligible:
 * held, blocked, pending, not_checked, NULL/missing and unknown statuses are
 * all refused until the Gatekeeper is (re-)run and passes.
 */

export const EMAIL_ADDRESS_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export interface ApprovalGateInput {
  gatekeeperStatus?: string | null;
  subject?: string | null;
  body?: string | null;
  recipientEmail?: string | null;
}

/** Seed/test/placeholder recipients must never schedule or send in production. */
export function isSeedOrTestRecipient(email?: string | null): boolean {
  const value = String(email ?? "").trim().toLowerCase();
  if (!value) return false;
  const domain = value.split("@")[1] ?? "";
  if (["example.com","example.org","example.net","test.com","invalid","localhost"].includes(domain)) return true;
  if (/(^|\.)(test|demo|sample|seed|placeholder|fake)(\.|$)/.test(domain)) return true;
  if (/^(test|demo|sample|seed|placeholder|fake|noreply|no-reply|donotreply)@/.test(value)) return true;
  return false;
}

/** Returns a plain-English refusal reason, or null when approval may proceed. */
export function approvalGateRefusal(input: ApprovalGateInput): string | null {
  if (input.gatekeeperStatus === "blocked") {
    return "This email is blocked by the Gatekeeper. Fix the flagged issue and re-run the Gatekeeper before approving it.";
  }
  if (input.gatekeeperStatus === "held") {
    return "This email is held for review by the Gatekeeper. Apply the fix or edit it and pass the Gatekeeper before approving it.";
  }
  if (input.gatekeeperStatus === "pending" || input.gatekeeperStatus === "not_checked") {
    return "This email has not passed the Gatekeeper yet. Run the Gatekeeper and only approve it once it passes.";
  }
  if (input.gatekeeperStatus !== "passed") {
    return "This email has no valid Gatekeeper pass on record, so it cannot be approved. Run the Gatekeeper first.";
  }
  if (!String(input.subject ?? "").trim()) {
    return "This email has no subject line, so it cannot be approved.";
  }
  if (!String(input.body ?? "").trim()) {
    return "This email has an empty body, so it cannot be approved.";
  }
  if (isSeedOrTestRecipient(input.recipientEmail)) {
    return "This recipient looks like seed/test data, so it cannot be approved, scheduled, or sent in production.";
  }
  return null;
}

/** Returns a refusal reason for the send path, or null when sending may proceed. */
export function sendGateRefusal(input: ApprovalGateInput & { alreadySent?: boolean }): string | null {
  if (input.alreadySent) {
    return "This email was already sent; duplicate sending is blocked.";
  }
  if (input.gatekeeperStatus === "blocked") {
    return "This email is blocked by the Gatekeeper and cannot be sent. Fix it and re-run the Gatekeeper first.";
  }
  if (input.gatekeeperStatus === "held") {
    return "This email is held for review by the Gatekeeper and cannot be sent until it passes.";
  }
  if (input.gatekeeperStatus !== "passed") {
    return "This email has not passed the Gatekeeper, so it cannot be sent. Run the Gatekeeper first.";
  }
  const approval = approvalGateRefusal(input);
  return approval;
}

/** Critical Gatekeeper reasons that must BLOCK instead of asking for review. */
export interface GatekeeperBlockInput {
  recipientEmail?: string | null;
  contactStatus?: string | null;
  subject?: string | null;
  body?: string | null;
}

export function criticalGatekeeperBlocks(input: GatekeeperBlockInput): string[] {
  const blocks: string[] = [];
  const email = String(input.recipientEmail ?? "").trim();
  if (!email) {
    blocks.push("Recipient email address is missing.");
  } else if (!EMAIL_ADDRESS_RE.test(email)) {
    blocks.push("Recipient email address is not valid.");
  }
  const status = String(input.contactStatus ?? "").toLowerCase();
  if (status === "suppressed" || status === "unsubscribed" || status === "bounced" || status === "disqualified") {
    blocks.push(`This contact cannot be emailed (status: ${status}).`);
  }
  if (!String(input.subject ?? "").trim()) {
    blocks.push("Subject line is missing.");
  }
  if (!String(input.body ?? "").trim()) {
    blocks.push("Email body is empty or incomplete.");
  }
  return blocks;
}

export type GatekeeperVerdict = "pass" | "review" | "block";

export function gatekeeperVerdict(input: {
  blocks: string[];
  checksPassed: boolean;
  missingProspect?: boolean;
}): GatekeeperVerdict {
  if (input.missingProspect || input.blocks.length > 0) return "block";
  return input.checksPassed ? "pass" : "review";
}
