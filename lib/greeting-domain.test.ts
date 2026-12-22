import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanOrgDisplayName,
  evaluateGreetingName,
  isDomainLikeName,
  isTeamGreetingName,
  repairDomainGreeting,
  safeGreeting,
} from "./contact-name";
import { normalizeEmailGreeting } from "./outreach-utils";
import { buildAutoFollowUpCopy } from "./followups/auto-sequence";
import { inspectEmailDeterministically } from "./gatekeeper/inspect";
import { sanitizeGatekeeperCopy } from "./gatekeeper/repair";
import { repairedFollowUpBody } from "./scheduler-server";
import { DEFAULT_SETTINGS, type Lead } from "./types";

test("domain/email/website is never a greeting name", () => {
  for (const bad of [
    "calvaryccm.com team",
    "thefoundrywv.com team",
    "www.calvaryccm.com team",
    "info@calvaryccm.com",
    "https://calvaryccm.com",
  ]) {
    assert.equal(isDomainLikeName(bad), true, bad);
    assert.equal(isTeamGreetingName(bad), false, bad);
    const verdict = evaluateGreetingName({ greetingName: bad, companyName: bad.replace(/ team$/, "") });
    assert.equal(verdict.ok, false, bad);
    assert.equal(verdict.problem, "domain_name", bad);
    assert.equal(verdict.suggested, "Hello team,", bad);
  }
  // Bare domain stem, caught via the lead's website/email.
  assert.equal(
    isDomainLikeName("calvaryccm team", { website: "https://calvaryccm.com", email: "info@calvaryccm.com" }),
    true,
  );
  assert.equal(cleanOrgDisplayName("calvaryccm.com"), null);
  assert.equal(cleanOrgDisplayName("Calvary Community Church"), "Calvary Community Church");
});

test("safe greeting priority: verified person > church display name > Hello team", () => {
  assert.equal(
    safeGreeting({ contactName: "Dana Whitfield", companyName: "calvaryccm.com", role: "Pastor", verified: true }),
    "Hi Pastor Dana,",
  );
  assert.equal(
    safeGreeting({ contactName: null, companyName: "Calvary Community Church", verified: false }),
    "Hello Calvary Community Church team,",
  );
  assert.equal(
    safeGreeting({ contactName: null, companyName: "calvaryccm.com", verified: false }),
    "Hello team,",
  );
  assert.equal(
    safeGreeting({ contactName: null, companyName: "thefoundrywv.com", verified: false }),
    "Hello team,",
  );
});

test("stored domain greetings are repaired, other copy untouched", () => {
  const body = "Hello calvaryccm.com team,\n\nJust checking in on my note below.\n\nBest,\nGodswill";
  assert.equal(
    repairDomainGreeting(body, { companyName: "calvaryccm.com", website: "https://calvaryccm.com" }),
    "Hello team,\n\nJust checking in on my note below.\n\nBest,\nGodswill",
  );
  assert.equal(
    normalizeEmailGreeting(body, null, null, false, "calvaryccm.com"),
    "Hello team,\n\nJust checking in on my note below.\n\nBest,\nGodswill",
  );
  const good = "Hello Calvary Community Church team,\n\nBody.";
  assert.equal(repairDomainGreeting(good, { companyName: "Calvary Community Church" }), good);
});

test("auto follow-up copy never greets a domain", () => {
  const copy = buildAutoFollowUpCopy({
    lead: {
      business: "thefoundrywv.com",
      contact_name: null,
      role: null,
      contact_name_verified: false,
      website: "https://thefoundrywv.com",
      email: "info@thefoundrywv.com",
    },
    initialMessage: { subject: "Quick question about your site", body: "Hello team,\n\nBody." },
    followupNumber: 1,
    maxFollowUps: 5,
    settings: DEFAULT_SETTINGS,
  });
  assert.match(copy.body, /^Hello team,/);
  assert.doesNotMatch(copy.body, /thefoundrywv\.com team/);
});

test("Gatekeeper holds domain greeting and deterministic fix repairs it", () => {
  const lead = {
    id: "lead1",
    business: "calvaryccm.com",
    website: "https://calvaryccm.com",
    email: "info@calvaryccm.com",
    contact_name: null,
    role: null,
    contact_name_verified: false,
    status: "qualified",
    email_verified: true,
  } as never;
  const message = {
    id: "m1",
    lead_id: "lead1",
    subject: "Quick question about your site",
    body: "Hello calvaryccm.com team,\n\nYour food pantry serves 200 families every week, and that steady care is rare.\n\nI help churches make their websites easier for first-time visitors to use on a phone. Would you like me to send a quick example?\n\nBest,\nGodswill Okoi",
    kind: "initial" as const,
    status: "scheduled",
  };
  const result = inspectEmailDeterministically({ message, lead, senderName: "Godswill Okoi" });
  const hygiene = result.checks.find((c) => c.id === "greeting_hygiene");
  assert.equal(hygiene?.passed, false);
  const fix = sanitizeGatekeeperCopy({ subject: message.subject, body: message.body, lead, senderName: "Godswill Okoi", senderCompany: "" });
  assert.ok(fix);
  assert.match(fix.body, /^Hello team,/);
  assert.doesNotMatch(fix.body, /calvaryccm\.com team/);
  const recheck = inspectEmailDeterministically({ message: { ...message, body: fix.body }, lead, senderName: "Godswill Okoi" });
  assert.equal(recheck.checks.find((c) => c.id === "greeting_hygiene")?.passed, true);
});

test("scheduled follow-up repair uses verified person, else Hello team", () => {
  const base = {
    business: "calvaryccm.com",
    website: "https://calvaryccm.com",
    email: "info@calvaryccm.com",
    role: "Pastor",
  } as Lead;
  assert.match(
    repairedFollowUpBody(
      { body: "Hello calvaryccm.com team,\n\nChecking in." },
      { ...base, contact_name: null, contact_name_verified: false } as Lead,
    ),
    /^Hello team,/,
  );
  assert.match(
    repairedFollowUpBody(
      { body: "Hello calvaryccm.com team,\n\nChecking in." },
      {
        ...base,
        contact_name: "Dana Whitfield",
        contact_name_verified: true,
        contact_name_evidence: { sourceUrl: "https://calvaryccm.com/staff", quote: "Pastor Dana Whitfield", matchedRole: "Pastor", method: "live_site_quote" },
      } as Lead,
    ),
    /^Hi Pastor Dana,/,
  );
});
