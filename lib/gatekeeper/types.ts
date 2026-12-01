/** Shared Gatekeeper contract: checks, reports and fixes. */

export type GatekeeperCheckId =
  | "contact_safety"
  | "name_title_verified"
  | "first_line_quality"
  | "proof_confirmed"
  | "hygiene_and_format"
  | "semantic_quality";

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

export interface GatekeeperReport {
  checkedAt: string;
  passed: boolean;
  score: number;
  checks: GatekeeperCheck[];
  reasons: string[];
  suggestedSubject?: string;
  suggestedBody?: string;
  fixSummary?: string;
  verifiedProofUrl?: string | null;
}

export type GatekeeperStatus = "pending" | "passed" | "held";

export interface GatekeeperLead {
  id: string;
  business?: string | null;
  website?: string | null;
  email?: string | null;
  contact_name?: string | null;
  contact_name_verified?: boolean;
  contact_name_evidence?: {
    sourceUrl: string;
    quote: string;
    matchedRole?: string;
    method?: string;
  } | null;
  status?: string | null;
  research?: {
    appreciation_hooks?: string[];
    verified_site_issues?: {
      category?: string;
      severity?: "major" | "minor";
      issue?: string;
      proof?: string;
      fix?: string;
    }[];
    checked_at?: string;
  } | null;
  research_at?: string | null;
}

export interface GatekeeperMessageInput {
  id: string;
  lead_id: string;
  subject: string | null;
  body: string | null;
  kind: "initial" | "followup" | "reply";
  status: string;
}

export interface GatekeeperDeterministicResult {
  checks: GatekeeperCheck[];
  passed: boolean;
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
  status: Extract<GatekeeperStatus, "passed" | "held">;
}
