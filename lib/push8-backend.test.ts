import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  campaignCapDecision,
  campaignDailyCap,
  sentTodayByCampaign,
} from "./campaign-cap";
import { aggregateCountKeys, buildOwnerAggregates } from "./owner-aggregates";
import { isProtectedClientCategory, isProtectedClientRecordId } from "./data-write";

const read = (path: string) => readFileSync(path, "utf8");

test("campaign cap is the lower of campaign send_limit and Settings ceiling", () => {
  assert.equal(campaignDailyCap({ campaignSendLimit: 100, settingsCampaignLimit: 50 }), 50);
  assert.equal(campaignDailyCap({ campaignSendLimit: 10, settingsCampaignLimit: 50 }), 10);
  assert.equal(campaignDailyCap({ campaignSendLimit: null, settingsCampaignLimit: 50 }), 50);
  assert.equal(campaignDailyCap({ campaignSendLimit: 25, settingsCampaignLimit: null }), 25);
  assert.equal(campaignDailyCap({}), 200);
  assert.equal(campaignDailyCap({ campaignSendLimit: 9999, settingsCampaignLimit: 9999 }), 500);
});

test("sentTodayByCampaign counts verified sends today only, both lanes", () => {
  const now = Date.parse("2026-12-22T15:00:00Z");
  const counts = sentTodayByCampaign(
    [
      { campaign_id: "c1", status: "sent", gmail_id: "g1", sent_at: "2026-12-22T09:00:00Z" },
      { campaign_id: "c1", status: "sent", gmail_id: "g2", sent_at: "2026-12-21T09:00:00Z" }, // yesterday
      { campaign_id: "c1", status: "sent", gmail_id: null, sent_at: "2026-12-22T09:00:00Z" }, // unverified
      { campaign_id: "c1", status: "bounced", gmail_id: "g3", sent_at: "2026-12-22T09:00:00Z" },
      { campaign_id: null, status: "sent", gmail_id: "g4", sent_at: "2026-12-22T09:00:00Z" },
    ],
    now,
    [{ campaign_id: "c1", status: "sent", gmail_id: "g5", sent_at: "2026-12-22T10:00:00Z" }],
  );
  assert.equal(counts.get("c1"), 2);
  assert.equal(counts.size, 1);
});

test("campaignCapDecision caps at the limit with an honest reason", () => {
  const map = new Map([["c1", 2]]);
  const capped = campaignCapDecision({
    campaignId: "c1",
    campaignName: "Churches",
    campaignSendLimit: 2,
    settingsCampaignLimit: 50,
    sentTodayByCampaign: map,
  });
  assert.equal(capped.capped, true);
  assert.match(capped.reason ?? "", /Campaign send cap reached — 2 of 2/);
  const open = campaignCapDecision({
    campaignId: "c2",
    campaignSendLimit: 2,
    settingsCampaignLimit: 50,
    sentTodayByCampaign: map,
  });
  assert.equal(open.capped, false);
  assert.equal(
    campaignCapDecision({ campaignId: null, sentTodayByCampaign: map }).capped,
    false,
  );
});

test("owner aggregates shape covers every screen's headline counts", () => {
  const keys = aggregateCountKeys();
  assert.ok(keys.includes("leads.status.needs_contact"));
  assert.ok(keys.includes("messages.gatekeeper.passed"));
  assert.ok(keys.includes("messages.verifiedSentToday"));
  const aggregates = buildOwnerAggregates({
    "leads.total": 517,
    "leads.status.new": 100,
    "messages.total": 200,
    "messages.status.pending_approval": 61,
    "messages.status.scheduled": 1,
    "messages.verifiedSent": 12,
    "replies.unhandled": 3,
  });
  assert.equal(aggregates.leads.total, 517);
  assert.equal(aggregates.messages.awaitingReview, 61);
  assert.equal(aggregates.messages.scheduled, 1);
  assert.equal(aggregates.messages.verifiedSent, 12);
  assert.equal(aggregates.replies.unhandled, 3);
  assert.equal(aggregates.campaigns.total, 0);
});

test("protected system records are off-limits to the browser, client docs exempt", () => {
  for (const id of [
    "system_user_password_owner1",
    "system_user_avatar_owner1",
    "system_user_byok_owner1",
    "system_llm_user_keys_owner1",
    "system_llm_admin_keys",
    "system_platform_policy",
    "system_admin_accounts",
    "system_job_123",
    "system_email_rewrites_owner1",
    "adm_log_1",
  ]) {
    assert.equal(isProtectedClientRecordId(id), true, id);
  }
  for (const id of ["system_onboarding_owner1", "system_kb_structured_owner1", "master_owner1", "lead_1", "growth_advisor_profile_owner1"]) {
    assert.equal(isProtectedClientRecordId(id), false, id);
  }
  assert.equal(isProtectedClientCategory("system_user_password"), true);
  assert.equal(isProtectedClientCategory("system_onboarding_state"), false);
  assert.equal(isProtectedClientCategory("master"), false);
  assert.equal(isProtectedClientCategory(null), false);
});

test("data route: aggregates, badges both lanes, protected guard, list total", () => {
  const route = read("app/api/data/route.ts");
  assert.match(route, /params\.get\("aggregates"\) === "1"/);
  assert.match(route, /buildOwnerAggregates\(counts\)/);
  assert.match(route, /head\("scheduled_followups"\)\.eq\("status", "scheduled"\)/);
  assert.match(route, /isProtectedClientRecordId\(String\(row\.id/);
  assert.match(route, /hasMore:/);
  // PATCH is guarded too (it previously had no protected-id check).
  const patch = route.slice(route.indexOf("export async function PATCH"));
  assert.match(patch, /assertSafeClientRecordId\(id\)/);
});

test("client loaders page past 1,000 rows instead of truncating counts", () => {
  const dbClient = read("lib/db-client.ts");
  assert.match(dbClient, /paginateAll/);
  assert.match(dbClient, /MAX_PAGINATED_ROWS/);
  assert.match(dbClient, /fetchOwnerAggregates/);
  const store = read("lib/store.ts");
  assert.ok((store.match(/paginateAll: true/g) ?? []).length >= 9);
});

test("server scheduler enforces per-campaign cap in both lanes + fix-and-rerun", () => {
  const scheduler = read("lib/scheduler-server.ts");
  assert.ok((scheduler.match(/campaignCapDecision\(/g) ?? []).length >= 2);
  assert.match(scheduler, /recordCampaignSend\(context, message\.campaign_id/);
  assert.match(scheduler, /recordCampaignSend\(context, followUp\.campaign_id/);
  assert.match(scheduler, /campaignCapReached/);
  const fix = read("lib/fix-and-rerun-server.ts");
  assert.match(fix, /campaignCapDecision\(/);
  const pipeline = read("lib/pipeline-client.ts");
  assert.match(pipeline, /sentTodayByCampaign\(messages, Date\.now\(\)\)/);
});

test("user-triggered scheduler runs are owner-scoped; cron sweeps all", () => {
  const scheduler = read("lib/scheduler-server.ts");
  assert.match(scheduler, /releaseStaleLocks\(d, options\.ownerId\)/);
  assert.match(scheduler, /releaseStaleFollowUpLocks\(d, client, options\.ownerId\)/);
  assert.match(scheduler, /unparkBlockedAuth\("messages", now, undefined, options\.ownerId\)/);
  assert.match(scheduler, /unparkBlockedAuth\("scheduled_followups", now, client, options\.ownerId\)/);
});

test("admin AI telemetry reads gateway execution logs, not only ai_usage", () => {
  const overview = read("app/api/admin/overview/route.ts");
  assert.match(overview, /countAiExecutionRequests/);
  assert.match(overview, /totalAiRequests = usageEvents\.length \+ executionCount/);
  const store = read("lib/platform/store-server.ts");
  assert.match(store, /listAiExecutionTelemetry/);
  assert.match(store, /from\("ai_execution_logs"\)/);
  // Directory sets are paged past 1,000 rows.
  assert.match(store, /label: "lead owners"/);
});

test("email recovery writes are owner-scoped", () => {
  const recovery = read("lib/email-verification/verifyAndRecover.ts");
  assert.match(recovery, /\.eq\("owner_id", ownerScope\)/);
  assert.match(recovery, /\.eq\("owner_id", persistOwnerScope\)/);
});

test("push8 migration exists and is additive", () => {
  const migration = read("supabase/migrations/20270212000000_push8_aggregates_and_caps.sql");
  assert.match(migration, /messages_owner_campaign_sent_idx/);
  assert.doesNotMatch(migration, /drop table|delete from|alter table .* drop/i);
});
