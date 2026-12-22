import assert from "node:assert/strict";
import test from "node:test";

import { selectComposeQueue } from "./compose-batch";
import { evaluateGreetingName, isRoleOnlyGreetingName, safeGreeting } from "./contact-name";
import {
  draftDedupeKey,
  findDuplicateDraftGroups,
  normalizeRecipientEmail,
} from "./draft-dedupe";
import { normalizeEmailGreeting } from "./outreach-utils";
import { resolveAppropriateGreeting } from "./search/decisionMaker";
import {
  classifySendFailure,
  isFailureUnfixable,
  readFailureDiagnosisFromMessage,
} from "./send-failure";
import type { Lead } from "./types";

function lead(partial: Record<string, unknown>): Lead {
  return {
    id: "lead-1",
    campaign_id: "camp-1",
    business: "Fairview Presbyterian Church",
    status: "qualified",
    email: "office@fairviewpresbyterianchurch.com",
    email_norm: "office@fairviewpresbyterianchurch.com",
    email_verified: true,
    ...partial,
  } as unknown as Lead;
}

test("duplicate drafts: sibling lead rows for one inbox produce one draft", () => {
  const leads = [
    lead({ id: "role-office", contact_name: "Church Office", role: "Church Office" }),
    lead({ id: "role-pastor", contact_name: null, role: "Senior Pastor", score: 90 }),
    lead({ id: "role-admin", contact_name: null, role: "Admin", score: 80 }),
    lead({
      id: "other-church",
      business: "Holy Apostles",
      email: "office@holyapostles.example",
      email_norm: "office@holyapostles.example",
    }),
  ];
  const queue = selectComposeQueue({ leads, messages: [], campaignId: "camp-1", limit: 10 });
  assert.deepEqual(
    queue.map((l) => l.id),
    ["role-pastor", "other-church"],
    "highest-scored sibling wins the single slot for the shared inbox",
  );
});

test("duplicate drafts: a live draft on a sibling row blocks drafting the inbox again", () => {
  const leads = [
    lead({ id: "role-office" }),
    lead({ id: "role-pastor", role: "Senior Pastor" }),
  ];
  const messages = [
    { lead_id: "role-office", kind: "initial", status: "pending_approval" },
  ] as Parameters<typeof selectComposeQueue>[0]["messages"];
  // role-office itself is already drafted; role-pastor must not draft the
  // same inbox a second time.
  const queue = selectComposeQueue({ leads, messages, campaignId: "camp-1", limit: 10 });
  assert.deepEqual(queue, []);
});

test("duplicate drafts: failed/cancelled drafts do not block a fresh draft", () => {
  const leads = [lead({ id: "role-office" }), lead({ id: "role-pastor" })];
  const messages = [
    { lead_id: "role-office", kind: "initial", status: "failed" },
  ] as Parameters<typeof selectComposeQueue>[0]["messages"];
  const queue = selectComposeQueue({ leads, messages, campaignId: "camp-1", limit: 10 });
  assert.equal(queue.length, 1);
});

test("dedupe key normalizes email and scopes by campaign/kind/step", () => {
  assert.equal(normalizeRecipientEmail(" Office@Example.COM "), "office@example.com");
  assert.equal(normalizeRecipientEmail("not-an-email"), null);
  const a = draftDedupeKey({ campaignId: "c1", email: "Office@Example.com", kind: "initial", step: 1 });
  const b = draftDedupeKey({ campaignId: "c1", email: "office@example.com", kind: "initial", step: 1 });
  const otherCampaign = draftDedupeKey({ campaignId: "c2", email: "office@example.com", kind: "initial", step: 1 });
  assert.equal(a, b);
  assert.notEqual(a, otherCampaign);
});

test("existing duplicate groups keep the newest draft", () => {
  const leads = [lead({ id: "a" }), lead({ id: "b" }), lead({ id: "c" })];
  const groups = findDuplicateDraftGroups({
    leads,
    messages: [
      { id: "m1", lead_id: "a", kind: "initial", step: 1, status: "pending_approval", updated_at: "2026-12-20T00:00:00Z" },
      { id: "m2", lead_id: "b", kind: "initial", step: 1, status: "pending_approval", updated_at: "2026-12-21T00:00:00Z" },
      { id: "m3", lead_id: "c", kind: "initial", step: 1, status: "cancelled", updated_at: "2026-12-21T01:00:00Z" },
    ],
  });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].keep.id, "m2");
  assert.deepEqual(groups[0].remove.map((m) => m.id), ["m1"]);
});

test("greeting: role placeholders are never produced or accepted", () => {
  for (const role of ["Senior Pastor", "Church Office", "Pastor", "Admin"]) {
    assert.equal(isRoleOnlyGreetingName(role), true, role);
    const verdict = evaluateGreetingName({
      greetingName: role,
      companyName: "Fairview Presbyterian Church",
      role,
      verified: false,
    });
    assert.equal(verdict.ok, false, role);
    assert.equal(verdict.problem, "role_placeholder", role);
    assert.equal(verdict.suggested, "Hello Fairview Presbyterian Church team,", role);
  }
  assert.equal(
    safeGreeting({ contactName: null, companyName: "Grace Church", role: "Senior Pastor", verified: false }),
    "Hello Grace Church team,",
  );
  assert.equal(
    safeGreeting({ contactName: "Dana Whitfield", companyName: "Grace Church", role: "Pastor", verified: false }),
    "Hello Grace Church team,",
    "unverified name must not be greeted by name or title",
  );
  assert.equal(
    safeGreeting({ contactName: "Dana Whitfield", companyName: "Grace Church", role: "Pastor", verified: true }),
    "Hi Pastor Dana,",
  );
  assert.equal(safeGreeting({ contactName: null, role: "Pastor", verified: false }), "Hello team,");
  assert.equal(
    resolveAppropriateGreeting({
      contactName: null,
      verified: false,
      business: "Grace Church",
      email: "pastor@gracechurch.example",
    }),
    "Hello Grace Church team,",
  );
});

test("greeting: deterministic repair rewrites role greetings, keeps team greetings", () => {
  const church = "Fairview Presbyterian Church";
  for (const greeting of ["Hi Church Office,", "Hi Senior Pastor,", "Hi Pastor,"]) {
    const repaired = normalizeEmailGreeting(
      `${greeting}\n\nBody copy here.`,
      null,
      "Senior Pastor",
      false,
      church,
    );
    assert.match(repaired, /^Hello Fairview Presbyterian Church team,/, greeting);
  }
  const team = "Hello Fairview Presbyterian Church team,\n\nBody copy here.";
  assert.equal(normalizeEmailGreeting(team, null, "Senior Pastor", false, church), team);
  assert.equal(
    evaluateGreetingName({ greetingName: "Fairview Presbyterian Church team", companyName: church }).ok,
    true,
  );
  const verified = normalizeEmailGreeting(
    "Hi Pastor Dana,\n\nBody copy here.",
    "Dana Whitfield",
    "Pastor",
    true,
    church,
  );
  assert.match(verified, /^Hi Pastor Dana,/);
});

test("spam-blocked failures classify distinctly and are suppressed from retry", () => {
  for (const raw of [
    "550 5.7.1 Message blocked due to spam content",
    "SMTP; 550 Message rejected by spam filter",
    "550-5.7.26 DMARC policy failure",
    "Message blocked: sender reputation too low",
  ]) {
    const diag = classifySendFailure(raw, { email: "office@example.com" });
    assert.equal(diag.failureCategory, "spam_blocked", raw);
    assert.equal(diag.cantBeFixed, true, raw);
    assert.match(diag.recommendedAction, /SPF, DKIM and DMARC/);
    assert.match(diag.recommendedAction, /Do not retry/);
  }
  // A genuine address bounce is still invalid_email, not spam.
  assert.equal(
    classifySendFailure("550 5.1.1 User unknown", { email: "gone@example.com" }).failureCategory,
    "invalid_email",
  );
  const message = {
    status: "failed",
    error: null,
    last_send_error: "550 5.7.1 blocked as spam",
    gatekeeper_report: null,
    to_email: "office@example.com",
  } as Parameters<typeof isFailureUnfixable>[0];
  assert.equal(isFailureUnfixable(message), true);
  // Legacy rows stored as invalid_email self-heal to spam_blocked on read.
  const legacy = {
    ...message,
    gatekeeper_report: {
      failureCategory: "invalid_email",
      failureReason: "Incorrect or undeliverable email address",
      recommendedAction: "Find a valid email and resend.",
    },
  } as unknown as Parameters<typeof readFailureDiagnosisFromMessage>[0];
  assert.equal(readFailureDiagnosisFromMessage(legacy).failureCategory, "spam_blocked");
});
