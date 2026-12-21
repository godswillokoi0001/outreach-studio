import test from "node:test";
import assert from "node:assert/strict";
import { filterGreetingNameDemands, buildGatekeeperSemanticPrompt } from "./gatekeeper/semantic";
import { approvalGateRefusal, isSeedOrTestRecipient } from "./gatekeeper/approval-gate";
import { verificationDiagnostics } from "./email-gate";

test("greeting: team greeting never held for lacking a specific person", () => {
  const reasons = [
    "Greeting uses a generic church name instead of a specific person's name.",
    "Sentence 1 recites their About page.",
  ];
  assert.deepEqual(filterGreetingNameDemands(reasons, false), ["Sentence 1 recites their About page."]);
  assert.deepEqual(filterGreetingNameDemands(reasons, true), reasons);
  const prompt = buildGatekeeperSemanticPrompt({
    subject: "Quick idea", body: "Hello Grace Church team,\n\nBody.", business: "Grace Church",
    contactName: null, hooks: [], issues: [],
  });
  assert.match(prompt.system, /never reject it for lacking a specific person's name/);
  assert.match(prompt.user, /do not demand a name/);
});

test("seed/test recipients cannot approve or schedule", () => {
  for (const email of ["test@example.com", "demo@church.org", "info@test.church.org", "seed@sample.org"]) {
    assert.equal(isSeedOrTestRecipient(email), true, email);
    assert.match(
      approvalGateRefusal({ gatekeeperStatus: "passed", subject: "Hi", body: "Body", recipientEmail: email }) ?? "",
      /seed\/test/,
    );
  }
  assert.equal(isSeedOrTestRecipient("office@gracechurch.org"), false);
  assert.equal(
    approvalGateRefusal({ gatekeeperStatus: "passed", subject: "Hi", body: "Body", recipientEmail: "office@gracechurch.org" }),
    null,
  );
});

test("verification diagnostics counts honest states", () => {
  const d = verificationDiagnostics([
    { email: "a@church.org", email_verified: true, email_verified_at: "2026-12-21T10:00:00Z", status: "qualified" },
    { email: "b@church.org", email_verified: false, status: "needs_contact" },
    { email: null, status: "new" },
    { email: "x@mailinator.com", email_verified: false, status: "new" },
  ]);
  assert.deepEqual(
    { verified: d.verified, needsContact: d.needsContact, noEmail: d.noEmail, placeholder: d.placeholder, total: d.total },
    { verified: 1, needsContact: 1, noEmail: 1, placeholder: 1, total: 4 },
  );
  assert.equal(d.lastCheckedAt, "2026-12-21T10:00:00Z");
});
