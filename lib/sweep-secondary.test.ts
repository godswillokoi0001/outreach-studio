import assert from "node:assert/strict";
import test from "node:test";
import { countFinishedFollowUps, validateCadenceDays } from "./followups/cadence";
import { computeAnalyticsMetrics, computeDashboardStats } from "./outreach-utils";
import type { Campaign, Lead, Message, Reply } from "./types";

function lead(id: string, patch: Partial<Lead> = {}): Lead {
  return {
    id,
    campaign_id: "c1",
    business: `Business ${id}`,
    email: `${id}@example.com`,
    email_norm: `${id}@example.com`,
    email_verified: true,
    industry: "Clinics",
    status: "sent",
    score_reason: null,
    research_at: "2026-12-01T00:00:00.000Z",
    do_not_contact: false,
    last_contacted_at: "2026-12-10T00:00:00.000Z",
    ...patch,
  } as Lead;
}

function message(id: string, patch: Partial<Message> = {}): Message {
  return {
    id,
    lead_id: "l1",
    campaign_id: "c1",
    kind: "initial",
    step: 1,
    parent_message_id: null,
    status: "sent",
    gmail_id: `gmail-${id}`,
    sent_at: "2026-12-10T10:00:00.000Z",
    angle: "website",
    ...patch,
  } as Message;
}

function reply(id: string, leadId: string): Reply {
  return {
    id,
    lead_id: leadId,
    classification: "interested",
    from_email: `${leadId}@example.com`,
    subject: "Re: hello",
    snippet: "Interested",
    body: "Interested",
  } as Reply;
}

test("dashboard funnel counts only initial outreach, and campaign totals cover the capped list", () => {
  const campaigns = Array.from({ length: 15 }, (_, i) => ({
    id: `c${i + 1}`,
    name: `Campaign ${i + 1}`,
    status: i < 3 ? "running" : "draft",
    config: { followup_days: [4, 9] },
  })) as Campaign[];
  const stats = computeDashboardStats({
    leads: [lead("l1")],
    campaigns,
    messages: [
      message("m1"),
      message("m2", { kind: "followup", step: 2 }),
      message("m3", { kind: "reply", step: 1 }),
      message("m4", { status: "pending_approval", gmail_id: null, sent_at: null }),
      message("m5", { kind: "followup", step: 2, status: "pending_approval", gmail_id: null, sent_at: null }),
    ],
    replies: [],
    sendLogs: [],
    auditLogs: [],
    opens: [],
  });
  assert.equal(stats.emails.generated, 2, "drafted = initial rows only");
  assert.equal(stats.emails.sentInitial, 1, "reply sends are not initial sends");
  assert.equal(stats.emails.sentFollowups, 1);
  assert.equal(stats.emails.sentReplies, 1);
  assert.equal(stats.campaigns.length, 12, "display list stays capped");
  assert.deepEqual(stats.campaignTotals, { total: 15, active: 3 });
});

test("analytics funnel and reply rate count distinct leads, not messages", () => {
  const metrics = computeAnalyticsMetrics({
    leads: [lead("l1"), lead("l2", { status: "qualified" })],
    campaigns: [{ id: "c1", name: "Campaign", status: "running", config: { followup_days: [4, 9] } }] as unknown as Campaign[],
    messages: [
      message("m1", { lead_id: "l1" }),
      message("m2", { lead_id: "l1" }),
      message("m3", { lead_id: "l1", kind: "followup", step: 2 }),
      message("m4", { lead_id: "l1", kind: "reply" }),
    ],
    replies: [reply("r1", "l1"), reply("r2", "l1")],
  });
  assert.equal(metrics.funnel.contacted, 1);
  assert.equal(metrics.funnel.replied, 1);
  assert.equal(metrics.totals.replies, 2, "reply total still counts replies");
  assert.equal(metrics.totals.replyRate, 100, "1 of 1 contacted leads replied");
  assert.equal(metrics.delivery.sentInitial, 2);
  assert.equal(metrics.delivery.sentReplies, 1);
  assert.equal(metrics.campaigns[0].sent, 2, "campaign sent excludes follow-ups and replies");
});

test("cadence must be whole, in range, and strictly increasing", () => {
  assert.equal(validateCadenceDays([1, 3, 5, 7, 14], 5), null);
  assert.match(validateCadenceDays([3, 3], 2) ?? "", /later than step 1/);
  assert.match(validateCadenceDays([5, 2], 2) ?? "", /later than step 1/);
  assert.match(validateCadenceDays([0], 1) ?? "", /between 1 and 30/);
  assert.match(validateCadenceDays([31], 1) ?? "", /between 1 and 30/);
  assert.match(validateCadenceDays([Number.NaN], 1) ?? "", /whole number/);
  assert.match(validateCadenceDays([1.5], 1) ?? "", /whole number/);
  // Steps beyond maxFollowUps are inactive and do not block saving.
  assert.equal(validateCadenceDays([1, 3, 1], 2), null);
});

test("finished follow-ups count only sequences that sent every step", () => {
  assert.equal(
    countFinishedFollowUps([
      { completedAll: true },
      { completedAll: false },
      { completedAll: true },
    ]),
    2,
  );
  assert.equal(countFinishedFollowUps([]), 0);
});
