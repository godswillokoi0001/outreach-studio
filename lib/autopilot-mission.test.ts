import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  AUTOPILOT_MAX_ATTEMPTS,
  autopilotCooldownDecision,
  autopilotLeadLabel,
  autopilotRetryDecision,
  classifyAutopilotFailure,
  describeMissionStatus,
  describeMissionSupport,
  missionDriverIsStale,
} from "./autopilot/plan";
import type { AutopilotMission } from "./autopilot/types";

const NOW = Date.parse("2026-12-21T09:34:00.000Z");

function mission(patch: Partial<AutopilotMission> = {}): AutopilotMission {
  return {
    id: "mission-123",
    owner_id: "owner-1",
    title: "Research, Rewrite, Gatekeeper & Approve — 19 emails",
    goal: "full_to_approved",
    status: "running",
    config: {},
    total_items: 19,
    completed_items: 0,
    auto_repaired_items: 0,
    held_items: 1,
    failed_items: 0,
    paused_until: null,
    last_activity_log: "Hiccup — retrying shortly.",
    last_error: null,
    consecutive_failures: 0,
    activity_feed: [],
    started_at: new Date(NOW).toISOString(),
    finished_at: null,
    updated_at: new Date(NOW).toISOString(),
    ...patch,
  };
}

test("retry cap: transient failures terminate at the cap, never loop", () => {
  for (let attempts = 1; attempts < AUTOPILOT_MAX_ATTEMPTS; attempts += 1) {
    const decision = autopilotRetryDecision(attempts, "transient", NOW);
    assert.equal(decision.terminal, false, `attempt ${attempts} should retry`);
    assert.ok(decision.nextRetryAt && Date.parse(decision.nextRetryAt) > NOW);
  }
  const atCap = autopilotRetryDecision(AUTOPILOT_MAX_ATTEMPTS, "transient", NOW);
  assert.equal(atCap.terminal, true);
  assert.equal(atCap.nextRetryAt, null);
  const beyond = autopilotRetryDecision(AUTOPILOT_MAX_ATTEMPTS + 5, "transient", NOW);
  assert.equal(beyond.terminal, true);
});

test("isolation: human blockers and fatal errors are terminal for that item only", () => {
  assert.equal(autopilotRetryDecision(1, "human_blocker", NOW).terminal, true);
  assert.equal(autopilotRetryDecision(1, "fatal", NOW).terminal, true);
  // A different item with a fresh budget is unaffected by another's terminal state.
  assert.equal(autopilotRetryDecision(1, "transient", NOW).terminal, false);
});

test("billing/auth wins over rate-limit wording and pauses, not naps", () => {
  const billing = classifyAutopilotFailure(
    new Error("Insufficient credits: quota exhausted, top up billing to continue (429)"),
  );
  assert.equal(billing.kind, "billing_auth");
  const auth = classifyAutopilotFailure(new Error("Invalid API key for provider"));
  assert.equal(auth.kind, "billing_auth");
  const rate = classifyAutopilotFailure(new Error("429 too many requests, rate limit"));
  assert.equal(rate.kind, "rate_limited");
  const timeout = classifyAutopilotFailure(new Error("Research took longer than 48s."));
  assert.equal(timeout.kind, "transient");
  assert.match(timeout.reason, /Research took longer/);
});

test("provider cooldown naps are bounded", () => {
  assert.equal(autopilotCooldownDecision(1).pause, false);
  assert.equal(autopilotCooldownDecision(AUTOPILOT_MAX_ATTEMPTS - 1).pause, false);
  assert.equal(autopilotCooldownDecision(AUTOPILOT_MAX_ATTEMPTS).pause, true);
});

test("lead label never shows placeholders or raw ids", () => {
  assert.equal(
    autopilotLeadLabel({
      business: "Verified Google listing",
      email: "office@gracepres.net",
      website: "https://gracepres.net",
    }),
    "gracepres.net",
  );
  const rawId = autopilotLeadLabel(
    { business: "lead_021bcfd89835d13b25dd9591", email: null, website: null },
    "lead_021bcfd89835d13b25dd9591",
  );
  assert.doesNotMatch(rawId, /lead_021b/);
  assert.equal(autopilotLeadLabel(null, "lead_021bcfd89835d13b25dd9591"), "this email");
  assert.equal(
    autopilotLeadLabel({ business: "Grace Presbyterian Church", email: "office@gracepres.net" }),
    "Grace Presbyterian Church",
  );
});

test("stale driver is labelled waiting for the scheduler, fresh driver is not", () => {
  const stale = mission({ updated_at: new Date(NOW - 42 * 60_000).toISOString() });
  assert.equal(missionDriverIsStale(stale, NOW), true);
  assert.match(describeMissionStatus(stale, NOW), /Waiting for the scheduler/);
  assert.match(describeMissionStatus(stale, NOW), /42 min/);

  const fresh = mission({ updated_at: new Date(NOW - 30_000).toISOString() });
  assert.equal(missionDriverIsStale(fresh, NOW), false);

  // Cooling down inside its nap window is not stale; past it with no
  // heartbeat, it is.
  const napping = mission({
    status: "cooling_down",
    paused_until: new Date(NOW + 120_000).toISOString(),
    updated_at: new Date(NOW - 42 * 60_000).toISOString(),
  });
  assert.equal(missionDriverIsStale(napping, NOW), false);
  const napOverdue = mission({
    status: "cooling_down",
    paused_until: new Date(NOW - 60_000).toISOString(),
    updated_at: new Date(NOW - 42 * 60_000).toISOString(),
  });
  assert.equal(missionDriverIsStale(napOverdue, NOW), true);
});

test("support line surfaces mission id, start and last error", () => {
  const line = describeMissionSupport(
    mission({ last_error: "Research took longer than 48s." }),
  );
  assert.match(line, /Mission mission-123/);
  assert.match(line, /started/);
  assert.match(line, /last error: Research took longer than 48s\./);
});

test("claim migration counts stale attempts, terminates at cap, isolates retries", () => {
  const sql = readFileSync(
    new URL("../supabase/migrations/20270208000000_autopilot_stale_claim_attempts.sql", import.meta.url),
    "utf8",
  );
  assert.match(sql, /attempts = stale\.attempts \+ 1/);
  assert.match(sql, /stale\.attempts \+ 1 >= 8 then 'failed'/);
  assert.match(sql, /failed_items = failed_items \+ terminal_count/);
  assert.match(sql, /order by attempts asc,[\s\S]*research_done[\s\S]*updated_at asc/);
  assert.match(sql, /revoke all on function public\.claim_autopilot_items/);
});
