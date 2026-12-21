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
    skipped_items: 0,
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

import {
  collapseMissionFeed,
  deriveMissionCounters,
  describeMissionFinish,
  describeMissionProgress,
  missionProgressPercent,
} from "./autopilot/plan";

type SimItem = { status: string; repair_attempts: number; current_step?: string | null };
const sim = (status: string, repair = 0, step: string | null = null): SimItem => ({
  status,
  repair_attempts: repair,
  current_step: step,
});

test("counters derive from item statuses and sum to the total (live 19-email mission)", () => {
  // Stored counters said 3 finished + 3 held + 5 set aside = 11 of 19 at
  // 58% "All done". Item rows are the truth: every item is terminal.
  const items: SimItem[] = [
    ...Array.from({ length: 3 }, () => sim("completed", 1)),
    ...Array.from({ length: 4 }, () => sim("completed")),
    ...Array.from({ length: 3 }, () => sim("held", 2)),
    ...Array.from({ length: 9 }, () => sim("failed")),
  ];
  const counters = deriveMissionCounters(items);
  assert.equal(counters.total, 19);
  assert.equal(counters.completed, 7);
  assert.equal(counters.autoRepaired, 3); // held items' repair attempts do not count
  assert.equal(counters.held, 3);
  assert.equal(counters.failed, 9);
  assert.equal(counters.terminal, 19);
  assert.equal(counters.remaining, 0);
  assert.equal(counters.allTerminal, true);
  assert.equal(
    counters.completed + counters.held + counters.failed + counters.skipped,
    counters.total,
  );
  assert.equal(describeMissionFinish(counters), "All done — 7 finished, 3 held, 9 set aside.");
  assert.equal(
    missionProgressPercent({
      completed_items: counters.completed,
      held_items: counters.held,
      failed_items: counters.failed,
      skipped_items: counters.skipped,
      total_items: counters.total,
    }),
    100,
  );
});

test("research_done, cooling retries and unknown states block finishing", () => {
  const stages: SimItem[][] = [
    [sim("completed"), sim("queued", 0, "research_done")],
    [sim("completed"), sim("queued")], // waiting out a retry/cooling window
    [sim("completed"), sim("processing", 0, "gatekeeper")],
    [sim("completed"), sim("some_future_state")],
    [],
  ];
  for (const items of stages) {
    const counters = deriveMissionCounters(items);
    assert.equal(counters.allTerminal, false, JSON.stringify(items));
    assert.ok(counters.remaining > 0 || counters.total === 0);
  }
  // research_done -> rewrite -> completed flips remaining to terminal.
  const item = sim("queued", 0, "research_done");
  assert.equal(deriveMissionCounters([item]).remaining, 1);
  item.status = "processing";
  item.current_step = "rewrite";
  assert.equal(deriveMissionCounters([item]).allTerminal, false);
  item.status = "completed";
  item.repair_attempts = 1;
  const done = deriveMissionCounters([item]);
  assert.equal(done.allTerminal, true);
  assert.equal(done.autoRepaired, 1);
});

test("held -> set aside reclassification keeps terminal count and total reconciled", () => {
  const items = [sim("held", 2), sim("completed"), sim("queued")];
  let counters = deriveMissionCounters(items);
  assert.equal(counters.held, 1);
  assert.equal(counters.terminal, 2);
  // Stale-lock recovery / cap reclassifies the held item as failed.
  items[0].status = "failed";
  counters = deriveMissionCounters(items);
  assert.equal(counters.held, 0);
  assert.equal(counters.failed, 1);
  assert.equal(counters.terminal, 2); // no double count, no loss
  assert.equal(counters.allTerminal, false); // one still queued
  items[2].status = "skipped";
  counters = deriveMissionCounters(items);
  assert.equal(counters.allTerminal, true);
  assert.equal(counters.terminal, counters.total);
  assert.equal(describeMissionFinish(counters), "All done — 1 finished, 0 held, 1 set aside, 1 skipped.");
});

test("terminal count is monotonic across stage transitions (no 4 -> 3 regression)", () => {
  const items = Array.from({ length: 5 }, () => sim("queued"));
  const transitions: [number, string][] = [
    [0, "processing"],
    [0, "completed"],
    [1, "processing"],
    [1, "held"],
    [2, "failed"], // stale recovery at cap
    [3, "completed"],
    [4, "skipped"],
  ];
  let previousTerminal = 0;
  let previousCompleted = 0;
  for (const [index, status] of transitions) {
    items[index].status = status;
    const counters = deriveMissionCounters(items);
    assert.ok(counters.terminal >= previousTerminal, `${status} regressed terminal`);
    assert.ok(counters.completed >= previousCompleted, `${status} regressed completed`);
    previousTerminal = counters.terminal;
    previousCompleted = counters.completed;
  }
  assert.equal(previousTerminal, 5);
});

test("progress wording parts sum to processed; finished feed never says retrying", () => {
  const line = describeMissionProgress({
    total_items: 19,
    completed_items: 3,
    auto_repaired_items: 1,
    held_items: 3,
    failed_items: 5,
    skipped_items: 8,
  });
  assert.equal(line, "19 of 19 processed · 3 finished · 1 auto-repaired · 3 held · 5 set aside · 8 skipped");

  const feed = [
    { at: "2026-12-21T10:00:00Z", text: "Hiccup on Grace Presbyterian — retrying shortly.", tone: "warn" as const },
    { at: "2026-12-21T10:01:00Z", text: "Hiccup on Westview Baptist — retrying shortly.", tone: "warn" as const },
    { at: "2026-12-21T10:02:00Z", text: "All done — 3 finished, 3 held, 5 set aside.", tone: "ok" as const },
  ];
  const running = collapseMissionFeed(feed, "Working", false);
  assert.match(running[0].text, /2 prospects hit a hiccup — retrying automatically\./);
  // Without derived counters the stale "All done" bullet is dropped — the
  // status line already carries the finish summary.
  const finished = collapseMissionFeed(feed, "Finished — 19 of 19 processed", true);
  assert.equal(finished.length, 0);
  assert.doesNotMatch(finished.map((e) => e.text).join(" "), /retrying|all done/i);
});

test("finished feed regenerates a stale All-done bullet from derived counters", () => {
  // Live: header reconciled to 6 finished / 4 held / 9 set aside while the
  // persisted bullet still said 3 / 3 / 5.
  const feed = [
    { at: "2026-12-21T10:02:00Z", text: "All done — 3 finished, 3 held, 5 set aside.", tone: "ok" as const },
    { at: "2026-12-21T10:03:00Z", text: "All done — 3 finished, 3 held, 5 set aside.", tone: "ok" as const },
    { at: "2026-12-21T10:04:00Z", text: "Hiccup on Grace Presbyterian — retrying shortly.", tone: "warn" as const },
  ];
  const finishLine = describeMissionFinish({
    total: 19,
    completed: 6,
    autoRepaired: 4,
    held: 4,
    failed: 9,
    skipped: 0,
    terminal: 19,
    remaining: 0,
    allTerminal: true,
  });
  const finished = collapseMissionFeed(
    feed,
    "Finished — 19 of 19 processed · 6 finished · 4 auto-repaired · 4 held · 9 set aside",
    true,
    finishLine,
  );
  assert.deepEqual(
    finished.map((e) => e.text),
    ["All done — 6 finished, 4 held, 9 set aside."],
  );
  // A running mission's feed is untouched by the finish-line logic.
  const running = collapseMissionFeed(feed, "Working", false, finishLine);
  assert.match(running.map((e) => e.text).join(" "), /3 finished, 3 held, 5 set aside/);
});
