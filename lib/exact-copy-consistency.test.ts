import assert from "node:assert/strict";
import test from "node:test";
import { verifyGatekeeperCopy } from "./gatekeeper/repair";
import { checkExactScheduledCopy } from "./scheduled-repair";
import { contentHash } from "./gatekeeper/hash";

const now = new Date().toISOString();
const lead = {
  id: "lead_dlanier",
  business: "Christ Central Church",
  contact_name: "Shane",
  role: "Pastor",
  contact_name_verified: true,
  email: "dlanier@christcentralchurch.com",
  website: "https://christcentralchurch.com",
  contact_name_evidence: {
    sourceUrl: "https://christcentralchurch.com/about",
    quote: "Shane Miller, Lead Pastor",
    matchedRole: "Lead Pastor",
    method: "live_site_quote",
  },
  status: "new",
  research: {
    business_name_confirmed: true,
    summary: "Christ Central Church runs a weekly food pantry.",
    checked_at: now,
    website_status: "reachable",
    website_facts: ["Live site reachable."],
    verified_facts: [{ fact: "Weekly food pantry serves 200 families", source: "https://christcentralchurch.com/about" }],
    appreciation_hooks: ["Weekly food pantry serves 200 families"],
    verified_site_issues: [
      { category: "performance_mobile", severity: "major", issue: "Mobile menu is unusable", proof: "tap targets are 18px", fix: "Rebuild navigation" },
    ],
  },
} as never;

// Fix-produced copy whose sign-off lacks sender role/company: protocol
// normalises it. Previously fix passed+hashed this exact text, then
// scheduling held it unchanged ("exact approved copy needs changes").
const SUBJECT = "a quick idea for christ central";
const BODY =
  "Hi Shane,\n\nYour food pantry serves 200 families every week, and that steady care is rare.\n\nLooking at how people reach you on a phone, the menu is unusable: the tap targets are 18px, so visitors can't find your service times.\n\nI help churches fix exactly that. Would you like me to send a quick example?\n\nBest,\nGodswill Okoi";

test("fix-produced copy schedules: normalised copy passes fix verdict and exact schedule check", () => {
  const message = { id: "m1", lead_id: "lead_dlanier", subject: SUBJECT, body: BODY, kind: "initial" as const, status: "pending_approval" };
  const verdict = verifyGatekeeperCopy({
    message,
    lead,
    senderName: "Godswill Okoi",
    senderCompany: "Knowrevo",
    senderRole: "Founder",
    allowCallAsk: false,
  });
  // Un-normalised copy must not pass/hash.
  assert.equal(verdict.passed, false, verdict.reasons.join("; "));
  assert.ok(
    verdict.normalizedSubject !== SUBJECT || verdict.normalizedBody !== BODY,
    "protocol normalisation expected",
  );

  const normalized = { subject: verdict.normalizedSubject, body: verdict.normalizedBody };
  const reVerdict = verifyGatekeeperCopy({
    message: { ...message, ...normalized },
    lead,
    senderName: "Godswill Okoi",
    senderCompany: "Knowrevo",
    senderRole: "Founder",
    allowCallAsk: false,
  });
  assert.equal(reVerdict.passed, true, reVerdict.reasons.join("; "));

  const exact = checkExactScheduledCopy({
    message: { id: "m1", lead_id: "lead_dlanier", ...normalized, kind: "initial", status: "approved" },
    lead,
    senderName: "Godswill Okoi",
    senderCompany: "Knowrevo",
    senderRole: "Founder",
    verifiedHash: contentHash(normalized.subject, normalized.body),
  });
  assert.equal(exact.passed, true, exact.reasons.join("; "));
  assert.equal(exact.subject, normalized.subject);
  assert.equal(exact.body, normalized.body);
});
