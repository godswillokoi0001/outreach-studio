/**
 * Honest research completeness: a lead is only "fully researched" when the
 * required checks actually ran and left evidence behind. An AI call finishing
 * is not, by itself, verification.
 */

export interface ResearchLike {
  summary?: string | null;
  website_status?: string | null;
  insufficient_data?: boolean | null;
  checked_at?: string | null;
  research_status?: string | null;
  missing_data?: string[] | null;
  verified_facts?: { fact?: string; source?: string }[] | null;
  provenance?: { source_url?: string; exact_quote?: string }[] | null;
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
  const declaredMissing = (r.missing_data ?? []).map((m) => String(m).trim()).filter(Boolean);
  for (const m of declaredMissing) missing.push(m);
  const hasEvidence =
    (r.verified_facts ?? []).some((f) => String(f?.fact ?? "").trim() && String(f?.source ?? "").trim()) ||
    (r.provenance ?? []).some((p) => String(p?.source_url ?? "").trim() && String(p?.exact_quote ?? "").trim());
  if (!hasEvidence) missing.push("sourced evidence (verified fact or provenance with source URL)");
  if (r.contact_verification_status === "Needs Contact Verification") {
    missing.push("contact verification");
  }
  // research_ok is a stored claim; it never overrides missing evidence above.
  void input.researchOk;
  return { complete: missing.length === 0, missing: Array.from(new Set(missing)) };
}
