import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AI_REQUEST_TIMEOUT_MS, resolveRequestTimeoutMs } from "./request-timeout";
import { authCacheKey, tokenExpiryMs } from "./server-auth";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("middleware excludes the public tracking pixel", () => {
  assert.match(read("middleware.ts"), /\(\?!track\/\)/);
});

test("AI client deadline sits inside the 60s function budget", () => {
  assert.equal(AI_REQUEST_TIMEOUT_MS, 55_000);
  assert.equal(resolveRequestTimeoutMs("/api/ai/chat"), 55_000);
});

test("auth cache key never contains the token and exp is honoured", () => {
  const payload = Buffer.from(JSON.stringify({ exp: 1893456000 })).toString("base64url");
  const token = `h.${payload}.s`;
  assert.equal(tokenExpiryMs(token), 1893456000_000);
  assert.ok(!authCacheKey(token).includes(payload));
  assert.equal(tokenExpiryMs("junk"), null);
});

test("expensive failures are not retried, cheap rejections are", () => {
  const client = read("lib/client.ts");
  assert.match(client, /res\.status === 425 \|\| res\.status === 429/);
  assert.ok(!client.includes("res.status === 504 || isDeployRolloutMessage"));
});

test("badges are one bundled invocation", () => {
  assert.match(read("app/api/data/route.ts"), /badges.*=== "1"/);
  assert.match(read("lib/store.ts"), /\/api\/data\?badges=1/);
});

test("polls are calm and tick carries the mission", () => {
  assert.match(read("components/Shell.tsx"), /setInterval\(tick, 180_000\)/);
  assert.match(read("components/Shell.tsx"), /syncReplies\(\), 300_000/);
  assert.match(read("app/review/page.tsx"), /maxItems: 2/);
  assert.match(read("app/api/autopilot/tick/route.ts"), /\.\.\.result, mission/);
});

test("conditional reads and static caching are wired", () => {
  assert.match(read("app/api/data/route.ts"), /status: 304/);
  assert.match(read("lib/db-client.ts"), /If-None-Match/);
  assert.match(read("next.config.ts"), /immutable/);
});
