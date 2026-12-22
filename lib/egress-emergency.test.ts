import assert from "node:assert/strict";
import test from "node:test";
import { EgressCache, probeSignature, probeTimestampColumn, slimGatekeeperReport, slimScoreReason } from "./egress-cache";
import { slimListRow } from "./data-write";

test("probe cache serves only unchanged signature within max age", () => {
  const cache = new EgressCache<string>(4, 1000);
  cache.set("owner|leads|list", probeSignature(493, "2026-12-22T10:00:00Z"), "body", 100, 0);
  assert.equal(cache.get("owner|leads|list", probeSignature(493, "2026-12-22T10:00:00Z"), 500), "body");
  // Insert/delete changes count; update changes newest timestamp.
  assert.equal(cache.get("owner|leads|list", probeSignature(494, "2026-12-22T10:00:00Z"), 500), null);
  cache.set("owner|leads|list", probeSignature(493, "2026-12-22T10:00:00Z"), "body", 100, 0);
  assert.equal(cache.get("owner|leads|list", probeSignature(493, "2026-12-22T10:01:00Z"), 500), null);
  cache.set("owner|leads|list", probeSignature(493, "2026-12-22T10:00:00Z"), "body", 100, 0);
  assert.equal(cache.get("owner|leads|list", probeSignature(493, "2026-12-22T10:00:00Z"), 2000), null);
});

test("probe cache invalidation and size caps", () => {
  const cache = new EgressCache<string>(2, 1000);
  cache.set("o|leads|a", "1|", "a", 10, 0);
  cache.set("o|messages|b", "1|", "b", 10, 0);
  cache.invalidate("o|leads|");
  assert.equal(cache.get("o|leads|a", "1|", 1), null);
  assert.equal(cache.get("o|messages|b", "1|", 1), "b");
  cache.set("o|leads|big", "1|", "x", 99 * 1024 * 1024, 0);
  assert.equal(cache.get("o|leads|big", "1|", 1), null);
});

test("probe timestamp columns cover list tables", () => {
  assert.equal(probeTimestampColumn("leads"), "updated_at");
  assert.equal(probeTimestampColumn("email_opens"), "opened_at");
  assert.equal(probeTimestampColumn("send_logs"), "created_at");
  assert.equal(probeTimestampColumn("nope"), null);
});

test("gatekeeper report slim keeps diagnosis fields, drops heavy body", () => {
  const slim = slimGatekeeperReport({
    checkedAt: "t", passed: false, outcome: "block", score: 40, fixable: "human_only_blocker",
    autoFixAttempts: 3, failureCategory: "spam_blocked", cantBeFixedReason: "x".repeat(900),
    suggestedBody: "y".repeat(9000), fixesApplied: ["a".repeat(900)],
    reasons: Array.from({ length: 20 }, () => "r".repeat(500)),
    checks: Array.from({ length: 30 }, () => ({ id: "x", label: "L", passed: false, layer: "deterministic", reason: "z".repeat(500) })),
  }) as Record<string, unknown>;
  assert.equal(slim.fixable, "human_only_blocker");
  assert.equal(slim.autoFixAttempts, 3);
  assert.equal(slim.suggestedBody, undefined);
  assert.equal(slim.fixesApplied, undefined);
  assert.ok(JSON.stringify(slim).length < 4000);
});

test("score reason slim caps reasons/evidence", () => {
  const slim = slimScoreReason({
    tier: "hot", reasons: Array.from({ length: 20 }, () => "r".repeat(500)),
    evidence: Array.from({ length: 20 }, () => "e".repeat(500)),
  }) as Record<string, unknown>;
  assert.equal((slim.reasons as unknown[]).length, 6);
  assert.ok(JSON.stringify(slim).length < 3000);
});

test("list row uses slim report/reason", () => {
  const row = slimListRow("messages", {
    id: "m1",
    gatekeeper_report: { passed: false, suggestedBody: "y".repeat(9000), reasons: ["held"] },
    score_reason: { reasons: Array.from({ length: 20 }, () => "r".repeat(500)) },
  });
  assert.ok(JSON.stringify(row).length < 3000);
});
