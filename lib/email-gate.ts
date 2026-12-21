import type { Lead } from "./types";
import { isPlaceholderOrSyntheticEmail } from "./search/contactGate";

/**
 * Pipeline email gate (Fredaline direction, 2026-12-21): recipient email
 * verification happens during campaign research, BEFORE qualification
 * scoring and BEFORE drafting. Only a verified address proceeds; a missing
 * or unverifiable address puts the lead in needs_contact with a reason —
 * never disqualified, never drafted, never counted as qualified.
 *
 * "Verified" is evidence-based, never invented: the stored email_verified
 * flag is only set by the verify-or-recover engine (syntax + domain/MX +
 * published-address evidence) or an equivalent verification pass. Role
 * inboxes (info@, office@) are acceptable when verified; disposable and
 * placeholder domains never are.
 */

const DISPOSABLE_DOMAINS = new Set([
  "mailinator.com", "guerrillamail.com", "tempmail.com", "throwawaymail.com",
  "10minutemail.com", "yopmail.com", "trashmail.com", "example.com",
  "example.org", "example.net", "test.com", "invalid",
]);

export type EmailGateLead = Pick<Lead, "email" | "email_norm" | "email_verified" | "do_not_contact" | "status">;

export interface EmailGateAssessment {
  verified: boolean;
  email: string | null;
  reason: string;
}

export function assessEmailGate(lead: Partial<EmailGateLead> | null | undefined): EmailGateAssessment {
  const email = String(lead?.email_norm || lead?.email || "").trim().toLowerCase() || null;
  if (lead?.do_not_contact) {
    return { verified: false, email, reason: "This address bounced before and is marked do-not-contact; find a different verified contact." };
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return { verified: false, email, reason: "No valid email address was found during research; find a real contact email before qualification or drafting." };
  }
  const domain = email.split("@")[1] ?? "";
  if (DISPOSABLE_DOMAINS.has(domain) || isPlaceholderOrSyntheticEmail(email)) {
    return { verified: false, email, reason: `The address ${email} is a placeholder or disposable address, not a real contact.` };
  }
  if (lead?.email_verified !== true) {
    return {
      verified: false,
      email,
      reason: `The email ${email} has not been verified yet (syntax, domain/MX and published-address evidence). Verify it during research before qualification or drafting.`,
    };
  }
  return { verified: true, email, reason: "" };
}

export function hasVerifiedEmail(lead: Partial<EmailGateLead> | null | undefined): boolean {
  return assessEmailGate(lead).verified;
}

/** Statuses that already progressed past drafting; never demote these. */
export const VERIFY_CONTACT_INELIGIBLE_STATUSES = [
  "email_generated", "approved", "sent", "replied", "converted", "followup_pending",
  "disqualified", "unsubscribed", "suppressed", "bounced",
] as const;
const INELIGIBLE_STATUSES = new Set<string>(VERIFY_CONTACT_INELIGIBLE_STATUSES);

export function needsContactStatusApplies(lead: Partial<EmailGateLead> | null | undefined): boolean {
  const status = String(lead?.status ?? "").toLowerCase();
  return !INELIGIBLE_STATUSES.has(status);
}

/** Single eligibility definition for bulk/single Verify contacts and counts. */
export function isVerifyContactEligible(lead: Partial<EmailGateLead> | null | undefined): boolean {
  return !assessEmailGate(lead).verified && needsContactStatusApplies(lead);
}

export function countEmailGate(leads: Array<Partial<EmailGateLead>>) {
  let verifiedEmail = 0;
  let needsContact = 0;
  for (const lead of leads) {
    if (hasVerifiedEmail(lead)) verifiedEmail += 1;
    else if (isVerifyContactEligible(lead)) needsContact += 1;
  }
  return { verifiedEmail, needsContact };
}

/** Verification diagnostics for Research/Settings: honest state counts.
 * "unverifiable" here means not yet proven (incl. SMTP timeout/port-25
 * blocked) — never presented as verified. */
export function verificationDiagnostics(leads: Array<Partial<EmailGateLead> & { email_verified_at?: string | null }>) {
  let verified = 0, needsContact = 0, noEmail = 0, placeholder = 0;
  let lastCheckedAt: string | null = null;
  for (const lead of leads) {
    const a = assessEmailGate(lead);
    if (a.verified) verified += 1;
    else if (!a.email) noEmail += 1;
    else if (/placeholder|disposable/.test(a.reason)) placeholder += 1;
    else if (isVerifyContactEligible(lead)) needsContact += 1;
    if (lead.email_verified_at && (!lastCheckedAt || lead.email_verified_at > lastCheckedAt)) lastCheckedAt = lead.email_verified_at;
  }
  return { verified, needsContact, noEmail, placeholder, lastCheckedAt, total: leads.length };
}
