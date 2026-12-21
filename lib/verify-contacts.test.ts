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
