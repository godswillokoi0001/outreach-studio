import { leadContactVerification, type ContactVerificationLead } from "./contact-verification";
import { isHardDisqualifierReason, isInfrastructureFailureReason } from "./qualification";
import type { Lead } from "./types";

/**
 * Bulk cleanup scope: only prospects with a proven reason to remove them.
 *
 * - invalid contact: persisted invalid verdict / no address / placeholder /
 *   bad format / do-not-contact (never risky, unverifiable or unchecked);
 * - suppressed: suppressed/bounced/unsubscribed status, do-not-contact, or
 *   the address is on the owner's suppression list;
 * - disqualified: disqualified status (or kill-switch verdict) backed by a
 *   concrete, evidence-based reason. Thin/no-evidence and infrastructure
 *   disqualifications are NOT proven unfit — they stay for re-research.
 */

export type LeadCleanupCategory = "invalid" | "suppressed" | "disqualified";

export interface LeadCleanupVerdict {
  eligible: boolean;
  category: LeadCleanupCategory | null;
  reason: string | null;
}

export type CleanupLead = ContactVerificationLead &
  Partial<Pick<Lead, "id" | "status" | "score" | "score_reason" | "research">>;

const SUPPRESSED_STATUSES = new Set([
  "suppressed",
  "bounced",
  "unsubscribed",
  "opted_out",
  "do_not_contact",
]);

/** Reasons that say "we could not tell", not "this prospect is unfit". */
const UNPROVEN_REASON_RE =
  /insufficient|thin (?:data|research|evidence)|manual (?:audit|research|review)|needs? (?:more )?(?:research|review)|no (?:verifiable|public|sufficient)|zero verifiable|limited public|could not (?:be )?(?:verified|checked|reached)|entity mismatch|identity mismatch|not enough (?:data|evidence|information)|below (?:the )?(?:campaign )?minimum/i;

function disqualificationReason(lead: CleanupLead): string {
  const sr = lead.score_reason as
    | (Lead["score_reason"] & { qualification_failure_reason?: string | null })
    | null
    | undefined;
  return String(
    sr?.disqualification_reason ||
      sr?.disqualify_reason ||
      lead.research?.disqualification_reason ||
      "",
  ).trim();
}

export function leadCleanupVerdict(
  lead: CleanupLead | null | undefined,
  suppressedEmails?: Iterable<string> | null,
): LeadCleanupVerdict {
  if (!lead) return { eligible: false, category: null, reason: null };
  const status = String(lead.status ?? "").toLowerCase();
  const email = String(lead.email_norm || lead.email || "").trim().toLowerCase();

  if (SUPPRESSED_STATUSES.has(status) || lead.do_not_contact) {
    return {
      eligible: true,
      category: "suppressed",
      reason: lead.do_not_contact
        ? "Marked do-not-contact"
        : `Status is ${status.replace(/_/g, " ")}`,
    };
  }
  if (email && suppressedEmails) {
    for (const suppressed of suppressedEmails) {
      if (String(suppressed).trim().toLowerCase() === email) {
        return {
          eligible: true,
          category: "suppressed",
          reason: "Address is on the suppression list",
        };
      }
    }
  }

  const contact = leadContactVerification(lead);
  if (contact.invalid) {
    return { eligible: true, category: "invalid", reason: contact.reason ?? "Invalid contact" };
  }

  const sr = lead.score_reason as
    | (Lead["score_reason"] & { kill_switch_triggered?: boolean; tier?: string })
    | null
    | undefined;
  const disqualified =
    status === "disqualified" ||
    sr?.kill_switch_triggered === true ||
    sr?.tier === "DISQUALIFIED" ||
    String(sr?.category ?? "").toLowerCase() === "not_qualified";
  if (disqualified) {
    const reason = disqualificationReason(lead);
    // A concrete hard disqualifier (closed, opted out, competitor/exclusion,
    // invalid mailbox…) or a completed-research low-fit verdict is proven.
    // Anything that merely says research was thin/failed is not.
    const proven =
      Boolean(reason) &&
      !isInfrastructureFailureReason(reason) &&
      !UNPROVEN_REASON_RE.test(reason) &&
      (isHardDisqualifierReason(reason) ||
        /competitor|excluded|exclusion|out of scope|not a (?:church|fit|prospect)|low fit score|score \(\d+\/100|does not (?:fit|match)|no longer|permanently|already (?:has|uses)|wrong (?:industry|segment|niche)/i.test(
          reason,
        ) ||
        // A specific reason from a completed qualification (score stored)
        // that is neither thin nor infrastructure counts as evidence-based.
        (typeof lead.score === "number" && reason.length >= 12));
    if (proven) return { eligible: true, category: "disqualified", reason };
  }

  return { eligible: false, category: null, reason: null };
}

export function isCleanupEligibleLead(
  lead: CleanupLead | null | undefined,
  suppressedEmails?: Iterable<string> | null,
): boolean {
  return leadCleanupVerdict(lead, suppressedEmails).eligible;
}

export interface LeadCleanupSummary<T extends CleanupLead> {
  targets: T[];
  counts: Record<LeadCleanupCategory, number>;
  total: number;
}

export function summarizeLeadCleanup<T extends CleanupLead>(
  leads: readonly T[],
  suppressedEmails?: Iterable<string> | null,
): LeadCleanupSummary<T> {
  const suppressed = suppressedEmails ? new Set(suppressedEmails) : null;
  const counts: Record<LeadCleanupCategory, number> = {
    invalid: 0,
    suppressed: 0,
    disqualified: 0,
  };
  const targets: T[] = [];
  for (const lead of leads) {
    const verdict = leadCleanupVerdict(lead, suppressed);
    if (verdict.eligible && verdict.category) {
      counts[verdict.category] += 1;
      targets.push(lead);
    }
  }
  return { targets, counts, total: targets.length };
}

export const BULK_DELETE_CHUNK_SIZE = 25;
export const BULK_DELETE_MAX_PER_REQUEST = 100;
