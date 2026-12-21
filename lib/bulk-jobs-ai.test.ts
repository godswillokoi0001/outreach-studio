import assert from "node:assert/strict";
import test from "node:test";

import {
  dominantPoolErrorClass,
  isNonRetryableAiErrorClass,
  poolFailureRetryable,
} from "./llm/error-class";
import {
  classifyProcessFailure,
  createAiCircuitBreaker,
  isAiBillingOrAuthFailure,
} from "./resilience/policy";

// ---------------------------------------------------------------------------
// AI billing/auth failures must be non-retryable end to end: gateway pool
// verdict, shared process policy, and the bulk circuit breaker.
// ---------------------------------------------------------------------------

test("pool failure is retryable only when a hop failed transiently", () => {
  assert.equal(poolFailureRetryable([]), false);
  assert.equal(poolFailureRetryable(["billing_restricted"]), false);
  assert.equal(poolFailureRetryable(["invalid_credentials", "billing_restricted"]), false);
  assert.equal(poolFailureRetryable(["billing_restricted", "rate_limited"]), true);
  assert.equal(poolFailureRetryable(["timeout"]), true);
  assert.equal(poolFailureRetryable(["provider_unavailable", "invalid_credentials"]), true);
  assert.equal(isNonRetryableAiErrorClass("billing_restricted"), true);
  assert.equal(isNonRetryableAiErrorClass("rate_limited"), false);
  assert.equal(dominantPoolErrorClass(["invalid_credentials", "billing_restricted"]), "billing_restricted");
  assert.equal(dominantPoolErrorClass([]), "provider_unavailable");
});

test("classifyProcessFailure never retries billing/auth, even with retryable:true attached", () => {
  const billing = Object.assign(new Error("Insufficient credits"), {
    status: 402,
    retryable: true,
    errorClass: "billing_restricted",
    code: "POOL_BILLING_OR_AUTH_BLOCKED",
  });
  assert.equal(classifyProcessFailure(billing).retryable, false);
  assert.equal(classifyProcessFailure(billing).kind, "fatal");

  const auth = Object.assign(new Error("Invalid API key"), { status: 401, retryable: true });
  assert.equal(classifyProcessFailure(auth).retryable, false);

  // Wording alone (no structured fields) still beats a retryable flag.
  const worded = Object.assign(new Error("Payment required: top up your account"), {
    status: 503,
    retryable: true,
  });
  assert.equal(classifyProcessFailure(worded).retryable, false);

  const flagged = Object.assign(new Error("provider rejected the key"), {
    status: 500,
    retryable: true,
    creditsExhausted: true,
  });
  assert.equal(classifyProcessFailure(flagged).retryable, false);
});

test("classifyProcessFailure honours an explicit retryable:false verdict", () => {
  const err = Object.assign(new Error("rate limit shaped message"), {
    status: 429,
    retryable: false,
  });
  assert.equal(classifyProcessFailure(err).retryable, false);
});

test("classifyProcessFailure still retries genuinely transient failures", () => {
  const rate = Object.assign(new Error("rate limit"), { status: 429, retryable: true });
  assert.equal(classifyProcessFailure(rate).retryable, true);
  const timeout = Object.assign(new Error("timed out"), { status: 504 });
  assert.equal(classifyProcessFailure(timeout).retryable, true);
  // A mixed provider-state summary is not a billing wall: one provider may recover.
  const mixed = Object.assign(new Error("Google: billing blocked · Groq: cooling down — click Retry."), {
    status: 429,
    retryable: true,
    errorClass: "rate_limited",
  });
  assert.equal(isAiBillingOrAuthFailure(mixed), false);
  assert.equal(classifyProcessFailure(mixed).retryable, true);
});

test("bulk circuit breaker trips once on billing/auth and stays open", () => {
  const breaker = createAiCircuitBreaker();
  assert.equal(breaker.tripped, false);
  assert.equal(breaker.recordFailure(new Error("timed out")), false);
  assert.equal(breaker.tripped, false);
  const billing = Object.assign(new Error("Billing restricted"), { errorClass: "billing_restricted" });
  assert.equal(breaker.recordFailure(billing), true);
  assert.equal(breaker.tripped, true);
  assert.match(breaker.reason ?? "", /Billing restricted/);
  // Later failures do not replace the original reason.
  assert.equal(breaker.recordFailure(new Error("timed out")), true);
  assert.match(breaker.reason ?? "", /Billing restricted/);
});

// ---------------------------------------------------------------------------
// Background jobs: scope-bound dedupe, honest terminal states, real progress.
// (In-memory store: supabaseServer is null in tests.)
// ---------------------------------------------------------------------------

import {
  advanceBackgroundJobStep,
  clearBackgroundJobsForTests,
  completeBackgroundJob,
  computeJobProgressAndEta,
  createOrReuseBackgroundJob,
  deriveBackgroundJobScopeKey,
  failBackgroundJob,
  getBackgroundJobForOwner,
  type BackgroundJobStep,
} from "./background-jobs";

const rewriteSteps = (count: number): BackgroundJobStep[] => [
  { key: "loading_kb", label: "Checking", status: "done", weightSec: 1 },
  ...Array.from({ length: count }, (_, i) => ({
    key: `msg_${i}`,
    label: `Lead ${i + 1}`,
    status: "pending" as const,
    weightSec: 6,
  })),
  { key: "cross_patterns", label: "Patterns", status: "pending", weightSec: 2 },
];

test("scope key is order/duplicate-insensitive but selection-sensitive", () => {
  const base = { ownerId: "o1", jobType: "email_review_rewrite" as const };
  const a = deriveBackgroundJobScopeKey({ ...base, targetIds: ["m2", "m1", "m1"], campaignIds: ["c1"] });
  const b = deriveBackgroundJobScopeKey({ ...base, targetIds: ["m1", "m2"], campaignIds: ["c1", "c1"] });
  assert.equal(a, b);
  assert.notEqual(a, deriveBackgroundJobScopeKey({ ...base, targetIds: ["m1", "m3"], campaignIds: ["c1"] }));
  assert.notEqual(a, deriveBackgroundJobScopeKey({ ...base, targetIds: ["m1", "m2"], campaignIds: ["c2"] }));
  assert.notEqual(
    a,
    deriveBackgroundJobScopeKey({ ...base, targetIds: ["m1", "m2"], campaignIds: ["c1"], instruction: "shorter" }),
  );
  assert.notEqual(
    a,
    deriveBackgroundJobScopeKey({ ownerId: "o2", jobType: "email_review_rewrite", targetIds: ["m1", "m2"], campaignIds: ["c1"] }),
  );
});

test("a different selection starts its own job; the same selection reuses", async () => {
  clearBackgroundJobsForTests();
  const ownerId = "scope_owner";
  const keyA = deriveBackgroundJobScopeKey({ ownerId, jobType: "email_review_rewrite", targetIds: ["m1"] });
  const keyB = deriveBackgroundJobScopeKey({ ownerId, jobType: "email_review_rewrite", targetIds: ["m2"] });

  const first = await createOrReuseBackgroundJob({
    ownerId, jobType: "email_review_rewrite", steps: rewriteSteps(1),
    payload: { targetIds: ["m1"] }, idempotencyKey: keyA,
  });
  assert.equal(first.reused, false);
  // Caller-finished step stays done; first item is in progress.
  assert.equal(first.job.steps[0].status, "done");
  assert.equal(first.job.steps[1].status, "in_progress");

  const other = await createOrReuseBackgroundJob({
    ownerId, jobType: "email_review_rewrite", steps: rewriteSteps(1),
    payload: { targetIds: ["m2"] }, idempotencyKey: keyB,
  });
  assert.equal(other.reused, false);
  assert.notEqual(other.job.id, first.job.id);
  // The first job was not failed or hijacked by the second selection.
  assert.equal((await getBackgroundJobForOwner(ownerId, first.job.id))?.status, "running");

  const dup = await createOrReuseBackgroundJob({
    ownerId, jobType: "email_review_rewrite", steps: rewriteSteps(1),
    payload: { targetIds: ["m1"] }, idempotencyKey: keyA,
  });
  assert.equal(dup.reused, true);
  assert.equal(dup.job.id, first.job.id);
  assert.deepEqual(dup.job.payload.targetIds, ["m1"]);
});

test("failed item steps stay failed at completion; terminal state is honest", async () => {
  clearBackgroundJobsForTests();
  const ownerId = "honest_owner";
  const { job } = await createOrReuseBackgroundJob({
    ownerId, jobType: "email_review_rewrite", steps: rewriteSteps(2),
    payload: { targetIds: ["m1", "m2"] },
    idempotencyKey: deriveBackgroundJobScopeKey({ ownerId, jobType: "email_review_rewrite", targetIds: ["m1", "m2"] }),
  });

  // One item fails: the job keeps running (step failure != job failure).
  const afterFail = await advanceBackgroundJobStep(ownerId, job.id, "msg_0", "failed", "AI billing blocked");
  assert.equal(afterFail?.status, "running");
  await advanceBackgroundJobStep(ownerId, job.id, "msg_1", "done", "Rewritten");

  const done = await completeBackgroundJob(
    ownerId, job.id,
    { total: 2, rewritten: 1, failed: 1 },
    { status: "completed_with_errors", errorMessage: "1 of 2 rewritten · 1 failed" },
  );
  assert.equal(done?.status, "completed_with_errors");
  assert.equal(done?.steps.find((s) => s.key === "msg_0")?.status, "failed");
  assert.equal(done?.steps.find((s) => s.key === "msg_1")?.status, "done");
  // cross_patterns was never advanced and must not claim success.
  assert.notEqual(done?.steps.find((s) => s.key === "cross_patterns")?.status, "done");
  assert.match(done?.errorMessage ?? "", /1 failed/);

  // Terminal jobs are immutable: a late fail/complete cannot overwrite.
  const lateFail = await failBackgroundJob(ownerId, job.id, "late failure");
  assert.equal(lateFail?.status, "completed_with_errors");
  const lateComplete = await completeBackgroundJob(ownerId, job.id, { total: 2, rewritten: 2 });
  assert.equal(lateComplete?.status, "completed_with_errors");
});

test("progress counts only finished steps; ETA unknown until a pace exists", () => {
  const startedAt = new Date(Date.now() - 12_000).toISOString();
  const steps = rewriteSteps(2); // weights 1 + 6 + 6 + 2 = 15
  const initial = computeJobProgressAndEta(
    steps.map((s, i) => ({ ...s, status: i === 0 ? ("done" as const) : i === 1 ? ("in_progress" as const) : ("pending" as const) })),
    new Date().toISOString(),
    "running",
  );
  assert.equal(initial.progressPct, 7); // 1/15, no invented floor or partial credit

  const nothingFinished = computeJobProgressAndEta(
    steps.map((s) => ({ ...s, status: "pending" as const })),
    startedAt,
    "running",
  );
  assert.equal(nothingFinished.progressPct, 0);
  assert.equal(nothingFinished.estimatedSecondsRemaining, 0); // unknown, not "almost done"

  const half = computeJobProgressAndEta(
    steps.map((s, i) => ({ ...s, status: i < 2 ? ("done" as const) : ("pending" as const) })),
    startedAt,
    "running",
  );
  assert.equal(half.progressPct, 47); // 7/15
  assert.ok(half.estimatedSecondsRemaining > 0); // measured pace: 12s for 7 weight, 8 left

  const failedJob = computeJobProgressAndEta(
    steps.map((s, i) => ({ ...s, status: i === 0 ? ("done" as const) : i === 1 ? ("failed" as const) : ("pending" as const) })),
    startedAt,
    "failed",
  );
  assert.equal(failedJob.progressPct, 47); // finished share, not a fake 100
  assert.equal(failedJob.estimatedSecondsRemaining, 0);
});
