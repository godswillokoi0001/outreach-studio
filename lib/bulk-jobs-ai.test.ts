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
