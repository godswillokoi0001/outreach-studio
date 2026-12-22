import { isPlaceholderOrSyntheticEmail } from "./search/contactGate";

/**
 * Persisted contact-verification verdict (2026-12-22 bug): Verify contacts
 * used to record invalid/risky/unverifiable only inside the heavy
 * `research` JSON, which list reads omit for egress — so an invalid lead
 * looked identical to a merely unverified one in Leads, could not be
 * filtered, and bulk delete could not target it. The verdict now lives in
 * slim columns (email_verification_state/reason/checked_at/email, see
 * migration 20270210000000) that list reads carry, with the research JSON
 * kept as a legacy fallback until the migration/backfill lands.
 *
 * Honest states only. "invalid" means proven dead (no MX, SMTP mailbox
 * rejection, disposable/placeholder, bad syntax, no address, or
 * do-not-contact). Risky/unverifiable/merely-unchecked are NEVER invalid
 * and must never be bulk-deleted as such.
 */

export type ContactVerificationState = "verified" | "risky" | "unverifiable" | "invalid";

export interface ContactVerificationLead {
  email?: string | null;
  email_norm?: string | null;
  email_verified?: boolean | null;
  email_verified_at?: string | null;
  do_not_contact?: boolean | null;
  email_verification_state?: string | null;
  email_verification_reason?: string | null;
  email_verification_checked_at?: string | null;
  /** Address the verdict was recorded against; a changed address voids it. */
  email_verification_email?: string | null;
  research?: {
    contact_verification_status?: string;
    contact_verification_state?: string;
    contact_verification_reason?: string;
    contact_checked_at?: string;
    contact_verified_at?: string;
  } | null;
}

export interface ContactVerification {
  /** Null when never checked (merely unverified, not a verdict). */
  state: ContactVerificationState | null;
  reason: string | null;
  checkedAt: string | null;
  /** Proven-invalid only; risky/unverifiable/unchecked are false. */
  invalid: boolean;
  label: string;
}

const STATES = new Set<string>(["verified", "risky", "unverifiable", "invalid"]);

function normEmail(value: string | null | undefined): string {
  return String(value ?? "").trim().toLowerCase();
}

export function leadContactVerification(
  lead: ContactVerificationLead | null | undefined,
): ContactVerification {
  const email = normEmail(lead?.email_norm || lead?.email) || null;

  // A verified flag always wins over a stale invalid verdict for an older
  // address (recovery replaces the email and sets email_verified).
  if (lead?.email_verified === true && !lead?.do_not_contact) {
    return {
      state: "verified",
      reason: null,
      checkedAt: lead.email_verified_at ?? lead.research?.contact_verified_at ?? null,
      invalid: false,
      label: "Verified contact",
    };
  }

  // Inherently invalid, no check needed — the pre-existing bulk-delete
  // scope. Keep these reasons stable; Leads copy depends on them.
  if (lead?.do_not_contact) {
    return { state: "invalid", reason: "Marked do-not-contact (bounced before)", checkedAt: null, invalid: true, label: "Invalid contact" };
  }
  if (!email) {
    return { state: "invalid", reason: "No email address found", checkedAt: null, invalid: true, label: "Invalid contact" };
  }
  if (isPlaceholderOrSyntheticEmail(email)) {
    return { state: "invalid", reason: `Placeholder email (${email})`, checkedAt: null, invalid: true, label: "Invalid contact" };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return { state: "invalid", reason: `Invalid email format (${email})`, checkedAt: null, invalid: true, label: "Invalid contact" };
  }

  // Persisted verdict, slim columns first, research JSON as legacy fallback.
  const columnState = String(lead?.email_verification_state ?? "").toLowerCase();
  const checkedEmail = normEmail(lead?.email_verification_email);
  // A verdict recorded against a different address no longer applies.
  const columnApplies = STATES.has(columnState) && (!checkedEmail || checkedEmail === email);
  const researchState = String(lead?.research?.contact_verification_state ?? "").toLowerCase();
  const state = columnApplies
    ? (columnState as ContactVerificationState)
    : STATES.has(researchState)
      ? (researchState as ContactVerificationState)
      : null;

  if (!state || state === "verified") {
    // No verdict yet (or a verified verdict without the flag): merely
    // unverified. Never present as invalid.
    return { state: null, reason: null, checkedAt: null, invalid: false, label: "Verify contact" };
  }
  const reason =
    (columnApplies ? lead?.email_verification_reason : null) ??
    lead?.research?.contact_verification_reason ??
    null;
  const checkedAt =
    (columnApplies ? lead?.email_verification_checked_at : null) ??
    lead?.research?.contact_checked_at ??
    lead?.email_verified_at ??
    null;
  return {
    state,
    reason: reason ? String(reason) : null,
    checkedAt: checkedAt ? String(checkedAt) : null,
    invalid: state === "invalid",
    label:
      state === "invalid"
        ? "Invalid contact"
        : state === "risky"
          ? "Risky contact"
          : "Unverifiable contact",
  };
}

/** Bulk-delete scope: proven invalid only, never risky/unverifiable/unchecked. */
export function isInvalidContactLead(lead: ContactVerificationLead | null | undefined): boolean {
  return leadContactVerification(lead).invalid;
}
