import assert from "node:assert/strict";
import test from "node:test";
import {
  clearRouterStateForTests,
  describeProviderAvailability,
  recoverExpiredCooldowns,
  recordCandidateFailure,
  recordCandidateSuccess,
  recordCandidateLatency,
  getCandidateLatencyMs,
  isCandidateCoolingDown,
} from "./llm/router";
import { GatewayProviderError } from "./llm/providers";
import type { AdminAiKeyRecord } from "./llm/types";
import { classifyProcessFailure, ProcessStoppedError, ProcessTimeoutError } from "./resilience/policy";
import { runWithAutoRetry, runBatchUntilDone } from "./resilience/client-runner";
import {
  buildResearchBatchPlan,
  chunkLeadIds,
  needsBatchResearch,
} from "./research-batch";
import { isResearchCheckpointComplete } from "./research-batch-server";
import {
  rankSearchProviders,
  recordSearchProviderOutcome,
  resetSearchProviderHealthForTests,
  searchProviderScore,
} from "./search/webSearch";
import { hasSendableEmail, prospectDisplayName } from "./review-queue";
import type { Lead } from "./types";

function key(overrides: Partial<AdminAiKeyRecord> = {}): AdminAiKeyRecord {
  return {
    id: "key-1",
    provider: "google",
    label: "Google",
    enabled: true,
    healthStatus: "healthy",
    cooldownUntil: null,
    cooldownStep: 0,
    lastError: null,
    encryptedKey: "x",
    maskedKey: "***",
    accountId: null,
    baseUrl: null,
    rpmLimit: 15,
    rpdLimit: 1000,
    models: [],
    createdAt: new Date().toISOString(),
    ...overrides,
  } as AdminAiKeyRecord;
}

const MODELS = [
  { id: "gemini-3-flash", enabled: true },
  { id: "gemini-3-flash-lite", enabled: true },
  { id: "gemini-2.5-flash", enabled: true },
] as AdminAiKeyRecord["models"];

test("provider availability: one cooling model does not bench the provider", () => {
  clearRouterStateForTests();
  const record = key({ models: MODELS });
  recordCandidateFailure(
    record,
    "gemini-3-flash",
    new GatewayProviderError("Request timed out", { status: 504, retryable: true }),
  );
  const rows = describeProviderAvailability([record]);
  assert.deepEqual(rows, [{ provider: "google", state: "ready" }]);
});

test("provider availability: every model cooling reports cooling down", () => {
  clearRouterStateForTests();
  const record = key({ models: MODELS });
  for (const model of MODELS) {
    recordCandidateFailure(
      record,
      model.id,
      new GatewayProviderError("Request timed out", { status: 504, retryable: true }),
    );
  }
  assert.deepEqual(describeProviderAvailability([record]), [
    { provider: "google", state: "cooling down" },
  ]);
});

test("provider availability: paused and invalid keys are named, not guessed", () => {
  clearRouterStateForTests();
  assert.deepEqual(describeProviderAvailability([key({ enabled: false })]), [
    { provider: "google", state: "paused" },
  ]);
  assert.deepEqual(
    describeProviderAvailability([key({ healthStatus: "invalid", models: MODELS })]),
    [{ provider: "google", state: "auth error" }],
  );
});

test("provider availability: keys with no enabled model are not called ready", () => {
  clearRouterStateForTests();
  const record = key({ models: [{ id: "gemini-3-flash", enabled: false }] as AdminAiKeyRecord["models"] });
  assert.deepEqual(describeProviderAvailability([record]), [
    { provider: "google", state: "no usable model" },
  ]);
});

test("cooldown: a timeout keeps the key healthy and recovers by itself", () => {
  clearRouterStateForTests();
  const record = key({ models: MODELS });
  const now = Date.now();
  const outcome = recordCandidateFailure(
    record,
    "gemini-3-flash",
    new GatewayProviderError("upstream timeout", { status: 504, retryable: true }),
    now,
  );
  assert.equal(outcome.healthStatus, "healthy");
  assert.equal(record.healthStatus, "healthy");
  assert.equal(isCandidateCoolingDown(record, "gemini-3-flash", now + 60_000), true);
  assert.equal(isCandidateCoolingDown(record, "gemini-3-flash-lite", now + 60_000), false);
  // Half-open recovery after the pair cooldown expires.
  assert.equal(isCandidateCoolingDown(record, "gemini-3-flash", now + 5 * 60_000), false);
});

test("cooldown: invalid credentials bench the key, a network error does not", () => {
  clearRouterStateForTests();
  const authKey = key({ models: MODELS });
  const auth = recordCandidateFailure(
    authKey,
    "gemini-3-flash",
    new GatewayProviderError("Unauthorized", { status: 401, authFailed: true }),
  );
  assert.equal(auth.healthStatus, "invalid");

  const networkKey = key({ models: MODELS });
  const network = recordCandidateFailure(
    networkKey,
    "gemini-3-flash",
    new GatewayProviderError("fetch failed", { status: 502, retryable: true }),
  );
  assert.equal(network.healthStatus, "healthy");
});

test("cooldown: a success restores health and clears the pair cooldown", () => {
  clearRouterStateForTests();
  const record = key({ models: MODELS });
  recordCandidateFailure(
    record,
    "gemini-3-flash",
    new GatewayProviderError("quota exhausted", {
      status: 429,
      rateLimited: true,
      dailyQuotaExhausted: true,
    }),
  );
  assert.equal(record.healthStatus, "cooldown");
  recordCandidateSuccess(record, "gemini-3-flash");
  assert.equal(record.healthStatus, "healthy");
  assert.equal(record.cooldownUntil, null);
  assert.equal(isCandidateCoolingDown(record, "gemini-3-flash"), false);
});

test("cooldown: expired key cooldowns recover automatically", () => {
  clearRouterStateForTests();
  const record = key({
    healthStatus: "cooldown",
    cooldownUntil: new Date(Date.now() - 60_000).toISOString(),
  });
  const recovered = recoverExpiredCooldowns([record]);
  assert.equal(recovered >= 1, true);
  assert.equal(record.healthStatus, "healthy");
});

test("latency telemetry is recorded per key and model", () => {
  clearRouterStateForTests();
  recordCandidateLatency("key-1", "gemini-3-flash", 1_200);
  const value = getCandidateLatencyMs("key-1", "gemini-3-flash");
  assert.equal(typeof value, "number");
  assert.equal(getCandidateLatencyMs("key-1", "other"), null);
});

test("failure classification: Stop, timeout and human blockers are distinct", () => {
  assert.equal(classifyProcessFailure(new ProcessStoppedError()).kind, "stopped");
  const timeout = classifyProcessFailure(new ProcessTimeoutError(1_000));
  assert.equal(timeout.kind, "retryable");
  assert.equal(timeout.retryable, true);
  assert.equal(
    classifyProcessFailure(new Error("No valid email address for this contact")).kind,
    "human_blocker",
  );
  assert.equal(classifyProcessFailure(new Error("Unauthorized")).retryable, false);
});

test("runWithAutoRetry: a result after the deadline is a timeout, not a success", async () => {
  let finishedLate = false;
  await assert.rejects(
    runWithAutoRetry({
      maxAttempts: 1,
      attemptTimeoutMs: 1_000,
      execute: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_250));
        finishedLate = true;
        return "late";
      },
    }),
    (error: unknown) => error instanceof ProcessTimeoutError,
  );
  // The late work had no chance to be reported as the attempt's result.
  assert.equal(finishedLate, false);
});

test("runWithAutoRetry: Stop is never retried", async () => {
  const controller = new AbortController();
  let calls = 0;
  const run = runWithAutoRetry({
    maxAttempts: 8,
    signal: controller.signal,
    execute: async () => {
      calls += 1;
      controller.abort(new ProcessStoppedError());
      throw new Error("network error");
    },
  });
  await assert.rejects(run, (error: unknown) => error instanceof ProcessStoppedError);
  assert.equal(calls, 1);
});

test("runBatchUntilDone: one failing item never stops the queue", async () => {
  const result = await runBatchUntilDone({
    items: ["a", "b", "c"],
    maxAttemptsPerItem: 1,
    staggerMs: 0,
    sleep: async () => {},
    processItem: async ({ item }) => {
      if (item === "b") throw new Error("Schema rejected this lead");
      return { state: "completed" };
    },
  });
  assert.equal(result.total, 3);
  assert.equal(result.done, 2);
  assert.equal(result.failed, 1);
  assert.equal(result.stopped, false);
});

test("research planning: suppressed leads and fresh research are skipped", () => {
  const now = Date.now();
  const fresh: Lead = {
    id: "fresh",
    campaign_id: null,
    business: "Fresh Co",
    contact_name: null,
    role: null,
    email: "a@fresh.co",
    email_norm: null,
    website: null,
    phone: null,
    location: null,
    industry: null,
    notes: null,
    extra: null,
    source: null,
    source_ref: null,
    sheet_row: null,
    status: "new",
    score: null,
    priority: null,
    score_reason: null,
    research: {
      appreciation_hooks: ["They run a youth programme."],
      verified_site_issues: [],
    } as unknown as Lead["research"],
    research_at: new Date(now).toISOString(),
    research_ok: true,
    manual_research: null,
    last_contacted_at: null,
    created_at: new Date(now).toISOString(),
    updated_at: new Date(now).toISOString(),
  };
  const blocked: Lead = { ...fresh, id: "blocked", status: "unsubscribed", email: "b@x.co" };
  assert.equal(needsBatchResearch(fresh, now), false);
  assert.equal(needsBatchResearch(blocked, now), false);

  const plan = buildResearchBatchPlan({ leads: [fresh, blocked], mode: "campaign", now });
  assert.deepEqual(plan.leadIds, ["fresh"]);
  assert.equal(plan.skipped.length, 1);
  assert.deepEqual(chunkLeadIds(["1", "2", "3", "4"], 3), [["1", "2", "3"], ["4"]]);
});

test("research checkpoint: a recent saved record is complete work", () => {
  const now = Date.now();
  assert.equal(
    isResearchCheckpointComplete(
      {
        research_at: new Date(now - 60_000).toISOString(),
        research: {
          appreciation_hooks: ["Verified hook"],
          research_status: "verified",
        },
      } as unknown as Lead,
      now,
    ),
    true,
  );
  assert.equal(
    isResearchCheckpointComplete(
      { research_at: new Date(now - 60 * 60_000).toISOString(), research: { appreciation_hooks: ["x"] } } as unknown as Lead,
      now,
    ),
    false,
  );
  assert.equal(
    isResearchCheckpointComplete(
      { research_at: new Date(now).toISOString(), research: { appreciation_hooks: [] } } as unknown as Lead,
      now,
    ),
    false,
  );
});

test("search health: a failing provider drops behind healthy ones and cools down", () => {
  resetSearchProviderHealthForTests();
  recordSearchProviderOutcome("serper", { ok: true, latencyMs: 700 });
  recordSearchProviderOutcome("exa", { ok: true, latencyMs: 2_400 });
  recordSearchProviderOutcome("tavily", { ok: false, error: "HTTP 500" });

  const ranked = rankSearchProviders(["exa", "tavily", "serper"]);
  assert.equal(ranked[0], "serper");
  assert.equal(ranked.at(-1), "tavily");
  assert.ok(searchProviderScore("serper") > searchProviderScore("tavily"));
  resetSearchProviderHealthForTests();
});

test("email review helpers keep the queue honest", () => {
  assert.equal(hasSendableEmail("owner@business.com"), true);
  assert.equal(hasSendableEmail("not-an-email"), false);
  assert.equal(
    prospectDisplayName({ business: "N/A", contactName: null, email: "pastor@gracechurch.org" }),
    "Pastor",
  );
});
