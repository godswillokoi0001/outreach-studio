/** Shared Gatekeeper contract: checks, reports and fixes. */

export type GatekeeperCheckId =
  | "contact_safety"
  | "name_title_verified"
  | "greeting_hygiene"
  | "parroted_copy"
  | "plain_english"
  | "smooth_flow"
  | "sender_context"
  | "link_format"
  | "first_line_quality"
  | "robotic_flow"
  | "salutation_hygiene"
  | "proof_confirmed"
  | "hygiene_and_format"
  | "subject_quality_and_case"
  | "semantic_quality";

/**
 * `auto_fixable` means a rewrite (or a $0 patch) can repair this without any
 * new information. `human_only_blocker` is reserved for a missing/invalid
 * address, a stopped contact or a dead site with zero stored context.
 */
export type GatekeeperFixability = "auto_fixable" | "human_only_blocker";

export interface GatekeeperCheck {
  id: GatekeeperCheckId;
  /** Short human label, e.g. "Name unverified". */
  label: string;
  passed: boolean;
  /** Plain-English explanation shown when the check fails. */
  reason?: string;
  /** Layer that produced the result. */
  layer: "deterministic" | "semantic";
}

export interface GatekeeperFix {
  subject: string;
  body: string;
  /** One friendly sentence per change, e.g. "Swapped to a safe greeting". */
  summary: string;
}

export type GatekeeperOutcome = "pass" | "review" | "block";

export interface GatekeeperReport {
  checkedAt: string;
  passed: boolean;
  /** PASS = ready for review, REVIEW = needs human attention, BLOCK = critical issue. */
  outcome?: GatekeeperOutcome;
  score: number;
  checks: GatekeeperCheck[];
  reasons: string[];
  /** Drives the modal: a one-click fix, or an honest human blocker. */
  fixable?: GatekeeperFixability;
  suggestedSubject?: string;
  suggestedBody?: string;
  fixSummary?: string;
  verifiedProofUrl?: string | null;
  /** True when all 4 email-recovery tiers & protocol repairs were exhausted. */
  cantBeFixed?: boolean;
  cantBeFixedReason?: string;
  /** Exact step-by-step proof of what Fix & Re-run repaired on this email. */
  fixesApplied?: string[];
  /**
   * sha256(subject + "\n" + body) of the copy that passed Layer 1 + Layer 2.
   * Scheduling that exact copy re-runs Layer 1 and this hash instead of a fresh
   * subjective LLM verdict, so a verified fix can never be re-held in a loop.
   */
  verifiedContentHash?: string;
  /** When the verified hash was recorded. */
  verifiedAt?: string;
  /** Failed auto-fix runs so far; at the cap the row needs a person. */
  autoFixAttempts?: number;
  /** Sticky send-failure category (e.g. spam_blocked) preserved across checks. */
  failureCategory?: string;
  failureReason?: string;
}

export type GatekeeperStatus = "not_checked" | "pending" | "passed" | "held" | "blocked";

export interface GatekeeperLead {
  id: string;
  business?: string | null;
  website?: string | null;
  email?: string | null;
  contact_name?: string | null;
  role?: string | null;
  contact_name_verified?: boolean;
  contact_name_evidence?: {
    sourceUrl: string;
    quote: string;
    matchedRole?: string;
    method?: string;
  } | null;
  status?: string | null;
  email_verified?: boolean | null;
  email_verified_at?: string | null;
  email_source?: string | null;
  email_evidence_url?: string | null;
  do_not_contact?: boolean | null;
  research?: {
    summary?: string;
    website_status?: string;
    website_facts?: string[];
    appreciation_hooks?: string[];
    personalized_hook_candidates?: string[];
    verified_site_issues?: {
      category?: string;
      severity?: "major" | "minor";
      issue?: string;
      proof?: string;
      fix?: string;
    }[];
    checked_at?: string;
    insufficient_data?: boolean;
    missing_data?: string[];
    verified_facts?: { fact: string; source: string }[];
    provenance?: { source_url: string; exact_quote: string }[];
    contact_verification_status?: string;
    needs_manual_research?: boolean;
    research_status?: string;
  } | null;
  research_at?: string | null;
  research_ok?: boolean | null;
}

export interface GatekeeperMessageInput {
  id: string;
  lead_id: string;
  subject: string | null;
  body: string | null;
  kind: "initial" | "followup" | "reply";
  status: string;
  to_email?: string | null;
  /** Report stored before this check, for sticky fields (spam, attempts). */
  priorReport?: GatekeeperReport | null;
  gatekeeper_status?: string | null;
  gatekeeper_verified_hash?: string | null;
}

export interface GatekeeperDeterministicResult {
  checks: GatekeeperCheck[];
  passed: boolean;
  /** Whether this email can be repaired without a human chasing a detail. */
  fixable: GatekeeperFixability;
  /** Exactly what changed in the deterministic suggestion. */
  fix: GatekeeperFix | null;
  /** True when only a semantic/LLM rewrite can repair the copy. */
  needsCopyRewrite: boolean;
  /** URL the proof point was confirmed on, when available. */
  verifiedProofUrl: string | null;
  nameStatus: "verified" | "not_verified" | "no_name_used";
}

export interface GatekeeperInspection {
  messageId: string;
  report: GatekeeperReport;
  status: Extract<GatekeeperStatus, "passed" | "held" | "blocked">;
}
