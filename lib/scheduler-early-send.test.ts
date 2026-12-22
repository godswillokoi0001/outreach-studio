import assert from "node:assert/strict";
import test from "node:test";

import {
  isScheduledDue,
  planEmailSchedule,
  planRepackSlots,
} from "./scheduler-plan";
import {
  claimDueFollowUps,
  processDueFollowUps,
  processDueInitialEmails,
  repackScheduledMessagesForOwner,
  unparkBlockedAuth,
} from "./scheduler-server";
import { DEFAULT_SETTINGS } from "./types";

/**
 * Regression suite for the Dec 22 2026 early-send incident: 22 emails
 * promised for Tue 15:00 Lagos (09:00 recipient time) were sent
 * 04:38-05:04 Lagos after "Tighten schedule" re-anchored the queue at
 * now + 1 minute. No path may move or send an email before its stored
 * `scheduled_for` prime-window instant.
 */

// Tue 2026-12-22 15:00 Africa/Lagos == 14:00Z == 09:00 America/New_York.
const PRIME_START_Z = "2026-12-22T14:00:00.000Z";
// Tue 2026-12-22 04:37 Africa/Lagos == 03:37Z, when tightening ran.
const TIGHTEN_AT = new Date("2026-12-22T03:37:00.000Z");

test("repack plan never moves the Dec 22 queue earlier than 15:00 Lagos", () => {
  const rows = Array.from({ length: 22 }, (_, i) => ({
    id: `m${i}`,
    scheduledFor: new Date(Date.parse(PRIME_START_Z) + i * 60_000).toISOString(),
  }));
  const plan = planRepackSlots(rows);
  assert.equal(plan.length, 22);
  for (const [i, entry] of plan.entries()) {
    assert.equal(entry.changed, false, `row ${i} must not move`);
    assert.equal(entry.scheduledFor, rows[i].scheduledFor);
    assert.ok(Date.parse(entry.scheduledFor) >= Date.parse(PRIME_START_Z));
  }
});

test("repack only pushes same-minute collisions later, keeps overdue due", () => {
  const plan = planRepackSlots([
    { id: "a", scheduledFor: "2026-12-22T14:00:00.000Z" },
    { id: "b", scheduledFor: "2026-12-22T14:00:00.000Z" },
    { id: "c", scheduledFor: "2026-12-22T14:00:30.000Z" },
    { id: "d", scheduledFor: "2026-12-22T15:30:00.000Z" },
    { id: "bad", scheduledFor: null },
    { id: "bad2", scheduledFor: "not-a-date" },
  ]);
  assert.deepEqual(
    plan.map((e) => [e.id, e.scheduledFor, e.changed]),
    [
      ["a", "2026-12-22T14:00:00.000Z", false],
      ["b", "2026-12-22T14:01:00.000Z", true],
      ["c", "2026-12-22T14:02:00.000Z", true],
      ["d", "2026-12-22T15:30:00.000Z", false],
    ],
  );

  const overdue = planRepackSlots([
    { id: "x", scheduledFor: "2026-12-22T01:00:00.000Z" },
    { id: "y", scheduledFor: "2026-12-22T01:05:00.000Z" },
  ]);
  assert.ok(overdue.every((e) => !e.changed), "overdue rows stay due, never delayed to now+1");
});

test("isScheduledDue is exact at the boundary and fail-closed", () => {
  const nowMs = Date.parse(PRIME_START_Z);
  assert.equal(isScheduledDue(PRIME_START_Z, nowMs), true);
  assert.equal(isScheduledDue(PRIME_START_Z, nowMs - 1), false);
  assert.equal(isScheduledDue(null, nowMs), false);
  assert.equal(isScheduledDue(undefined, nowMs), false);
  assert.equal(isScheduledDue("garbage", nowMs), false);
});

test("planner queues a New York church for Tue 09:00 recipient time, not before", () => {
  // Mon 2026-12-21 20:00Z == 15:00 New York (Monday is outside the
  // Tue-Thu church prime window).
  const plan = planEmailSchedule({
    candidates: [
      {
        id: "msg-ny",
        lead: {
          location: "New York, NY",
          industry: "church",
          business: "Grace Church",
          email: "hello@grace.example",
        },
        campaign: null,
      },
    ],
    now: new Date("2026-12-21T20:00:00.000Z"),
    capacity: { usedToday: 0, dailyCap: 25 },
  });
  assert.equal(plan.entries[0]?.scheduledFor, PRIME_START_Z);
  assert.equal(plan.entries[0]?.timeZone, "America/New_York");
  assert.equal(plan.entries[0]?.localLabel, "Tue 9:00 AM");
});

function repackMockClient(rows: Record<string, unknown>[], updates: Map<string, string>) {
  return {
    from: () => ({
      select: () => {
        const chain = {
          eq: () => chain,
          is: () => chain,
          order: () => chain,
          limit: async () => ({ data: rows, error: null }),
        };
        return chain;
      },
      update: (patch: { scheduled_for?: string }) => {
        let targetId = "";
        const chain = {
          eq: (col: string, val: string) => {
            if (col === "id") targetId = val;
            return chain;
          },
          is: async () => {
            if (patch.scheduled_for && targetId) updates.set(targetId, patch.scheduled_for);
            return { error: null };
          },
        };
        return chain;
      },
    }),
  };
}

test("repack server call at 04:37 Lagos leaves the 15:00 queue untouched", async () => {
  const rows = Array.from({ length: 22 }, (_, i) => ({
    id: `m${i}`,
    kind: "initial",
    step: 1,
    status: "scheduled",
    gmail_id: null,
    scheduled_for: new Date(Date.parse(PRIME_START_Z) + i * 60_000).toISOString(),
    sent_at: null,
  }));
  const updates = new Map<string, string>();
  const res = await repackScheduledMessagesForOwner({
    ownerId: "owner1",
    now: TIGHTEN_AT,
    clientOverride: repackMockClient(rows, updates),
  });
  assert.equal(res.repacked, 0);
  assert.equal(updates.size, 0, "no row may be rewritten to 04:38 Lagos");
  assert.equal(res.firstSendAt, PRIME_START_Z);
  assert.equal(res.lastSendAt, "2026-12-22T14:21:00.000Z");
});

test("unparkBlockedAuth preserves the promised instant", async () => {
  const patches: Record<string, unknown>[] = [];
  const client = {
    from: () => ({
      update: (patch: Record<string, unknown>) => {
        patches.push(patch);
        const chain = {
          eq: () => chain,
          lt: () => chain,
          not: () => chain,
          is: () => chain,
          select: async () => ({ data: [{ id: "m1" }], error: null }),
        };
        return chain;
      },
    }),
  };
  const count = await unparkBlockedAuth("messages", TIGHTEN_AT, client);
  assert.equal(count, 2);
  assert.equal("scheduled_for" in patches[0], false, "stored prime-window instant is kept");
  assert.equal(patches[1].scheduled_for, TIGHTEN_AT.toISOString(), "only null instants are filled");
});

test("follow-up claim restores not-yet-due RPC rows instead of returning them", async () => {
  const restored: string[][] = [];
  const client = {
    rpc: async () => ({
      data: [
        { id: "fu-due", owner_id: "o1", lead_id: "l1", status: "sending", scheduled_for: "2026-12-22T03:00:00.000Z" },
        { id: "fu-early", owner_id: "o1", lead_id: "l2", status: "sending", scheduled_for: PRIME_START_Z },
      ],
      error: null,
    }),
    from: () => ({
      update: () => {
        const chain = {
          eq: () => chain,
          in: async (_col: string, ids: string[]) => {
            restored.push(ids);
            return { data: [], error: null };
          },
        };
        return chain;
      },
    }),
  };
  const claimed = await claimDueFollowUps("o1", 5, TIGHTEN_AT, client);
  assert.deepEqual(claimed.map((r) => r.id), ["fu-due"]);
  assert.deepEqual(restored, [["fu-early"]]);
});

function genericUpdateClient() {
  return {
    from: () => ({
      update: () => {
        const chain = {
          eq: () => chain,
          lt: () => chain,
          not: () => chain,
          is: () => chain,
          in: () => chain,
          select: async () => ({ data: [{ id: "x" }], error: null }),
        };
        return chain;
      },
    }),
  };
}

test("initial lane refuses to send a claimed row before its instant", async () => {
  let sent = false;
  const summary = await processDueInitialEmails({
    now: TIGHTEN_AT,
    ownerId: "owner1",
    deps: {
      hasDue: async () => true,
      releaseLocks: async () => 0,
      dueOwners: async () => ["owner1"],
      loadContext: async () => ({
        ownerId: "owner1",
        settings: { ...DEFAULT_SETTINGS },
        leads: [],
        campaigns: [],
        messages: [],
        suppressions: new Set(),
        replies: [],
        sentToday: 0,
      }) as never,
      claimMessages: async () =>
        [
          {
            id: "m-early",
            lead_id: "l1",
            kind: "initial",
            step: 1,
            status: "sending",
            scheduled_for: PRIME_START_Z,
          },
        ] as never,
      clientOverride: genericUpdateClient(),
      sendGmail: async () => {
        sent = true;
        return { sent: true, retryable: false };
      },
    },
  });
  assert.equal(sent, false);
  assert.equal(summary.sent, 0);
  assert.equal(summary.skipped, 1);
});

test("follow-up lane refuses to send a claimed row before its instant", async () => {
  let sent = false;
  const summary = await processDueFollowUps({
    now: TIGHTEN_AT,
    ownerId: "owner1",
    deps: {
      hasDue: async () => true,
      releaseLocks: async () => 0,
      dueOwners: async () => ["owner1"],
      loadContext: async () => ({
        ownerId: "owner1",
        settings: { ...DEFAULT_SETTINGS },
        autoFollowUpSettings: { autoFollowUpEnabled: true, maxFollowUps: 5, cadenceDays: [1, 3, 5] },
        leads: [],
        campaigns: [],
        messages: [],
        suppressions: new Set(),
        replies: [],
        sentToday: 0,
      }) as never,
      claimFollowUps: async () =>
        [
          {
            id: "fu-early",
            lead_id: "l1",
            followup_step: 1,
            status: "sending",
            scheduled_for: PRIME_START_Z,
            gmail_id: null,
          },
        ] as never,
      loadToken: async () => "tok",
      sendFollowUp: async () => {
        sent = true;
        return { sent: true, retryable: false };
      },
      clientOverride: genericUpdateClient(),
    },
  });
  assert.equal(sent, false);
  assert.equal(summary.sent, 0);
  assert.equal(summary.skipped, 1);
});

test("unknown-timezone follow-up snaps to standard prime, never 4 AM", async () => {
  const { snapFollowupToPrimeWindow, nextStandardPrimeMs } = await import("./scheduler-plan");
  // Initial sent early Tue 04:38 Lagos (03:38Z); +1d due Wed 03:38Z.
  const snap = snapFollowupToPrimeWindow({
    lead: null,
    earliestDueMs: Date.parse("2026-12-23T03:38:00.000Z"),
    now: new Date("2026-12-22T08:00:00.000Z"),
  });
  assert.equal(snap.scheduledFor, "2026-12-23T14:00:00.000Z");
  // Weekend due rolls to Monday prime.
  assert.equal(
    new Date(nextStandardPrimeMs(Date.parse("2026-12-26T03:00:00.000Z"))).toISOString(),
    "2026-12-28T14:00:00.000Z",
  );
  // Fallback timezone from the initial email is honoured.
  const ny = snapFollowupToPrimeWindow({
    lead: null,
    earliestDueMs: Date.parse("2026-12-23T03:38:00.000Z"),
    now: new Date("2026-12-22T08:00:00.000Z"),
    fallbackTimeZone: "America/New_York",
  });
  assert.equal(ny.timeZone, "America/New_York");
  assert.ok(Date.parse(ny.scheduledFor) >= Date.parse("2026-12-23T14:00:00.000Z"));
});

test("already-scheduled mail counts against the daily cap on its day", () => {
  const booked = Array.from({ length: 25 }, (_, i) =>
    new Date(Date.parse(PRIME_START_Z) + i * 60_000).toISOString(),
  );
  const plan = planEmailSchedule({
    candidates: [{ id: "extra", lead: { location: "New York, NY" } as never }],
    now: TIGHTEN_AT,
    capacity: { usedToday: 0, dailyCap: 25 },
    bookedSlots: booked,
  });
  // 25 already promised Tue -> the 26th rolls to Wed prime, not Tue.
  assert.ok(plan.entries[0].scheduledFor.startsWith("2026-12-23"), plan.entries[0].scheduledFor);
});

test("AI outcome EWMA sinks repeated failure below proven success", async () => {
  const { recordCandidateOutcome, getCandidateOutcome, clearRouterStateForTests } =
    await import("./llm/router");
  clearRouterStateForTests();
  for (let i = 0; i < 6; i += 1) recordCandidateOutcome("google-key", "gemma", i === 0);
  for (let i = 0; i < 6; i += 1) recordCandidateOutcome("cerebras-key", "gpt-oss-120b", true);
  const google = getCandidateOutcome("google-key", "gemma");
  const cerebras = getCandidateOutcome("cerebras-key", "gpt-oss-120b");
  assert.ok(google && cerebras);
  assert.ok(cerebras.ewma > 0.9);
  assert.ok(google.ewma < 0.35);
  clearRouterStateForTests();
});
