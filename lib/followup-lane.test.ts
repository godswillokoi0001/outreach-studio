import assert from "node:assert/strict";
import test from "node:test";
import { processScheduledBatch } from "./scheduler-server";

function laneSummary(claimed: number) {
  return {
    released: 0,
    claimed,
    sent: claimed,
    rescheduled: 0,
    cancelled: 0,
    failed: 0,
    skipped: 0,
    errors: [] as string[],
    blockedReason: null,
  };
}

test("follow-up lane keeps a reserved share when initials are also due", async () => {
  let initialLimit = 0;
  let followUpLimit = 0;
  const res = await processScheduledBatch({
    limit: 8,
    now: new Date("2026-12-28T14:01:00.000Z"),
    deps: {
      hasDueWork: async () => ({ initialDue: true, followupsDue: true, anyDue: true }),
      runInitialLane: async (opts: { limit: number }) => {
        initialLimit = opts.limit;
        return laneSummary(opts.limit);
      },
      runFollowUpLane: async (opts: { limit: number }) => {
        followUpLimit = opts.limit;
        return laneSummary(opts.limit);
      },
    } as never,
  });
  assert.equal(initialLimit, 4);
  assert.equal(followUpLimit, 4);
  assert.equal(res.followupsProcessed, 4);
});

test("follow-ups get the full limit when no initials are due", async () => {
  let followUpLimit = 0;
  await processScheduledBatch({
    limit: 8,
    now: new Date("2026-12-28T14:01:00.000Z"),
    deps: {
      hasDueWork: async () => ({ initialDue: false, followupsDue: true, anyDue: true }),
      runInitialLane: async () => laneSummary(0),
      runFollowUpLane: async (opts: { limit: number }) => {
        followUpLimit = opts.limit;
        return laneSummary(opts.limit);
      },
    } as never,
  });
  assert.equal(followUpLimit, 8);
});
