import type { Lead, Message, ResearchProvenance, ResearchResult } from "./types";

/**
 * The Review Co-Pilot may only answer from records we actually stored for this
 * one email and lead. These helpers build that evidence bundle and enforce the
 * honesty law deterministically — the model never gets to defend a guess.
 */

export interface ReviewChatLead {
  business: string | null;
  contact_name: string | null;
  role: string | null;
  email: string | null;
  phone: string | null;
  website: string | null;
  location: string | null;
}

export interface ReviewChatSnapshot {
  subject: string;
  body: string;
  lead: ReviewChatLead;
  research: ResearchResult | null;
  provenance: ResearchProvenance[];
  verifiedIssues: string[];
  hooks: string[];
  auditEvidence: string[];
  researchSummary: string;
  researchAt: string | null;
}

const HONORIFIC = "(?:Bishop|Pastor|Reverend|Rev\\.?|Father|Dr\\.?|Mr\\.?|Mrs\\.?|Ms\\.?|CEO|Founder|Director)";

function clean(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

export function reviewLeadFromRow(row: Record<string, unknown> | null | undefined): ReviewChatLead {
  return {
    business: clean(row?.business) || null,
    contact_name: clean(row?.contact_name) || null,
    role: clean(row?.role) || null,
    email: clean(row?.email) || null,
    phone: clean(row?.phone) || null,
    website: clean(row?.website) || null,
    location: clean(row?.location) || null,
  };
}

export function buildReviewChatSnapshot(input: {
  message: Pick<Message, "subject" | "body">;
  lead: ReviewChatLead;
  research: ResearchResult | null;
  researchAt?: string | null;
}): ReviewChatSnapshot {
  const research = input.research ?? null;
  const provenance = Array.isArray(research?.provenance) ? research!.provenance! : [];
  return {
    subject: clean(input.message.subject),
    body: (input.message.body ?? "").replace(/\r\n/g, "\n"),
    lead: input.lead,
    research,
    provenance,
    verifiedIssues: [
      ...(research?.verified_site_issues ?? []).map((issue) => `${issue.category}: ${issue.issue}`),
      ...(research?.opportunity_findings ?? []).map((issue) => `${issue.category}: ${issue.issue}`),
    ],
    hooks: research?.appreciation_hooks ?? [],
    auditEvidence: (research?.audit_evidence ?? []).map(
      (item) => `${item.evidence_type}: ${item.issue} — ${item.proof}`,
    ),
    researchSummary: clean(research?.summary),
    researchAt: input.researchAt ?? research?.checked_at ?? null,
  };
}

/** Names/titles the draft claims, e.g. "Bishop David". */
export function claimedPeople(text: string): string[] {
  const source = (text ?? "").replace(/\s+/g, " ");
  const claims = new Set<string>();
  const pattern = new RegExp(`\\b${HONORIFIC}\\s+[A-Z][a-z'’-]+(?:\\s+[A-Z][a-z'’-]+)?`, "g");
  for (const match of source.matchAll(pattern)) {
    if (match[0]) claims.add(match[0].replace(/\s+/g, " ").trim());
  }
  return Array.from(claims);
}

function evidenceText(snapshot: ReviewChatSnapshot): string {
  return [
    ...snapshot.provenance.flatMap((p) => [p.value, p.exact_quote, p.source_url]),
    snapshot.lead.contact_name ?? "",
    snapshot.lead.role ?? "",
  ]
    .join(" \n ")
    .toLowerCase();
}

/** A claim is proven only when it appears in a stored provenance quote/value. */
export function unverifiedClaims(snapshot: ReviewChatSnapshot, text: string): string[] {
  const evidence = evidenceText(snapshot);
  return claimedPeople(text).filter((claim) => !evidence.includes(claim.toLowerCase()));
}

/**
 * Deterministic confession prepended to the answer, so an unverified name can
 * never be glossed over by the language model.
 */
export function honestyNotice(snapshot: ReviewChatSnapshot, text: string): string | null {
  const claims = unverifiedClaims(snapshot, text);
  if (claims.length === 0) return null;
  const where = snapshot.lead.website || snapshot.lead.business || "this lead's records";
  const verified = snapshot.lead.contact_name
    ? `the verified contact is ${snapshot.lead.contact_name}${snapshot.lead.role ? ` (${snapshot.lead.role})` : ""}`
    : "no verified named contact is stored for this lead";
  return `I checked the stored research proof for this lead and cannot verify ${claims
    .map((c) => `"${c}"`)
    .join(", ")} on ${where}. That name appears unverified or mixed in from a broader search result. ${verified}; I recommend replacing the unverified name with a clean greeting before sending.`;
}

/** Render the evidence bundle for the model, with exact quotes and URLs. */
export function renderEvidence(snapshot: ReviewChatSnapshot): string {
  const lines: string[] = [];
  lines.push(`LEAD: ${snapshot.lead.business ?? "unknown"} · contact: ${snapshot.lead.contact_name ?? "none stored"}${
    snapshot.lead.role ? ` (${snapshot.lead.role})` : ""
  } · website: ${snapshot.lead.website ?? "none"} · location: ${snapshot.lead.location ?? "unknown"}`);
  lines.push(`CURRENT SUBJECT: ${snapshot.subject || "(none)"}`);
  lines.push(`CURRENT BODY:\n${snapshot.body.slice(0, 4000) || "(empty)"}`);
  lines.push(`RESEARCH SUMMARY: ${snapshot.researchSummary || "(none stored)"}`);
  lines.push(`RESEARCH CHECKED AT: ${snapshot.researchAt ?? "(not recorded)"}`);
  lines.push(
    `PROVENANCE (${snapshot.provenance.length}):\n${
      snapshot.provenance
        .map(
          (p, i) =>
            `${i + 1}. [${p.field} · ${p.source_type} · ${p.confidence}] ${p.value}\n   url: ${p.source_url}\n   quote: "${p.exact_quote}"`,
        )
        .join("\n") || "(no structured provenance was stored)"
    }`,
  );
  lines.push(`VERIFIED ISSUES: ${snapshot.verifiedIssues.join(" | ") || "(none)"}`);
  lines.push(`APPRECIATION HOOKS: ${snapshot.hooks.join(" | ") || "(none)"}`);
  lines.push(`AUDIT EVIDENCE: ${snapshot.auditEvidence.join(" | ") || "(none)"}`);
  return lines.join("\n");
}

/** Reject a model edit that would introduce an unverifiable person name. */
export function sanitizeProposedDraft(
  snapshot: ReviewChatSnapshot,
  draft: unknown,
): { subject: string; body: string } | null {
  if (!draft || typeof draft !== "object") return null;
  const value = draft as { subject?: unknown; body?: unknown };
  const subject = clean(value.subject).slice(0, 200);
  const body = typeof value.body === "string" ? value.body.replace(/\r\n/g, "\n").trim().slice(0, 12000) : "";
  if (!body) return null;
  if (unverifiedClaims(snapshot, `${subject}\n${body}`).length > 0) return null;
  return { subject, body };
}

export const REVIEW_CHAT_QUICK_PROMPTS = [
  "Verify contact & name proof",
  "Verify website issue proof",
  "Make this sharper & more human",
] as const;

export type ReviewChatLeadRow = Pick<
  Lead,
  "business" | "contact_name" | "role" | "email" | "phone" | "website" | "location"
>;
