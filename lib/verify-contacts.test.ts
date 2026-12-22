import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { verifyOrRecoverRealEmail } from "./email-verification/verifyAndRecover";
import { isLeadMissingVerifiedContact } from "./search/contactGate";

test("a guessed role address published on the prospect's own site verifies", async () => {
  const result = await verifyOrRecoverRealEmail({
    lead: {
      business: "Grace Chapel",
      website: "https://gracechapel.org",
      location: "Houston, TX",
      email: "info@gracechapel.org",
      email_source: "sheet_import_unverifiable",
      status: "needs_contact",
    },
    currentEmail: "info@gracechapel.org",
    persist: false,
    skipDns: true,
    skipWebSearch: true,
    deepHunt: true,
    sitePages: {
      "https://gracechapel.org/contact":
        '<p>Questions? <a href="mailto:info@gracechapel.org">info@gracechapel.org</a></p>',
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.recovered, false);
  assert.equal(result.email, "info@gracechapel.org");
  assert.equal(result.source, "live_site");
});

test("unverified definition matches the email gate and never flags verified leads", () => {
  assert.equal(
    isLeadMissingVerifiedContact({ business: "", email: "info@church.org", email_verified: true }).needsVerification,
    false,
  );
  assert.equal(
    isLeadMissingVerifiedContact({ business: "Church", email: "info@church.org", email_verified: false, phone: "5550100" })
      .needsVerification,
    true,
  );
  assert.match(
    isLeadMissingVerifiedContact({ email: "placeholder@example.com" }).reasons.join(" "),
    /Placeholder/,
  );
});

test("bulk Verify contacts is wired into Research and Leads with progress/cancel", () => {
  const research = readFileSync("app/research/page.tsx", "utf8");
  const leads = readFileSync("app/leads/page.tsx", "utf8");
  const component = readFileSync("components/BulkVerifyContacts.tsx", "utf8");
  const route = readFileSync("app/api/leads/verify-contacts/route.ts", "utf8");
  assert.match(research, /BulkVerifyContacts/);
  assert.match(research, /2 · Verify contacts before qualifying/);
  assert.match(leads, /BulkVerifyContacts/);
  assert.match(component, /Stop after this batch/);
  assert.match(component, /Qualify is unlocked/);
  assert.match(route, /verifyContactsChunk/);
});

import { isInvalidContactLead, leadContactVerification } from "./contact-verification";
import { DATA_COLUMNS, READ_ONLY_COLUMNS, listColumns } from "./data-write";

test("persisted invalid verdict is identifiable from slim list columns", () => {
  // List reads omit research; the verdict must survive on slim columns.
  for (const col of [
    "email_verification_state",
    "email_verification_reason",
    "email_verification_checked_at",
    "email_verification_email",
  ]) {
    assert.ok(DATA_COLUMNS.leads.includes(col), col);
    assert.ok(listColumns("leads").includes(col), `list carries ${col}`);
    assert.ok(READ_ONLY_COLUMNS.leads.includes(col), `browser cannot forge ${col}`);
  }
  assert.ok(!listColumns("leads").includes("research"));
  const verdict = leadContactVerification({
    email: "office@deadchurch.org",
    email_verified: false,
    email_verification_state: "invalid",
    email_verification_reason: "Current address is invalid (Domain has no live MX mail servers.)",
    email_verification_checked_at: "2026-12-22T01:00:00.000Z",
    email_verification_email: "office@deadchurch.org",
  });
  assert.equal(verdict.state, "invalid");
  assert.equal(verdict.invalid, true);
  assert.equal(verdict.label, "Invalid contact");
  assert.match(verdict.reason ?? "", /no live MX/);
  assert.equal(verdict.checkedAt, "2026-12-22T01:00:00.000Z");
});

test("legacy research-JSON verdict still identifies invalid in detail", () => {
  const verdict = leadContactVerification({
    email: "info@gone.org",
    email_verified: false,
    research: {
      contact_verification_state: "invalid",
      contact_verification_reason: "SMTP server rejected this mailbox.",
      contact_checked_at: "2026-12-21T20:00:00.000Z",
    },
  });
  assert.equal(verdict.invalid, true);
  assert.match(verdict.reason ?? "", /rejected/);
});

test("risky, unverifiable and unchecked are never invalid or bulk-deletable", () => {
  for (const state of ["risky", "unverifiable"] as const) {
    const lead = {
      email: "info@church.org",
      email_verified: false,
      email_verification_state: state,
      email_verification_email: "info@church.org",
    };
    assert.equal(isInvalidContactLead(lead), false, state);
    assert.equal(leadContactVerification(lead).state, state);
  }
  assert.equal(isInvalidContactLead({ email: "info@church.org", email_verified: false }), false);
  assert.equal(isInvalidContactLead({ email: "info@church.org", email_verified: null }), false);
  assert.equal(
    isInvalidContactLead({
      email: "info@church.org",
      email_verified: true,
      email_verification_state: "invalid",
      email_verification_email: "old@church.org",
    }),
    false,
    "verified recovery wins over stale invalid",
  );
});

test("inherent invalid scope kept; verdict for a changed address is void", () => {
  assert.equal(isInvalidContactLead({ email: null }), true);
  assert.equal(isInvalidContactLead({ email: "x@example.com" }), true);
  assert.equal(isInvalidContactLead({ email: "not-an-email" }), true);
  assert.equal(isInvalidContactLead({ email: "info@church.org", do_not_contact: true }), true);
  assert.equal(
    isInvalidContactLead({
      email: "new@church.org",
      email_verified: false,
      email_verification_state: "invalid",
      email_verification_email: "dead@church.org",
    }),
    false,
    "address changed since verdict: must re-verify, not delete",
  );
});

test("verify persists verdict columns and Leads filters/badges/deletes invalid only", () => {
  const server = readFileSync("lib/verify-contacts-server.ts", "utf8");
  const leads = readFileSync("app/leads/page.tsx", "utf8");
  const migration = readFileSync(
    "supabase/migrations/20270210000000_lead_email_verification_verdict.sql",
    "utf8",
  );
  assert.match(server, /email_verification_state: state/);
  assert.match(server, /email_verification_reason: reason/);
  assert.match(server, /email_verification_checked_at: now/);
  assert.match(server, /email_verification_state: "verified"/);
  assert.match(leads, /Invalid contact \(\{invalidContactLeads\.length\}\)/);
  assert.match(leads, /isInvalidContactLead\(l\)/);
  assert.match(leads, /leadContactVerification\(lead\)/);
  assert.match(leads, /Contact check/);
  assert.match(leads, /Risky, unverifiable and merely-unchecked/);
  assert.match(migration, /contact_verification_state/);
  assert.match(migration, /backfill|Backfill/);
});
