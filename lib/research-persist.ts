import { stripOversizedInlineImages } from "./data-write";
import { assessEmailGate } from "./email-gate";
import { hostOfUrl, inferLeadWebsite, isRealSourceUrl } from "./research-evidence";
import type { Lead, LeadStatus, ResearchResult } from "./types";

/**
 * The one research write contract.
 *
 * Live failure (2026-12-22): a 340-lead run reported 87 verified, yet the
 * queue still showed 123 verified-incomplete. The durable job saved only
 * `research`, `research_at` and `research_ok`; it never moved leads out of
 * new/queued/needs_research/needs_contact, and save errors were logged and
 * then counted as verified anyway. Qualify only accepts researched+verified,
 * so complete research stayed stranded.
 *
 * Every research path therefore builds its lead patch here: research blob
 * (inline screenshots stripped), timestamp, honest research_ok, the next
 * pipeline status, and any blank lead fields the research actually proved
 * (inferred website, industry, decision-maker name/role with evidence).
 * Progressed/blocked leads keep their status — research refresh must never
 * demote a drafted/sent/qualified lead.
 */

export const RESEARCH_TRANSITION_STATUSES = new Set<LeadStatus>([
  "new",
  "queued_research",
  "needs_research",
  "needs_contact",
  "researched",
]);

export interface ResearchDecisionMakerEvidence {
  name: string;
  role: string;
  source_url: string;
  exact_quote: string;
}

export function statusAfterResearch(input: {
  currentStatus: LeadStatus;
  complete: boolean;
  verifiedEmail: boolean;
}): LeadStatus {
  if (!RESEARCH_TRANSITION_STATUSES.has(input.currentStatus)) return input.currentStatus;
  if (!input.verifiedEmail) return "needs_contact";
  return input.complete ? "researched" : "needs_research";
}

function blank(value: string | null | undefined): boolean {
  return !String(value ?? "").trim();
}

export interface ResearchLeadPatch {
  patch: Record<string, unknown>;
  status: LeadStatus;
  complete: boolean;
  verifiedEmail: boolean;
  /** Lead as it should look after the patch lands. */
  lead: Lead;
}

export function buildResearchLeadPatch(input: {
  lead: Lead;
  research: ResearchResult;
  researchAt: string;
  complete: boolean;
  /** Website actually inspected, when known (never a mismatched site). */
  website?: string | null;
  decisionMaker?: { name: string; role: string } | null;
  decisionMakerEvidence?: ResearchDecisionMakerEvidence | null;
}): ResearchLeadPatch {
  const { lead, research, researchAt, complete } = input;
  const gate = assessEmailGate(lead);
  const status = statusAfterResearch({
    currentStatus: lead.status,
    complete,
    verifiedEmail: gate.verified,
  });

  const patch: Record<string, unknown> = {
    research: stripOversizedInlineImages(research),
    research_at: researchAt,
    research_ok: complete,
    status,
    updated_at: researchAt,
  };
  const next: Lead = {
    ...lead,
    research,
    research_at: researchAt,
    research_ok: complete,
    status,
    updated_at: researchAt,
  };

  // Fill blank fields only, and only from evidence this run produced. A
  // mismatched site proves nothing about this lead, so its URL/name are
  // never written onto the record.
  if (!research.entity_mismatch) {
    const website = input.website ?? inferLeadWebsite(lead);
    if (blank(lead.website) && website && isRealSourceUrl(website)) {
      patch.website = website;
      next.website = website;
    }
    if (blank(lead.industry) && String(research.industry ?? "").trim()) {
      patch.industry = String(research.industry).trim();
      next.industry = patch.industry as string;
    }

    const evidence = input.decisionMakerEvidence ?? null;
    const decisionMaker = input.decisionMaker ?? research.decision_maker ?? null;
    if (decisionMaker?.name?.trim()) {
      const name = decisionMaker.name.trim();
      const role = String(decisionMaker.role ?? "").trim();
      // Only adopt a name into a blank contact, or confirm the same name.
      // A different stored contact is a human decision, not ours to overwrite.
      const sameName =
        !blank(lead.contact_name) &&
        String(lead.contact_name).trim().toLowerCase() === name.toLowerCase();
      if (blank(lead.contact_name) || sameName) {
        if (blank(lead.contact_name)) {
          patch.contact_name = name;
          next.contact_name = name;
        }
        if (blank(lead.role) && role) {
          patch.role = role;
          next.role = role;
        }
        // Name verification is server-issued proof: it needs the exact
        // quote on the prospect's own domain, matching Gatekeeper's rule.
        const ownHost = hostOfUrl(next.website ?? website ?? "");
        const evidenceHost = evidence ? hostOfUrl(evidence.source_url) : "";
        if (
          evidence &&
          evidence.exact_quote.trim() &&
          isRealSourceUrl(evidence.source_url) &&
          ownHost &&
          evidenceHost === ownHost &&
          lead.contact_name_verified !== true
        ) {
          const contactEvidence = {
            sourceUrl: evidence.source_url,
            quote: evidence.exact_quote,
            matchedRole: role,
            method: "live_site_quote" as const,
          };
          patch.contact_name_verified = true;
          patch.contact_name_evidence = contactEvidence;
          next.contact_name_verified = true;
          next.contact_name_evidence = contactEvidence;
          // Keep the research blob's copy in step with the lead columns.
          const stored = patch.research as ResearchResult;
          stored.contact_name_verified = true;
          stored.contact_name_evidence = contactEvidence;
          next.research = stored;
        }
      }
    }
  }

  return { patch, status, complete, verifiedEmail: gate.verified, lead: next };
}
