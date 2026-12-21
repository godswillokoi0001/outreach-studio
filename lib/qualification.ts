/**
 * Lead qualification rules: score thresholds and the infrastructure-failure
 * guard.
 *
 * A lead is only disqualified on evidence about the lead (opted out,
 * closed, out of scope, or a genuinely low fit score from real research).
 * Infrastructure/AI failures, an unreachable website, missing research or
 * "zero verifiable facts" are not evidence about the lead: they produce a
 * needs_research/retry state, keep the previous score (or none), and record
 * the failure reason honestly. They must never produce score 0,
 * not_qualified, or a disqualified status.
 */

import type { Priority, QualificationResult, ResearchResult } from "./types";
import { assessResearchCompleteness } from "./research-completeness";

/**
 * Score bands (0-100). Category and tier are always derived from the score
 * through these constants, never taken from the model, so 55 and 62 are
 * both "low" (tier C) and the UI can explain the thresholds plainly.
 */
export const SCORE_THRESHOLDS = [
  { tier: "A", category: "high", min: 80, max: 100, label: "High fit (80–100)" },
  { tier: "B", category: "medium", min: 65, max: 79, label: "Medium fit (65–79)" },
  { tier: "C", category: "low", min: 50, max: 64, label: "Low fit (50–64)" },
  {
    tier: "DISQUALIFIED",
    category: "not_qualified",
    min: 0,
    max: 49,
    label: "Not qualified (below 50, on real evidence)",
  },
] as const;

export type ScoreTier = (typeof SCORE_THRESHOLDS)[number]["tier"];

export function tierForScore(score: number): ScoreTier {
  if (score >= 80) return "A";
  if (score >= 65) return "B";
  if (score >= 50) return "C";
  return "DISQUALIFIED";
}

export function categoryForScore(score: number): Priority {
  if (score >= 80) return "high";
  if (score >= 65) return "medium";
  if (score >= 50) return "low";
  return "not_qualified";
}

export function scoreBandLabel(score: number | null | undefined): string {
  if (score === null || score === undefined || !Number.isFinite(score)) return "Not scored yet";
  return SCORE_THRESHOLDS.find((band) => score >= band.min && score <= band.max)?.label ?? "Not scored yet";
}

/** Reasons that describe our tooling failing, not the lead being unfit. */
const INFRASTRUCTURE_FAILURE_RE =
  /infrastructure|provider|rate.?limit|quota|timed?\s?out|timeout|network|dns|fetch failed|unreachable|could not (?:be )?(?:reached|checked|verified|loaded)|no (?:public )?(?:website|site|research|verifiable facts|public facts)|zero verifiable|insufficient (?:data|information|research|evidence)|limited public info|ai (?:failure|error|unavailable)|model (?:failure|error|unavailable)|service unavailable|temporarily unavailable|internal error|server error|gateway|overloaded|capacity/i;

/** Hard, evidence-based disqualifiers that may still kill a lead. */
const HARD_DISQUALIFIER_RE =
  /opted?\s?out|unsubscribed|suppressed|do not contact|closed|abandoned|permanently shut|out of (?:scope|business)|exclusion|bounced|invalid (?:email|address|mailbox)|no longer (?:operating|exists)/i;

export function isInfrastructureFailureReason(reason: string | null | undefined): boolean {
  const text = String(reason ?? "").trim();
  if (!text) return false;
  if (HARD_DISQUALIFIER_RE.test(text) && !INFRASTRUCTURE_FAILURE_RE.test(text)) return false;
  return INFRASTRUCTURE_FAILURE_RE.test(text);
}

export function isHardDisqualifierReason(reason: string | null | undefined): boolean {
  return HARD_DISQUALIFIER_RE.test(String(reason ?? ""));
}

/**
 * True when research cannot support a qualification verdict: missing,
 * incomplete, entity-mismatched, or without sourced evidence. Qualifying
 * from this state would be guessing, so the lead goes to needs_research.
 */
export function researchCannotQualify(
  research: ResearchResult | null | undefined,
): { cannot: boolean; reason: string } {
  if (!research) {
    return { cannot: true, reason: "No research has been run yet, so the lead cannot be qualified." };
  }
  if (research.entity_mismatch) {
    return {
      cannot: true,
      reason:
        research.entity_mismatch_reason ??
        "The researched site does not plausibly belong to this lead, so it cannot be qualified from that research.",
    };
  }
  const completeness = assessResearchCompleteness({ research });
  if (!completeness.complete) {
    return {
      cannot: true,
      reason: `Research is incomplete (missing: ${completeness.missing.join(", ")}), so the lead needs research before qualification.`,
    };
  }
  return { cannot: false, reason: "" };
}

/** The honest needs-research result: previous score kept, no disqualification. */
export function needsResearchQualification(input: {
  reason: string;
  previousScore?: number | null;
  missingData?: string[];
}): QualificationResult {
  return {
    score: input.previousScore ?? null,
    category: "needs_research",
    reasons: [input.reason],
    opportunity: "",
    value_tier: "unknown",
    recommended_service: "",
    tier: undefined,
    kill_switch_triggered: false,
    disqualification_reason: null,
    disqualify_reason: undefined,
    verified_facts: [],
    missing_data: input.missingData ?? [input.reason],
    qualification_failure_reason: input.reason,
  };
}

/**
 * Normalise a model qualification verdict:
 * - infrastructure/no-evidence kill switches become needs_research with the
 *   previous score preserved and the failure reason recorded;
 * - tier/category are derived from the score via SCORE_THRESHOLDS;
 * - a low score from real research is not_qualified (low fit), honestly.
 */
export function normalizeQualification(
  raw: QualificationResult,
  input: {
    research?: ResearchResult | null;
    previousScore?: number | null;
    leadStatus?: string | null;
  },
): QualificationResult {
  const reason = raw.disqualification_reason || raw.disqualify_reason || "";
  const killSwitch = Boolean(raw.kill_switch_triggered || raw.category === "not_qualified");
  const hardStatus = ["unsubscribed", "suppressed", "bounced"].includes(
    String(input.leadStatus ?? ""),
  );

  if (killSwitch && !hardStatus && !isHardDisqualifierReason(reason)) {
    const researchGate = researchCannotQualify(input.research);
    if (researchGate.cannot || isInfrastructureFailureReason(reason) || !reason) {
      return needsResearchQualification({
        reason:
          reason && isInfrastructureFailureReason(reason)
            ? `Qualification could not be completed (${reason}). This is a research/infrastructure failure, not a disqualification — retry research.`
            : researchGate.reason ||
              "Qualification was blocked without evidence about the lead, so it needs research instead of disqualification.",
        previousScore: input.previousScore,
        missingData: raw.missing_data,
      });
    }
  }

  if (killSwitch) {
    return {
      ...raw,
      score: 0,
      tier: "DISQUALIFIED",
      category: "not_qualified",
      kill_switch_triggered: true,
      disqualification_reason: reason || "Disqualified on evidence about the lead.",
      disqualify_reason: reason || "Disqualified on evidence about the lead.",
      qualification_failure_reason: null,
    };
  }

  const score = Math.max(0, Math.min(100, Math.round(Number(raw.score ?? 0))));
  const tier = tierForScore(score);
  return {
    ...raw,
    score,
    tier,
    category: categoryForScore(score),
    kill_switch_triggered: false,
    disqualification_reason:
      tier === "DISQUALIFIED"
        ? reason || `Low fit score (${score}/100, below the 50 threshold) from completed research.`
        : null,
    disqualify_reason:
      tier === "DISQUALIFIED"
        ? reason || `Low fit score (${score}/100, below the 50 threshold) from completed research.`
        : undefined,
    qualification_failure_reason: null,
  };
}

/**
 * Lead status after qualification. Below the campaign minimum but at/above
 * the low-fit floor is "researched" (not qualified, not disqualified);
 * only not_qualified/kill-switch evidence disqualifies.
 */
/** The honest needs-contact result: no score invented, no disqualification. */
export function needsContactQualification(input: {
  reason: string;
  previousScore?: number | null;
}): QualificationResult {
  return {
    score: input.previousScore ?? null,
    category: "needs_contact",
    reasons: [input.reason],
    opportunity: "",
    value_tier: "unknown",
    recommended_service: "",
    tier: undefined,
    kill_switch_triggered: false,
    disqualification_reason: null,
    disqualify_reason: undefined,
    verified_facts: [],
    missing_data: ["Verified contact email"],
    qualification_failure_reason: input.reason,
    contact_verification_status: "Needs Contact Verification",
  };
}

export function statusAfterQualification(
  qualification: Pick<QualificationResult, "category" | "score" | "kill_switch_triggered" | "tier">,
  minScore: number,
): "qualified" | "disqualified" | "needs_research" | "needs_contact" | "researched" {
  if (qualification.category === "needs_contact") return "needs_contact";
  if (qualification.category === "needs_research") return "needs_research";
  if (
    qualification.kill_switch_triggered ||
    qualification.tier === "DISQUALIFIED" ||
    qualification.category === "not_qualified"
  ) {
    return "disqualified";
  }
  if (qualification.score === null || qualification.score === undefined) return "needs_research";
  return qualification.score >= minScore ? "qualified" : "researched";
}
