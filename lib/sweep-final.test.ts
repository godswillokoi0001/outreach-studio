import assert from "node:assert/strict";
import test from "node:test";
import { groupBatchOps } from "./db-client";

test("write batch groups mixed tables instead of throwing (lead cascade delete)", () => {
  const grouped = groupBatchOps([
    { table: "messages", op: { type: "delete", id: "m1", values: {} } },
    { table: "replies", op: { type: "delete", id: "r1", values: {} } },
    { table: "messages", op: { type: "delete", id: "m2", values: {} } },
    { table: "leads", op: { type: "delete", id: "l1", values: {} } },
  ]);
  assert.deepEqual(
    grouped.map(([table, ops]) => [table, ops.map((o) => o.id)]),
    [
      ["messages", ["m1", "m2"]],
      ["replies", ["r1"]],
      ["leads", ["l1"]],
    ],
  );
});
