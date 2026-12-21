import { test } from "node:test";
import assert from "node:assert/strict";
import { cappedRate, engagementLabels, summarizeOpens } from "./dashboard-metrics";
import { bestSendTimeInsight } from "./send-timing";

test("open rate can never exceed 100%: unique opens intersect verified sends", () => {
  // Live bug: 14 unique opened message_ids over 12 verified sends = 116.7%.
  const sentIds = Array.from({ length: 12 }, (_, i) => `m${i}`);
  const opens = [
    ...sentIds.map((id, i) => ({ message_id: id, opened_at: `2026-12-2${i % 10}T10:00:00.000Z` })),
    // Opens of messages outside the verified-sent dataset (deleted/test).
    { message_id: "ghost-1", opened_at: "2026-12-21T10:00:00.000Z" },
    { message_id: "ghost-2", opened_at: "2026-12-21T11:00:00.000Z" },
    // Repeat opens of the same sends count toward total, not unique.
    ...Array.from({ length: 22 }, (_, i) => ({
      message_id: sentIds[i % 12],
      opened_at: "2026-12-21T12:00:00.000Z",
    })),
  ];
  const summary = summarizeOpens(sentIds, 12, opens);
  assert.equal(summary.uniqueOpened, 12);
  assert.equal(summary.totalOpens, 34);
  assert.equal(summary.openRate, 100);
  assert.equal(summary.firstOpens.length, 12);
  assert.equal(cappedRate(14, 12), 100);
  assert.equal(cappedRate(0, 0), 0);
  assert.equal(cappedRate(3, 12), 25);
});

test("first opens keep the earliest event per send, chronological", () => {
  const summary = summarizeOpens(["a", "b"], 2, [
    { message_id: "a", opened_at: "2026-12-21T15:00:00.000Z" },
    { message_id: "a", opened_at: "2026-12-21T09:00:00.000Z" },
    { message_id: "b", opened_at: "2026-12-20T09:00:00.000Z" },
  ]);
  assert.deepEqual(
    summary.firstOpens.map((o) => `${o.message_id}@${o.opened_at}`),
    ["b@2026-12-20T09:00:00.000Z", "a@2026-12-21T09:00:00.000Z"],
  );
});

test("engagement labels name their denominators", () => {
  assert.deepEqual(
    engagementLabels({ sent: 12, uniqueOpened: 12, totalOpens: 36, repliesTotal: 0, repliesPositive: 0 }),
    {
      openDetail: "12 of 12 sends opened · 36 total opens",
      replyDetail: "0 replies of 12 sends · 0 positive",
    },
  );
  assert.deepEqual(
    engagementLabels({ sent: 0, uniqueOpened: 0, totalOpens: 0, repliesTotal: 0, repliesPositive: 0 }),
    { openDetail: "No sends yet", replyDetail: "No sends yet" },
  );
  assert.equal(
    engagementLabels({ sent: 10, uniqueOpened: 4, totalOpens: 4, repliesTotal: 1, repliesPositive: 1 }).replyDetail,
    "1 reply of 10 sends · 1 positive",
  );
});

test("best time hides until enough deduped, in-dataset events exist", () => {
  // Live bug: "16 of 36 tracked" beside 12 sends / 0 replies — repeat and
  // orphan opens inflated the sample. 36 raw opens over 12 sends dedupe
  // to 12 first opens, below the 15-event floor, so it stays hidden.
  const sentIds = Array.from({ length: 12 }, (_, i) => `m${i}`);
  const opens = Array.from({ length: 36 }, (_, i) => ({
    message_id: sentIds[i % 12],
    opened_at: "2026-12-21T13:05:00.000Z", // Mon 1 PM UTC
  }));
  assert.equal(bestSendTimeInsight({ replies: [], opens, sentMessageIds: sentIds }, "UTC"), null);
  // Orphan opens (not in the sent dataset) never count either.
  const orphans = Array.from({ length: 20 }, (_, i) => ({
    message_id: `ghost-${i}`,
    opened_at: "2026-12-21T13:05:00.000Z",
  }));
  assert.equal(bestSendTimeInsight({ replies: [], opens: orphans, sentMessageIds: sentIds }, "UTC"), null);
  // Enough genuine first opens: sample is the deduped count.
  const manyIds = Array.from({ length: 16 }, (_, i) => `s${i}`);
  const insight = bestSendTimeInsight(
    {
      replies: [],
      opens: manyIds.map((id) => ({ message_id: id, opened_at: "2026-12-21T13:05:00.000Z" })),
      sentMessageIds: manyIds,
    },
    "UTC",
  );
  assert.ok(insight);
  assert.equal(insight?.sampleSize, 16);
  assert.match(insight?.sentence ?? "", /16 of 16 tracked replies and first opens/);
});
