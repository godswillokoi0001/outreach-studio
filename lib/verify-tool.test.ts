import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chunkEmails,
  countByState,
  importRowsFor,
  importableResults,
  parsePastedEmails,
  resultsToCsv,
  smtpAppearsBlocked,
  verifiedCsv,
  type VerificationResultRow,
} from "./email-verification/tool";

const row = (email: string, state: VerificationResultRow["state"]): VerificationResultRow => ({
  email,
  state,
  reason: `${state} reason`,
  mxRecords: ["mx.example.org"],
  smtpCode: state === "verified" ? 250 : null,
  checkedAt: "2026-12-21T12:00:00.000Z",
});

test("parsePastedEmails extracts, dedupes case-insensitively, ignores junk", () => {
  const parsed = parsePastedEmails(
    "Info@Church.org, pastor@church.org; info@church.org\nnot-an-email <office@other.church> \"x@y.io\"",
  );
  assert.deepEqual(parsed, ["info@church.org", "pastor@church.org", "office@other.church", "x@y.io"]);
  assert.deepEqual(parsePastedEmails(""), []);
  assert.deepEqual(parsePastedEmails("no emails here"), []);
});

test("chunkEmails splits into bounded batches", () => {
  const emails = Array.from({ length: 250 }, (_, i) => `a${i}@x.org`);
  const chunks = chunkEmails(emails, 100);
  assert.deepEqual(chunks.map((c) => c.length), [100, 100, 50]);
  assert.deepEqual(chunkEmails([], 100), []);
  assert.deepEqual(chunkEmails(["a@x.org"], 0).map((c) => c.length), [1]);
});

test("counts and import filtering: verified only by default, risky opt-in", () => {
  const results = [row("a@x.org", "verified"), row("b@x.org", "risky"), row("c@x.org", "unverifiable"), row("d@x.org", "invalid")];
  assert.deepEqual(countByState(results), { verified: 1, risky: 1, unverifiable: 1, invalid: 1 });
  assert.deepEqual(importableResults(results, false).map((r) => r.email), ["a@x.org"]);
  assert.deepEqual(importableResults(results, true).map((r) => r.email), ["a@x.org", "b@x.org"]);
  const rows = importRowsFor(results, true);
  assert.deepEqual(rows[0], ["Church Name", "Email"]);
  assert.equal(rows.length, 3);
});

test("smtpAppearsBlocked only when nothing could be confirmed", () => {
  assert.equal(smtpAppearsBlocked([row("a@x.org", "unverifiable"), row("b@x.org", "invalid")]), true);
  assert.equal(smtpAppearsBlocked([row("a@x.org", "unverifiable"), row("b@x.org", "verified")]), false);
  assert.equal(smtpAppearsBlocked([]), false);
  assert.equal(smtpAppearsBlocked([row("a@x.org", "invalid")]), false);
});

test("CSV export escapes and verifiedCsv filters", () => {
  const results = [row("a@x.org", "verified"), { ...row("b@x.org", "risky"), reason: 'catch-all, "any" address' }];
  const all = resultsToCsv(results);
  assert.match(all, /^email,state,reason,mx,smtp_code,checked_at\n/);
  assert.match(all, /"catch-all, ""any"" address"/);
  const verified = verifiedCsv(results);
  assert.match(verified, /a@x\.org/);
  assert.doesNotMatch(verified, /b@x\.org/);
});
