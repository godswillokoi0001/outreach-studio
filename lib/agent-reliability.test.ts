import assert from "node:assert/strict";
import test from "node:test";
import {
  checkpointIsInterrupted,
  heartbeatLabel,
  isStuck,
  parseCheckpoint,
  stuckLabel,
  withDeadline,
} from "./agent-reliability";

test("heartbeat label is truthful phase + elapsed", () => {
  assert.equal(heartbeatLabel("Thinking…", 1000, 5000), "Thinking…");
  assert.match(heartbeatLabel("Thinking…", 1000, 31000), /still working \(30s/);
});

test("stuck detection and label", () => {
  assert.equal(isStuck(0, 44_000), false);
  assert.equal(isStuck(0, 46_000), true);
  assert.match(stuckLabel("Researching", 0, 60_000), /no progress for 60s/);
});

test("interrupted checkpoint only when not busy and stale", () => {
  const cp = { prompt: "do x", phase: "Working", startedAt: 0, lastProgressAt: 0, stepsDone: 2 };
  assert.equal(checkpointIsInterrupted(cp, false, 20_000), true);
  assert.equal(checkpointIsInterrupted(cp, true, 20_000), false);
  assert.equal(checkpointIsInterrupted(null, false, 20_000), false);
  assert.equal(parseCheckpoint("not json"), null);
  assert.equal(parseCheckpoint(JSON.stringify(cp))?.stepsDone, 2);
});

test("withDeadline rejects a hanging promise as retryable timeout", async () => {
  await assert.rejects(
    withDeadline(new Promise(() => undefined), 20, "Tool"),
    /timed out/,
  );
  assert.equal(await withDeadline(Promise.resolve(7), 1000, "Tool"), 7);
});
