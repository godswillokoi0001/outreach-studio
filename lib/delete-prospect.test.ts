import assert from "node:assert/strict";
import test from "node:test";
import { batchFailureError, planBatchCommits, type BatchOperation } from "./batch-plan";
import {
  DeleteLeadError,
  permanentlyDeleteLead,
  __configureDeleteLeadDepsForTests,
  type DeleteLeadDeps,
} from "./delete-lead-server";

function op(table: string, id: string, type: BatchOperation["type"] = "delete"): BatchOperation {
  return { type, table, id, values: {} };
}

test("batch planner commits mixed tables in queue order, children before parent", () => {
  // The exact shape that used to throw "A batch cannot mix tables.":
  // deleting a prospect queues messages, replies, lead events, then the lead.
  const commits = planBatchCommits([
    op("messages", "m1"),
    op("messages", "m2"),
    op("replies", "r1"),
    op("lead_events", "e1"),
    op("leads", "lead1"),
  ]);
  assert.deepEqual(
    commits.map((c) => [c.table, c.ops.map((o) => o.id)]),
    [
      ["messages", ["m1", "m2"]],
      ["replies", ["r1"]],
      ["lead_events", ["e1"]],
      ["leads", ["lead1"]],
    ],
  );
});

test("batch planner preserves interleaved order and chunks long runs", () => {
  const interleaved = planBatchCommits([op("a", "1"), op("b", "2"), op("a", "3")]);
  assert.deepEqual(
    interleaved.map((c) => c.table),
    ["a", "b", "a"],
  );

  const many = Array.from({ length: 250 }, (_, i) => op("messages", `m${i}`));
  const chunked = planBatchCommits(many);
  assert.deepEqual(
    chunked.map((c) => c.ops.length),
    [100, 100, 50],
  );
  assert.deepEqual(planBatchCommits([]), []);
});

test("batch failure is honest about partial application", () => {
  const cause = new Error("server said no");
  assert.equal(batchFailureError(0, 5, cause), cause);
  const partial = batchFailureError(3, 5, cause);
  assert.match(partial.message, /Partly applied: 3 of 5/);
  assert.match(partial.message, /server said no/);
  assert.match(partial.message, /retrying is safe/);
});

interface RecordedCall {
  table: string;
  column: string;
  ownerId: string;
  values: string[];
}

function fakeDeps(overrides: Partial<DeleteLeadDeps> = {}) {
  const calls: RecordedCall[] = [];
  const order: string[] = [];
  const deps: DeleteLeadDeps = {
    leadExists: async () => true,
    loadMessageIds: async () => ["m1", "m2"],
    deleteRowsWhere: async (table, column, ownerId, values) => {
      calls.push({ table, column, ownerId, values });
      order.push(table);
      return values.length;
    },
    pruneStudioItems: async () => {
      order.push("studio");
    },
    deleteLeadRow: async () => {
      order.push("leads");
      return true;
    },
    writeAudit: async () => {
      order.push("audit");
    },
    ...overrides,
  };
  return { deps, calls, order };
}

test("delete prospect removes follow-ups first, lead last, all owner-scoped", async () => {
  const { deps, calls, order } = fakeDeps();
  __configureDeleteLeadDepsForTests(deps);
  try {
    const result = await permanentlyDeleteLead({ ownerId: "owner-1", leadId: "lead-1" });
    assert.equal(result.ok, true);
    assert.equal(result.deleted.scheduledFollowups, 1);
    assert.equal(result.deleted.replies, 1);
    assert.equal(result.deleted.messages, 1);

    // Scheduled follow-ups go before anything else so the prospect can never
    // be emailed again; the lead record is the final removal.
    assert.equal(order[0], "scheduled_followups");
    assert.equal(order[order.length - 2], "leads");
    assert.equal(order[order.length - 1], "audit");
    assert.ok(order.indexOf("messages") < order.indexOf("leads"));
    assert.ok(order.indexOf("replies") < order.indexOf("leads"));

    // Every child delete is scoped to the verified owner and this lead
    // (or its messages for queue/tracking rows keyed by message).
    for (const call of calls) {
      assert.equal(call.ownerId, "owner-1");
      assert.ok(
        call.values.includes("lead-1") || call.values.includes("m1"),
        `${call.table} targeted ${call.values.join(",")}`,
      );
    }
    const tables = new Set(calls.map((c) => c.table));
    for (const expected of [
      "scheduled_followups",
      "autopilot_mission_items",
      "research_job_items",
      "email_opens",
      "send_logs",
      "replies",
      "lead_events",
      "messages",
    ]) {
      assert.ok(tables.has(expected), `missing cascade step for ${expected}`);
    }
  } finally {
    __configureDeleteLeadDepsForTests(null);
  }
});

test("delete prospect refuses a missing or other-owner lead without deleting", async () => {
  const { deps, calls } = fakeDeps({ leadExists: async () => false });
  __configureDeleteLeadDepsForTests(deps);
  try {
    await assert.rejects(
      permanentlyDeleteLead({ ownerId: "owner-1", leadId: "lead-9" }),
      (err: unknown) => {
        assert.ok(err instanceof DeleteLeadError);
        assert.equal(err.status, 404);
        assert.match(err.message, /nothing was deleted/);
        return true;
      },
    );
    assert.equal(calls.length, 0);
  } finally {
    __configureDeleteLeadDepsForTests(null);
  }
});

test("delete prospect keeps the lead and names the failing step", async () => {
  let leadRowDeleted = false;
  const { deps } = fakeDeps({
    deleteRowsWhere: async (table) => {
      if (table === "replies") throw new Error("permission denied");
      return 1;
    },
    deleteLeadRow: async () => {
      leadRowDeleted = true;
      return true;
    },
  });
  __configureDeleteLeadDepsForTests(deps);
  try {
    await assert.rejects(
      permanentlyDeleteLead({ ownerId: "owner-1", leadId: "lead-1" }),
      (err: unknown) => {
        assert.ok(err instanceof DeleteLeadError);
        assert.match(err.message, /removing its replies failed/);
        assert.match(err.message, /permission denied/);
        assert.match(err.message, /prospect was kept/);
        return true;
      },
    );
    assert.equal(leadRowDeleted, false);
  } finally {
    __configureDeleteLeadDepsForTests(null);
  }
});

test("delete prospect validates input before touching data", async () => {
  const { deps, calls } = fakeDeps();
  __configureDeleteLeadDepsForTests(deps);
  try {
    await assert.rejects(permanentlyDeleteLead({ ownerId: "owner-1", leadId: "  " }), /required/);
    await assert.rejects(permanentlyDeleteLead({ ownerId: "", leadId: "lead-1" }), /Sign in/);
    assert.equal(calls.length, 0);
  } finally {
    __configureDeleteLeadDepsForTests(null);
  }
});
