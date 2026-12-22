import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { countEmailGate, isVerifyContactEligible } from "./email-gate";
import { composeQueueDiagnostics, selectComposeQueue } from "./compose-batch";
import { computeDashboardStats } from "./outreach-utils";

const lead = (over: Record<string, unknown>) =>
  ({
    id: "l1",
    campaign_id: "camp-1",
    business: "Church",
    email: "info@church.org",
    email_norm: "info@church.org",
    email_verified: false,
    do_not_contact: false,
    status: "needs_contact",
    score: 90,
    ...over,
  }) as never;

test("verify eligibility: progressed/stopped unverified leads never starve the bulk chunk", () => {
  for (const status of ["sent", "disqualified", "email_generated", "approved", "suppressed", "bounced"]) {
    assert.equal(isVerifyContactEligible(lead({ status })), false, status);
  }
  for (const status of ["needs_contact", "researched", "qualified", "new", "queued_research"]) {
    assert.equal(isVerifyContactEligible(lead({ status })), true, status);
  }
  assert.equal(isVerifyContactEligible(lead({ email_verified: true })), false);
});

test("bulk verify query excludes ineligible statuses in SQL and scans pages", () => {
  const server = readFileSync("lib/verify-contacts-server.ts", "utf8");
  assert.match(server, /VERIFY_CONTACT_INELIGIBLE_STATUSES/);
  assert.match(server, /\.not\("status", "in"/);
  assert.match(server, /\.range\(offset, offset \+ pageSize - 1\)/);
  assert.doesNotMatch(server, /\.eq\("status", "needs_contact"\)/);
});

test("dashboard needs-contact uses the email gate, matching Research (284 vs 304)", () => {
  const leads = [
    lead({ id: "a", status: "needs_contact" }),
    lead({ id: "b", status: "researched", email: "b@church.org", email_norm: "b@church.org" }),
    lead({ id: "c", status: "qualified", email: "c@church.org", email_norm: "c@church.org" }),
    lead({ id: "d", status: "sent", email: "d@church.org", email_norm: "d@church.org" }),
    lead({ id: "e", status: "needs_contact", email: "e@church.org", email_norm: "e@church.org", email_verified: true }),
  ] as never[];
  assert.equal(countEmailGate(leads as never).needsContact, 3);
  const stats = computeDashboardStats({
    leads,
    campaigns: [],
    messages: [],
    replies: [],
    sendLogs: [],
    auditLogs: [],
  } as never);
  assert.equal(stats.leads.needsContact, 3);
  const store = readFileSync("lib/store.ts", "utf8");
  assert.match(store, /"email_norm",\s*\n\s*"email_verified",\s*\n\s*"do_not_contact",/);
});

test("write diagnostics explain 0 drafts when qualified already drafted / duplicate inbox", () => {
  const leads = [
    lead({ id: "q1", status: "qualified", email_verified: true }),
    lead({ id: "q2", status: "qualified", email_verified: true }), // same inbox
    lead({ id: "s1", status: "sent", email: "s@church.org", email_norm: "s@church.org", email_verified: true }),
  ] as never[];
  const messages = [
    { lead_id: "q1", campaign_id: "camp-1", kind: "initial", step: 1, status: "scheduled", to_email: "info@church.org" },
  ] as never[];
  assert.equal(selectComposeQueue({ leads, messages, campaignId: "camp-1", limit: 2 }).length, 0);
  const d = composeQueueDiagnostics({ leads, messages, campaignId: "camp-1", limit: 2 });
  assert.equal(d.queue, 0);
  assert.equal(d.alreadyDraftedOrDuplicateInbox, 2);
  assert.match(d.summary, /already ha/);
});

test("write batch scans past ineligible candidates and never toasts empty success", () => {
  const pipeline = readFileSync("lib/pipeline-client.ts", "utf8");
  assert.match(pipeline, /for \(const lead of examinedQueue\)/);
  assert.match(pipeline, /No new drafts written/);
  const research = readFileSync("app/research/page.tsx", "utf8");
  assert.match(research, /result\.processed > 0\) toast\.success\("Emails written"/);
  assert.match(research, /No new emails to write/);
});
