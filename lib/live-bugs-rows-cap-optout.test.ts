import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { campaignDailyCap, DEFAULT_CAMPAIGN_DAILY_CAP } from "./campaign-cap";
import { rowsFromDataResponse } from "./db-client";
import { followUpGapDays, normalizeAutoFollowUpSettings } from "./followups/auto-sequence";
import { applyChristmasFollowUpHoldMs, planEmailSchedule, snapFollowupToPrimeWindow } from "./scheduler-plan";
import { toSettings } from "./store";
import { DEFAULT_SETTINGS } from "./types";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("rows error: null/empty data response never crashes list screens", () => {
  assert.deepEqual(rowsFromDataResponse(null), []);
  assert.deepEqual(rowsFromDataResponse(undefined), []);
  assert.deepEqual(rowsFromDataResponse({}), []);
  assert.deepEqual(rowsFromDataResponse({ rows: [{ id: "1" }] }), [{ id: "1" }]);
  const client = read("./db-client.ts");
  assert.match(client, /retriedUnconditional/);
  assert.match(client, /empty response/);
  assert.doesNotMatch(client, /const rows = data\.rows/);
});

test("per-campaign cap defaults to 200, opt-out footer defaults ON", () => {
  assert.equal(DEFAULT_SETTINGS.campaign_limit, 200);
  assert.equal(DEFAULT_SETTINGS.daily_limit, 200);
  assert.equal(DEFAULT_SETTINGS.include_opt_out_footer, true);
  assert.equal(DEFAULT_CAMPAIGN_DAILY_CAP, 200);
  assert.equal(campaignDailyCap({}), 200);
  assert.equal(toSettings({}).include_opt_out_footer, true);
  assert.equal(toSettings({ include_opt_out_footer: false }).include_opt_out_footer, false);
});

test("follow-up sequence is 5 steps at 1,3,5,7,14 days after first email", () => {
  const settings = normalizeAutoFollowUpSettings({ maxFollowUps: 11, cadenceDays: [1, 3, 5, 7, 14, 21, 32] });
  assert.equal(settings.maxFollowUps, 5);
  assert.deepEqual(settings.cadenceDays, [1, 3, 5, 7, 14]);
  const gaps = [1, 2, 3, 4, 5].map((step) => followUpGapDays(settings.cadenceDays, step));
  assert.deepEqual(gaps, [1, 2, 2, 2, 7]);
  assert.equal(gaps.reduce((a, b) => a + b, 0), 14, "sequence ends day 14, not ~32");
});

test("Christmas hold: 24-26 Dec 2026 follow-ups move to Mon 28 Dec", () => {
  for (const day of [24, 25, 26]) {
    const due = Date.UTC(2026, 11, day, 14, 0); // 15:00 Lagos / 09:00 ET
    const held = new Date(applyChristmasFollowUpHoldMs(due, "Africa/Lagos"));
    assert.equal(held.getUTCDate(), 28);
    assert.equal(held.getUTCHours(), 14);
  }
  const dec23 = Date.UTC(2026, 11, 23, 14, 0);
  assert.equal(applyChristmasFollowUpHoldMs(dec23, "Africa/Lagos"), dec23);
  const snap = snapFollowupToPrimeWindow({
    lead: null,
    earliestDueMs: Date.UTC(2026, 11, 24, 14, 0),
    now: new Date(Date.UTC(2026, 11, 23, 12, 0)),
  });
  assert.equal(new Date(snap.scheduledFor).getUTCDate(), 28);
});

test("mission deterministic greeting sweep runs before cooldown return", () => {
  const worker = read("./autopilot/worker.ts");
  const sweepAt = worker.indexOf("deterministicGreetingSweep(mission)");
  const coolingAt = worker.indexOf('mission.status === "cooling_down"');
  assert.ok(sweepAt > -1 && coolingAt > -1 && sweepAt < coolingAt);
  assert.match(worker, /repairGreetingBlockersBeforeApproval\(\{\s*ownerId: mission\.owner_id/);
});

test("not-interested/opt-out replies suppress permanently on final classification", () => {
  const sync = read("./gmail-reply-sync.ts");
  assert.match(sync, /stopPermanently/);
  assert.match(sync, /upsertSuppression/);
  assert.match(sync, /not interested — do not contact again/i);
  const migration = read("../supabase/migrations/20270215000000_cap_optout_christmas_followups.sql");
  assert.match(migration, /campaign_limit = 200/);
  assert.match(migration, /include_opt_out_footer = true/);
  assert.match(migration, /cadenceDays.*\[1,3,5,7,14\]/);
  assert.match(migration, /between 24 and 26/);
  assert.match(migration, /not_interested/);
  assert.match(migration, /update public\.scheduled_followups/);
});

test("Christmas hold: initial scheduling due 24-26 Dec moves to Mon 28 Dec prime", () => {
  const plan = planEmailSchedule({
    candidates: [{ id: "initial-1", lead: null, kind: "initial" }],
    now: new Date(Date.UTC(2026, 11, 23, 18, 0)), // after Dec 23 standard prime
    capacity: { usedToday: 0, dailyCap: 200 },
  });
  assert.equal(plan.entries[0].scheduledFor, "2026-12-28T14:00:00.000Z");
});

test("suppressions migration uses bare ON CONFLICT DO NOTHING", () => {
  for (const name of [
    "20270215000000_cap_optout_christmas_followups.sql",
    "20270216000000_suppressions_conflict_christmas_initial.sql",
  ]) {
    const migration = read(`../supabase/migrations/${name}`);
    assert.match(migration, /on conflict do nothing;/);
    assert.doesNotMatch(migration, /on conflict \(id\) do nothing;/);
    assert.match(migration, /kind = 'initial'|kind in \('initial', 'followup'\)/);
  }
});
