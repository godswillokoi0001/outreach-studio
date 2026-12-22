/**
 * Honest research completeness: a lead is only "fully researched" when the
 * required checks actually ran and left evidence behind. An AI call finishing
 * is not, by itself, verification.
 */

import { isRealSourceUrl, isVerifiedEvidence } from "./research-evidence";

export interface ResearchLike {
  summary?: string | null;
  website_status?: string | null;
  insufficient_data?: boolean | null;
  checked_at?: string | null;
  research_status?: string | null;
  missing_data?: string[] | null;
  verified_facts?: { fact?: string; source?: string }[] | null;
  provenance?: { source_url?: string; exact_quote?: string; confidence?: string; checked_at?: string }[] | null;
  verified_site_issues?: {
    source_url?: string;
    checked_at?: string;
    verification?: string;
  }[] | null;
  entity_mismatch?: boolean | null;
  entity_mismatch_reason?: string | null;
  appreciation_hooks?: string[] | null;
  website_facts?: string[] | null;
  contact_verification_status?: string | null;
  needs_manual_research?: boolean | null;
}

export interface ResearchCompleteness {
  complete: boolean;
  missing: string[];
}

export function assessResearchCompleteness(input: {
  research?: ResearchLike | null;
  researchAt?: string | null;
  researchOk?: boolean | null;
}): ResearchCompleteness {
  const missing: string[] = [];
  const r = input.research ?? null;
  if (!r) {
    return { complete: false, missing: ["research has not been run"] };
  }
  if (!String(r.summary ?? "").trim()) missing.push("research summary");
  const stamp = String(r.checked_at ?? input.researchAt ?? "").trim();
  if (!stamp || Number.isNaN(Date.parse(stamp))) missing.push("research timestamp (checked_at/research_at)");
  const site = String(r.website_status ?? "").trim();
  if (!site || site === "not_checked") missing.push("website check");
  if (r.insufficient_data) missing.push("sufficient public information about the prospect");
  if (r.needs_manual_research) missing.push("manual research (flagged as needed)");
  // Declared missing items are a snapshot from the run that wrote them.
  // Items this assessment re-derives from current evidence (summary,
  // timestamp, website check, sufficiency, manual flag, entity, sourced
  // evidence, contact verification, personalization) must not be carried
  // forward as permanent blockers: a later run that fixes the evidence
  // would otherwise stay "incomplete" forever because the old list said so
  // (the 2026-12-22 queue that never dropped). Unknown, specific declared
  // gaps still block until a fresh run replaces the list.
  const hasPersonalization =
    (r.appreciation_hooks ?? []).some((hook) => String(hook ?? "").trim()) ||
    (r.verified_site_issues ?? []).some((issue) => isVerifiedEvidence(issue)) ||
    (r.provenance ?? []).some(
      (p) => p?.confidence === "verified" && isRealSourceUrl(p?.source_url),
    );
  const derivedMissing =
    /^(research summary|research timestamp|website check|sufficient public information|manual research|entity match|sourced evidence|contact verification|verified contact email|research has not been run)/i;
  const contactMissing =
    /contact|email verification|verified email|has not been verified yet|no valid email|placeholder or disposable|do-not-contact/i;
  const declaredMissing = (r.missing_data ?? [])
    .map((m) => String(m).trim())
    .filter(Boolean)
    .filter((m) => !derivedMissing.test(m))
    .filter(
      (m) =>
        !(
          /verified personalization facts/i.test(m) && hasPersonalization
        ),
    )
    .filter(
      (m) =>
        !(
          contactMissing.test(m) &&
          r.contact_verification_status === "Verified"
        ),
    );
  for (const m of declaredMissing) missing.push(m);
  if (r.entity_mismatch) {
    missing.push(
      String(r.entity_mismatch_reason ?? "").trim() ||
        "entity match (researched site does not plausibly belong to this lead)",
    );
  }
  // Evidence only counts when it points at a real source page. A fact whose
  // "source" is prose, an empty string or a freemail page is not sourced,
  // and uncertain provenance never verifies anything.
  const hasEvidence =
    (r.verified_facts ?? []).some(
      (f) => String(f?.fact ?? "").trim() && isRealSourceUrl(f?.source),
    ) ||
    (r.provenance ?? []).some(
      (p) =>
        p?.confidence === "verified" &&
        isRealSourceUrl(p?.source_url) &&
        (String(p?.exact_quote ?? "").trim() ||
          (p?.checked_at && !Number.isNaN(Date.parse(p.checked_at)))),
    ) ||
    (r.verified_site_issues ?? []).some((issue) => isVerifiedEvidence(issue));
  if (!hasEvidence) missing.push("sourced evidence (verified fact or provenance with source URL)");
  if (r.contact_verification_status === "Needs Contact Verification") {
    missing.push("contact verification");
  }
  // research_ok is a stored claim; it never overrides missing evidence above.
  void input.researchOk;
  return { complete: missing.length === 0, missing: Array.from(new Set(missing)) };
}
