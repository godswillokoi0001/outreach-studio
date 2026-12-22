import test from "node:test";
import assert from "node:assert/strict";
import { capDeferralEarliestMs, dailyCapBlockedReason, dailyCapState, fixedDeferredSlot, settingsDailyCap } from "./daily-cap";
import { checkSendingTierDeliverability } from "./guardrails";

test("settings cap is the single source of truth", () => {
  assert.equal(settingsDailyCap(25), 25);
  assert.equal(settingsDailyCap(0), 200);
  assert.equal(settingsDailyCap(999), 500);
  assert.equal(checkSendingTierDeliverability({ tier: "authenticated_custom_domain", configuredDailyLimit: 25, sendsTodayCount: 25 }).effectiveDailyCap, 25);
  assert.equal(checkSendingTierDeliverability({ tier: "authenticated_custom_domain", configuredDailyLimit: 300, sendsTodayCount: 25 }).dailyCapExceeded, false);
});

test("cap reached banner names deferred count and next eligible fixed time", () => {
  const now = Date.parse("2026-12-22T15:17:00Z");
  const state = dailyCapState({
    sentToday: 25,
    dailyCap: 25,
    nowMs: now,
    scheduled: [
      { status: "scheduled", scheduled_for: "2026-12-22T15:00:00Z" },
      { status: "scheduled", scheduled_for: "2026-12-23T14:00:00Z", schedule_reason: "Daily send cap reached — deferred" },
    ],
  });
  assert.equal(state.reached, true);
  assert.equal(state.remainingToday, 0);
  assert.equal(state.deferredCount, 1);
  assert.equal(state.nextEligibleAt, "2026-12-23T14:00:00Z");
  assert.match(state.banner, /25 of 25 sent today \(Settings limit\)/);
  assert.match(state.banner, /Send due is disabled/);
});

test("cap deferral goes to next eligible day with unique fixed minutes", () => {
  const now = Date.parse("2026-12-22T15:17:00Z");
  assert.ok(capDeferralEarliestMs(now) >= Date.parse("2026-12-23T00:00:00Z"));
  const booked = new Set(["2026-12-23T14:00:00.000Z"]);
  assert.equal(fixedDeferredSlot("2026-12-23T14:00:00Z", booked), "2026-12-23T14:01:00.000Z");
  assert.equal(fixedDeferredSlot("2026-12-23T14:00:00Z", booked), "2026-12-23T14:02:00.000Z");
  assert.match(dailyCapBlockedReason({ sentToday: 25, dailyCap: 25, deferred: 3, nextEligibleAt: "2026-12-23T14:00:00Z" }), /3 due emails were deferred/);
});
