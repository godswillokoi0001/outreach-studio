import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_STOPPED_MESSAGE,
  checkpointIsInterrupted,
  heartbeatLabel,
  isAbortLikeError,
  isStuck,
  isUserStop,
  resolveShowCursor,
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

test("user Stop is a friendly terminal state, never a raw abort error", () => {
  const abort = new DOMException("signal is aborted without reason", "AbortError");
  assert.equal(isAbortLikeError(abort), true);
  assert.equal(isAbortLikeError(new Error("signal is aborted without reason")), true);
  assert.equal(isAbortLikeError(new Error("provider 500")), false);
  assert.equal(isUserStop(abort, false), true);
  assert.equal(isUserStop(new Error("x"), true), true);
  assert.equal(isUserStop(new Error("x"), false), false);
  assert.match(AGENT_STOPPED_MESSAGE, /^Stopped/);
  assert.doesNotMatch(AGENT_STOPPED_MESSAGE, /abort|signal|error|retry/i);
});

test("cursor is on by default; only an explicit versioned off hides it", () => {
  assert.equal(resolveShowCursor(null), true);
  assert.equal(resolveShowCursor({}), true);
  // Legacy false was auto-persisted by the old default-off build.
  assert.equal(resolveShowCursor({ showCursor: false }), true);
  assert.equal(resolveShowCursor({ showCursorV2: false }), false);
  assert.equal(resolveShowCursor({ showCursorV2: true, showCursor: false }), true);
});
