import { assessEmailGate } from "./email-gate";
import { evaluateGreetingName, isTeamGreetingName } from "./contact-name";
import { greetingOf } from "./gatekeeper/inspect";
import type { GatekeeperLead } from "./gatekeeper/types";

/**
 * Rewrite/draft preflight checklist (2026-12-21 direction): everything is
 * put in check BEFORE save/ready — verified recipient, confirmed name or
 * team greeting, personalized first line citing a verified research fact,
 * a specific observation, one clear ask, compliant PS/opt-out, sign-off
 * with sender name, link count, no unsupported claims, specific subject.
 * The rewrite loop (generate -> self-check -> repair -> re-check, bounded)
 * only saves as ready when every item passes; otherwise held with the
 * exact remaining reasons. Never "ready" rubbish.
 */

export interface PreflightItem { id: string; label: string; passed: boolean; reason?: string }
export interface PreflightResult { passed: boolean; items: PreflightItem[]; reasons: string[] }

const UNSUPPORTED_CLAIM_RE =
  /\b(guarantee[ds]?|double your|triple your|#1|best in|churches like yours|everyone is|proven results|increase (?:your )?(?:giving|attendance|revenue) by \d)/i;
const GENERIC_SUBJECT_RE = /^(quick idea|hello|hi|question|following up|touching base|introduction|opportunity)$/i;

function tokens(text: string): Set<string> {
  return new Set(text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 3));
}

export function runDraftPreflight(input: {
  subject: string;
  body: string;
  lead: GatekeeperLead | null;
  senderName: string;
  /** True when the opt-out footer setting appends PS/opt-out at send. */
  includeOptOutFooter?: boolean;
}): PreflightResult {
  const items: PreflightItem[] = [];
  const add = (id: string, label: string, passed: boolean, reason?: string) =>
    items.push({ id, label, passed, ...(passed ? {} : { reason }) });
  const body = String(input.body ?? "");
  const subject = String(input.subject ?? "").trim();
  const lead = input.lead;

  const gate = assessEmailGate(lead ? {
    email: lead.email ?? null, email_norm: lead.email ?? null,
    email_verified: lead.email_verified ?? null, do_not_contact: lead.do_not_contact ?? null,
    status: lead.status as never,
  } : null);
  add("verified_recipient", "Verified recipient", gate.verified, gate.reason);

  const greeting = greetingOf(body);
  const nameEvidenceOk = Boolean(lead?.contact_name_verified) && Boolean(lead?.contact_name_evidence?.quote?.trim());
  if (!greeting) {
    add("confirmed_name", "Confirmed name or team greeting", false, "Missing greeting. Use the verified contact name, or a team greeting when no name is confirmed.");
  } else if (!greeting.name || /^(there|team)$/i.test(greeting.name) || isTeamGreetingName(greeting.name, { website: lead?.website, email: lead?.email })) {
    add("confirmed_name", "Confirmed name or team greeting", true);
  } else {
    const verdict = evaluateGreetingName({
      greetingName: greeting.name,
      contactName: lead?.contact_name ?? null,
      companyName: lead?.business ?? null,
      role: lead?.role ?? null,
      verified: nameEvidenceOk,
      website: lead?.website ?? null,
      email: lead?.email ?? null,
    });
    add("confirmed_name", "Confirmed name or team greeting", verdict.ok,
      verdict.ok ? undefined : `Greeting name is not confirmed by a verified source; use ${verdict.suggested} instead.`);
  }

  const facts = [
    ...(lead?.research?.appreciation_hooks ?? []),
    ...(lead?.research?.verified_facts ?? []).map((f) => (typeof f === "string" ? f : f.fact)),
    ...(lead?.research?.verified_site_issues ?? []).map((i) => String(i.issue ?? "")),
  ].filter(Boolean);
  const paragraphs = body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const firstLine = paragraphs.find((p) => !/^(hi|hello|hey|dear)\b/i.test(p)) ?? "";
  const firstTokens = tokens(firstLine);
  const citesFact = facts.some((fact) => {
    const factTokens = tokens(fact);
    let overlap = 0;
    for (const t of factTokens) if (firstTokens.has(t)) overlap += 1;
    return overlap >= 2;
  });
  add("personalized_first_line", "Personalized first line citing a verified fact", citesFact,
    "The first line does not cite a verified research fact about this prospect. Rewrite it from the verified research.");
  add("specific_observation", "Specific observation", facts.length > 0 && citesFact,
    "No specific verified observation is used. Research first, then rewrite.");

  const asks = (body.match(/\?/g) ?? []).length;
  add("one_clear_ask", "One clear ask", asks === 1,
    asks === 0 ? "No clear ask: end with one specific question." : `Too many asks (${asks} questions): keep one clear ask.`);

  // Compliance follows the footer setting: footer on appends/requires the
  // opt-out; footer explicitly off is the user's choice and copy must not
  // carry a forced footer. Unknown setting defaults to requiring it.
  const hasPsOrOptOut =
    input.includeOptOutFooter === false ||
    /\bp\.?\s?s\.?\b/i.test(body) || /opt[-\s]?out|unsubscribe/i.test(body) || input.includeOptOutFooter === true;
  add("ps_opt_out", "Compliant PS / opt-out", hasPsOrOptOut,
    "No PS/opt-out line and the opt-out footer is off. Turn the footer on or add a compliant PS.");

  const senderFirst = String(input.senderName ?? "").trim().split(/\s+/)[0] ?? "";
  add("sign_off", "Sign-off with sender name", Boolean(senderFirst) && body.toLowerCase().includes(senderFirst.toLowerCase()),
    "Sign-off is missing the sender's name.");

  const links = (body.match(/https?:\/\/|www\./gi) ?? []).length;
  add("link_count", "Link count", links <= 2, `Too many links (${links}); keep at most 2.`);

  add("no_unsupported_claims", "No unsupported claims", !UNSUPPORTED_CLAIM_RE.test(body),
    "The copy makes an unsupported claim. Remove guarantees and unproven comparisons.");

  add("specific_subject", "Specific subject", subject.length >= 8 && !GENERIC_SUBJECT_RE.test(subject),
    "Subject is generic. Make it specific to this prospect.");

  const reasons = items.filter((i) => !i.passed && i.reason).map((i) => i.reason!);
  return { passed: reasons.length === 0, items, reasons };
}

/**
 * Bounded rewrite loop: generate -> self-check -> repair with exact
 * failures fed back -> re-check. Returns ready copy only when the full
 * checklist passes; otherwise the exact remaining reasons (held).
 */
export async function runRewritePreflightLoop(input: {
  generate: (feedback: string[]) => Promise<{ subject: string; body: string } | null>;
  lead: GatekeeperLead | null;
  senderName: string;
  includeOptOutFooter?: boolean;
  attempts?: number;
}): Promise<{ ready: boolean; subject?: string; body?: string; reasons: string[]; attemptsUsed: number }> {
  let feedback: string[] = [];
  const attempts = Math.max(1, Math.min(4, input.attempts ?? 3));
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const draft = await input.generate(feedback);
    if (!draft) { feedback = ["Return a complete email with subject and body."]; continue; }
    const check = runDraftPreflight({
      subject: draft.subject, body: draft.body, lead: input.lead,
      senderName: input.senderName, includeOptOutFooter: input.includeOptOutFooter,
    });
    if (check.passed) return { ready: true, subject: draft.subject, body: draft.body, reasons: [], attemptsUsed: attempt };
    feedback = check.reasons;
    if (attempt === attempts) return { ready: false, reasons: check.reasons, attemptsUsed: attempt };
  }
  return { ready: false, reasons: feedback, attemptsUsed: attempts };
}
