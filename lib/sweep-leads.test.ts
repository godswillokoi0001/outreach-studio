import assert from "node:assert/strict";
import test from "node:test";
import { campaignActionsForStatus, campaignCanRunBatches } from "./campaign-status";
import { formatImportReport } from "./import-report";
import { buildResearchBatchPlan, needsBatchResearch } from "./research-batch";
import type { Lead } from "./types";

test("campaign action matrix only offers actions valid for the status", () => {
  assert.deepEqual(campaignActionsForStatus("draft"), ["approve", "assign", "archive"]);
  assert.deepEqual(campaignActionsForStatus("approved"), ["assign", "pause", "complete", "archive"]);
  assert.deepEqual(campaignActionsForStatus("paused"), ["resume", "assign", "archive"]);
  assert.deepEqual(campaignActionsForStatus("completed"), ["archive"]);
  assert.deepEqual(campaignActionsForStatus("archived"), ["unarchive", "delete"]);
  assert.equal(campaignCanRunBatches("approved"), true);
  assert.equal(campaignCanRunBatches("paused"), false);
  assert.equal(campaignCanRunBatches("archived"), false);
  assert.equal(campaignCanRunBatches("draft"), false);
});

test("import report never counts held rows as verified", () => {
  const text = formatImportReport({
    created: 10,
    held: 4,
    duplicates: 2,
    skipped: 1,
    rejected: [{ row: 7, email: "bad@example.com", state: "invalid", reason: "No MX records." }],
  });
  assert.match(text, /Added 10 prospects \(6 verified, 4 held as needs-contact\)/);
  assert.match(text, /2 duplicates skipped/);
  assert.match(text, /1 empty row skipped/);
  assert.match(text, /1 row not added \(email verification\): row 7 bad@example\.com — invalid: No MX records\./);
});

test("batch research next mode skips fresh list rows without a research blob", () => {
  const now = Date.parse("2026-12-21T12:00:00.000Z");
  const fresh = new Date(now - 60_000).toISOString();
  const leads = [
    // List projection: research blob stripped, only research_ok + research_at.
    { id: "fresh", business: "Fresh", status: "researched", research: null, research_at: fresh, research_ok: true },
    { id: "new", business: "New", status: "queued_research", research: null, research_at: null, research_ok: false },
    { id: "stale", business: "Stale", status: "researched", research: null, research_at: new Date(now - 30 * 86400_000).toISOString(), research_ok: true },
    { id: "blocked", business: "Blocked", status: "unsubscribed", research: null, research_at: null, research_ok: false },
  ] as unknown as Lead[];
  assert.equal(needsBatchResearch(leads[0], now), false);
  assert.equal(needsBatchResearch(leads[1], now), true);
  assert.equal(needsBatchResearch(leads[2], now), true);
  const plan = buildResearchBatchPlan({ leads, mode: "next", limit: 10, now });
  assert.deepEqual([...plan.leadIds].sort(), ["new", "stale"]);
  assert.equal(plan.skipped.length, 1);
});
