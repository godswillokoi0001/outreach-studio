import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildAiProviderNotice,
  findAiProviderNoticeInPayload,
  formatRetryAfter,
  parseProviderSummary,
} from "./ai-provider-notice";

test("billing wall names providers, reason and the human fix", () => {
  const notice = buildAiProviderNotice({
    message:
      "AI provider billing is blocked on every enabled key (Z.ai: billing blocked · Cloudflare: auth error · Groq: quota exhausted). An administrator needs to check the provider account before this can run again.",
    code: "POOL_BILLING_OR_AUTH_BLOCKED",
    errorClass: "billing_restricted",
    providerSummary: "Z.ai: billing blocked · Cloudflare: auth error · Groq: quota exhausted",
    sourcePath: "/api/ai/compose",
  });
  assert.ok(notice);
  assert.equal(notice.kind, "billing");
  assert.match(notice.title, /billing is blocked/);
  assert.match(notice.summary, /not an app bug/);
  assert.match(notice.action, /recharge/i);
  assert.deepEqual(
    notice.providers.map((p) => [p.provider, p.state]),
    [
      ["Z.ai", "Billing blocked — no balance or credits"],
      ["Cloudflare", "Key rejected — invalid or unauthorised"],
      ["Groq", "Quota / rate limit reached"],
    ],
  );
  assert.match(notice.providers[0].action, /Recharge/);
  assert.match(notice.providers[1].action, /replace or fix this API key/);
});

test("cooling/quota walls are retryable and say so plainly", () => {
  const cooling = buildAiProviderNotice({
    message: "All enabled AI providers are cooling down (Google: 429 · Cerebras: cooling down) — click Retry in a moment.",
    code: "RATE_LIMIT_RESETS_SHORTLY",
    retryable: true,
    retryAfterMs: 90_000,
  });
  assert.ok(cooling);
  assert.equal(cooling.kind, "cooling");
  assert.equal(cooling.retryable, true);
  assert.equal(formatRetryAfter(cooling.retryAfterMs), "about 2 minutes");
  assert.equal(cooling.providers[0].provider, "Google");
});

test("ordinary errors never hijack the popup", () => {
  assert.equal(buildAiProviderNotice({ message: "Recipient email is invalid." }), null);
  assert.equal(buildAiProviderNotice({ message: "Gmail is not connected." }), null);
  assert.equal(
    buildAiProviderNotice({ message: "Saved.", providerSummary: "Google: ready" }),
    null,
  );
});

test("batch 200 payloads surface the buried provider wall", () => {
  const write = findAiProviderNoticeInPayload(
    { processed: 0, errors: ["AI provider billing is blocked on every configured key."] },
    "/api/ai/compose",
  );
  assert.equal(write?.kind, "billing");

  const mission = findAiProviderNoticeInPayload(
    { mission: { status: "paused", message: "Paused — AI billing/auth needs attention: quota exhausted" } },
    "/api/autopilot/missions",
  );
  assert.ok(mission);

  const research = findAiProviderNoticeInPayload(
    { job: { status: "running", message: "Researching 12 of 40" }, errors: [] },
    "/api/research/batch-step",
  );
  assert.equal(research, null);
});

test("provider summary parsing covers every configured provider name", () => {
  const rows = parseProviderSummary(
    "google: 429 · openrouter: quota exhausted · zhipu: paused · nvidia: timeout · cerebras: ready",
  );
  assert.deepEqual(
    rows.map((r) => r.provider),
    ["Google", "OpenRouter", "Z.ai", "NVIDIA", "Cerebras"],
  );
});

test("popup is wired into every AI surface through the client layer", () => {
  const client = readFileSync(new URL("./client.ts", import.meta.url), "utf8");
  const feedback = readFileSync(new URL("../components/Feedback.tsx", import.meta.url), "utf8");
  // Thrown errors, 200-with-errors batch payloads, and mission polling.
  assert.match(client, /buildAiProviderNotice/);
  assert.match(client, /findAiProviderNoticeInPayload\(data, path\)/);
  assert.match(client, /AI_RETRY_SAFE_PATH/);
  // Popup offers Retry, admin route and Dismiss, deduped after dismiss.
  assert.match(feedback, /Retry now/);
  assert.match(feedback, /Admin → Providers/);
  assert.match(feedback, /Dismiss/);
  assert.match(feedback, /30 \* 60_000/);
  assert.match(feedback, /role="alertdialog"/);
});
