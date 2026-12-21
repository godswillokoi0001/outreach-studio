import { test } from "node:test";
import assert from "node:assert/strict";
import {
  VERIFY_CONCURRENCY,
  VERIFY_DEADLINE_MS,
  VERIFY_PER_EMAIL_TIMEOUT_MS,
  verifyEmailSmtp,
  verifyEmailsSmtpDetailed,
} from "./email-verification/smtpVerify";
import { VERIFY_CHUNK_SIZE, chunkEmails, formatVerifyError } from "./email-verification/tool";

const deliverability = async (email: string) => ({
  email, syntaxValid: email.includes("@"), domain: email.split("@")[1] ?? "",
  disposable: false, mxVerified: true,
  mxRecords: ["mx.example.org"], emailType: "direct" as const, deliverable: true,
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("timing budget: chunk 20, concurrency 10, per-email ~4s, deadline ~50s", () => {
  assert.equal(VERIFY_CHUNK_SIZE, 20);
  assert.equal(VERIFY_CONCURRENCY, 10);
  assert.equal(VERIFY_PER_EMAIL_TIMEOUT_MS, 4_000);
  assert.equal(VERIFY_DEADLINE_MS, 50_000);
  const emails = Array.from({ length: 420 }, (_, i) => `a${i}@x.org`);
  const chunks = chunkEmails(emails);
  assert.equal(chunks.length, 21);
  assert.ok(chunks.every((c) => c.length === 20));
});

test("deadline: hanging SMTP returns partial timeout rows, never hangs", async () => {
  const emails = Array.from({ length: 6 }, (_, i) => `a${i}@x.org`);
  const started = Date.now();
  const detailed = await verifyEmailsSmtpDetailed(emails, {
    deliverability,
    concurrency: 2,
    deadlineMs: 80,
    transport: {
      async rcpt() {
        await sleep(10_000); // SMTP server never answers
        return { code: 250, line: "250 ok" };
      },
    },
  });
  assert.ok(Date.now() - started < 2_000, "must return at the deadline, not hang");
  assert.equal(detailed.results.length, 6);
  assert.equal(detailed.partial, true);
  assert.equal(detailed.timedOutCount, 6);
  assert.ok(detailed.results.every((r) => r.state === "unverifiable"));
  assert.ok(detailed.results.every((r) => /deadline|timeout/i.test(r.reason)));
  assert.deepEqual(detailed.results.map((r) => r.email), emails);
});

test("concurrency 10 in flight, per-email timeout passed to transport is 4s", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const timeouts: number[] = [];
  const emails = Array.from({ length: 30 }, (_, i) => `a${i}@x.org`);
  const detailed = await verifyEmailsSmtpDetailed(emails, {
    deliverability,
    transport: {
      async rcpt(_host, email, timeoutMs) {
        timeouts.push(timeoutMs);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(20);
        inFlight -= 1;
        return email.includes("probe")
          ? { code: 550, line: "550 no" }
          : { code: 250, line: "250 ok" };
      },
    },
  });
  assert.equal(detailed.partial, false);
  assert.ok(detailed.results.every((r) => r.state === "verified"));
  assert.ok(maxInFlight > 5 && maxInFlight <= 10, `maxInFlight=${maxInFlight}`);
  assert.ok(timeouts.every((t) => t <= 4_000));
});

test("catch-all probe only after RCPT 250 and only when time permits", async () => {
  const calls: string[] = [];
  const transport = (rcptCode: number, delayMs = 0) => ({
    async rcpt(_host: string, email: string) {
      calls.push(email);
      if (delayMs) await sleep(delayMs);
      return email.includes("probe")
        ? { code: 550, line: "550 no" }
        : { code: rcptCode, line: `${rcptCode} reply` };
    },
  });

  // 251 accepts without confirming: risky, and no probe is wasted on it.
  calls.length = 0;
  const accepted251 = await verifyEmailSmtp("pastor@church.org", { transport: transport(251), deliverability });
  assert.equal(accepted251.state, "risky");
  assert.equal(calls.length, 1);

  // 250 with time left: probe runs, rejected probe -> verified.
  calls.length = 0;
  const ok = await verifyEmailSmtp("pastor@church.org", { transport: transport(250), deliverability });
  assert.equal(ok.state, "verified");
  assert.equal(calls.length, 2);

  // 250 but deadline consumed by the handshake: probe skipped, risky.
  calls.length = 0;
  const noTime = await verifyEmailSmtp("pastor@church.org", {
    transport: transport(250, 60),
    deliverability,
    deadlineAt: Date.now() + 30,
  });
  assert.equal(noTime.state, "risky");
  assert.match(noTime.reason, /catch-all probe was skipped/);
  assert.equal(calls.length, 1);
});

test("formatVerifyError surfaces message, HTTP status, code and detail", () => {
  const err = Object.assign(new Error("Request failed (HTTP 504): FUNCTION_INVOCATION_TIMEOUT"), {
    status: 504,
    code: "FUNCTION_INVOCATION_TIMEOUT",
    detail: "FUNCTION_INVOCATION_TIMEOUT",
  });
  const formatted = formatVerifyError(err);
  assert.match(formatted, /504/);
  assert.match(formatted, /FUNCTION_INVOCATION_TIMEOUT/);
  assert.equal(formatVerifyError(new Error("boom")), "boom");
  assert.match(formatVerifyError(null), /failed/);
});
