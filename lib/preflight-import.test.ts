import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyEmailSmtp } from "./email-verification/smtpVerify";
import { runDraftPreflight, runRewritePreflightLoop } from "./preflight";
import type { GatekeeperLead } from "./gatekeeper/types";

const deliverability = async (email: string) => ({
  email, syntaxValid: email.includes("@"), domain: email.split("@")[1] ?? "",
  disposable: email.endsWith("mailinator.com"), mxVerified: true,
  mxRecords: ["mx.example.org"], emailType: "direct" as const, deliverable: true,
});
const transport = (codes: Record<string, number>) => ({
  async rcpt(_host: string, email: string) {
    const code = email.includes("probe") ? (codes.probe ?? 550) : (codes.rcpt ?? 250);
    return { code, line: `${code} reply` };
  },
});

test("import gate states: verified / catch-all risky / rejected invalid / timeout unverifiable", async () => {
  // gmail.com has live MX; transport is injected so no real SMTP happens.
  const ok = await verifyEmailSmtp("pastor.dana@gmail.com", { transport: transport({}), deliverability });
  assert.equal(ok.state, "verified");
  assert.ok(ok.checkedAt && ok.evidence);
  const catchAll = await verifyEmailSmtp("pastor.dana@gmail.com", { transport: transport({ probe: 250 }), deliverability });
  assert.equal(catchAll.state, "risky");
  const rejected = await verifyEmailSmtp("pastor.dana@gmail.com", { transport: transport({ rcpt: 550 }), deliverability });
  assert.equal(rejected.state, "invalid");
  const timeout = await verifyEmailSmtp("pastor.dana@gmail.com", {
    transport: { async rcpt() { throw new Error("SMTP timeout"); } }, deliverability,
  });
  assert.equal(timeout.state, "unverifiable");
  const disposable = await verifyEmailSmtp("x@mailinator.com", { transport: transport({}), deliverability });
  assert.equal(disposable.state, "invalid");
  const syntax = await verifyEmailSmtp("not-an-email", { transport: transport({}), deliverability });
  assert.equal(syntax.state, "invalid");
});

const lead = {
  id: "l1", business: "Grace Church", contact_name: "Dana Lanier", role: "Pastor",
  email: "dana@gracechurch.org", email_verified: true, contact_name_verified: true,
  contact_name_evidence: { sourceUrl: "https://gracechurch.org/team", quote: "Pastor Dana Lanier", matchedRole: "Pastor", method: "live_site_quote" },
  research: { appreciation_hooks: ["Your Wednesday food pantry serves local families every week"] },
} as unknown as GatekeeperLead;

const goodBody = `Hi Pastor Dana,

Your Wednesday food pantry serves local families every week, and that kind of steady care says a lot about Grace Church.

I help churches make it easier for new families to plan a first visit online. Would a short look at your visit page be useful?

Best,
Godswill
P.S. Reply opt out and I will not write again.`;

test("preflight checklist passes complete copy and names exact failures", () => {
  const ok = runDraftPreflight({ subject: "Grace Church food pantry", body: goodBody, lead, senderName: "Godswill Okoi", includeOptOutFooter: true });
  assert.equal(ok.passed, true, ok.reasons.join(" | "));
  const bad = runDraftPreflight({
    subject: "Quick idea",
    body: "Hi Pastor New,\n\nChurches like yours guarantee growth. Want a call? Or a demo?\n\nThanks",
    lead: { ...lead, email_verified: false } as GatekeeperLead,
    senderName: "Godswill Okoi",
  });
  assert.equal(bad.passed, false);
  assert.ok(bad.reasons.some((r) => /not been verified/.test(r)));
  assert.ok(bad.reasons.some((r) => /not confirmed/.test(r)));
  assert.ok(bad.reasons.some((r) => /first line/.test(r)));
  assert.ok(bad.reasons.some((r) => /Too many asks/.test(r)));
  assert.ok(bad.reasons.some((r) => /unsupported claim/.test(r)));
  assert.ok(bad.reasons.some((r) => /generic/.test(r)));
});

test("rewrite loop repairs with feedback and only returns ready when all pass", async () => {
  let calls = 0;
  const result = await runRewritePreflightLoop({
    lead, senderName: "Godswill Okoi", includeOptOutFooter: true,
    generate: async (feedback) => {
      calls += 1;
      if (calls === 1) return { subject: "Quick idea", body: "Hi there,\n\nGeneric pitch. Interested?" };
      assert.ok(feedback.length > 0);
      return { subject: "Grace Church food pantry", body: goodBody };
    },
  });
  assert.equal(result.ready, true);
  assert.equal(result.attemptsUsed, 2);
  const held = await runRewritePreflightLoop({
    lead, senderName: "Godswill Okoi", attempts: 2,
    generate: async () => ({ subject: "Quick idea", body: "Hi there,\n\nGeneric pitch. Interested?" }),
  });
  assert.equal(held.ready, false);
  assert.ok(held.reasons.length > 0);
});
