import assert from "node:assert/strict";
import test from "node:test";
import { slimListRow, LIST_OMITTED_COLUMNS } from "./data-write";

test("list rows cap heavy JSON and text, keep identity/status", () => {
  const row = slimListRow("messages", {
    id: "m1", status: "held", body: "x".repeat(9000),
    gatekeeper_report: { reasons: ["y".repeat(5000)], raw_html: "<html>big</html>" },
  });
  assert.equal(row.id, "m1");
  assert.equal(row.status, "held");
  assert.ok(String(row.body).length <= 4001);
  const report = row.gatekeeper_report as Record<string, unknown>;
  assert.equal(report.raw_html, undefined);
  assert.ok(JSON.stringify(report).length < 2200);
});
test("heavy columns omitted from lists", () => {
  assert.ok(LIST_OMITTED_COLUMNS.leads.includes("research"));
  assert.ok(LIST_OMITTED_COLUMNS.operator_conversations.includes("contents"));
  assert.ok(LIST_OMITTED_COLUMNS.email_opens.includes("user_agent"));
});
