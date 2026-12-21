import assert from "node:assert/strict";
import test from "node:test";
import {
  computeResearchJobProgress,
  isAttemptRefundReason,
  researchJobResumeAction,
  type ResearchJobRecord,
} from "./research-jobs";
import { runResearchBatch } from "./research-batch-client";

function job(patch: Partial<ResearchJobRecord> = {}): ResearchJobRecord {
  return {
    id: "job-1",
    owner_id: "owner-1",
    campaign_id: "camp-1",
    status: "completed_with_errors",
    total_items: 3,
    completed_items: 2,
    verified_items: 1,
    skipped_items: 0,
    failed_items: 1,
    cancelled_items: 0,
    last_error: "Provider timed out",
    heartbeat_at: null,
    started_at: null,
    finished_at: null,
    cancelled_at: null,
    created_at: "2026-12-21T08:00:00.000Z",
    updated_at: "2026-12-21T08:00:00.000Z",
    ...patch,
  };
}

test("resuming a terminal research job requeues failed items, never a no-op", () => {
  assert.equal(researchJobResumeAction(job(), []), "requeue_terminal");
  assert.equal(
    researchJobResumeAction(job({ status: "failed", failed_items: 3, completed_items: 0 }), []),
    "requeue_terminal",
  );
  assert.equal(
    researchJobResumeAction(job({ status: "cancelled", failed_items: 0, cancelled_items: 2 }), []),
    "requeue_terminal",
  );
  // Requested leads are never dropped, even on a cleanly completed job.
  assert.equal(
    researchJobResumeAction(job({ status: "completed", failed_items: 0 }), ["lead-new"]),
    "requeue_terminal",
  );
  assert.equal(
    researchJobResumeAction(job({ status: "completed", failed_items: 0 }), []),
    "nothing_to_do",
  );
  assert.equal(researchJobResumeAction(job({ status: "paused" }), []), "resume_paused");
  assert.equal(researchJobResumeAction(job({ status: "running" }), ["l1"]), "add_to_active");
});

test("terminal jobs with failed items report canResume and last_error", () => {
  const progress = computeResearchJobProgress(job());
  assert.equal(progress.terminal, true);
  assert.equal(progress.canResume, true);
  assert.equal(progress.lastError, "Provider timed out");
  const clean = computeResearchJobProgress(
    job({ status: "completed", failed_items: 0, completed_items: 3, last_error: null }),
  );
  assert.equal(clean.canResume, false);
});

test("pause/cancel/abort/deadline stop reasons refund the attempt", () => {
  for (const reason of [
    "The research job was paused.",
    "The research job was cancelled.",
    "The request was cancelled; this lead stays queued.",
    "The step time budget was reached; this lead stays queued.",
    "The step deadline was reached; this lead stays queued.",
  ]) {
    assert.equal(isAttemptRefundReason(reason), true, reason);
  }
  for (const reason of ["Provider timed out", "Lead not found in this workspace.", "Rate limit exceeded"]) {
    assert.equal(isAttemptRefundReason(reason), false, reason);
  }
});

test("client drives a resumed terminal job instead of reporting the old result", async () => {
  const actions: string[] = [];
  let steps = 0;
  const outcome = await runResearchBatch({
    chunks: [["l1", "l2", "l3"]],
    campaignId: "camp-1",
    jobId: "job-1",
    control: {},
    wait: async () => undefined,
    jobPost: async (body) => {
      actions.push(String(body.action));
      if (body.action === "resume") {
        // Server requeued the failed lead: job is queued again, not terminal.
        return {
          created: false,
          job: {
            jobId: "job-1",
            campaignId: "camp-1",
            status: "queued",
            total: 3,
            done: 2,
            verified: 1,
            skipped: 0,
            failed: 0,
            cancelled: 0,
            pending: 1,
            percent: 67,
            terminal: false,
            canResume: false,
            lastError: null,
            updatedAt: "2026-12-21T08:00:00.000Z",
          },
        };
      }
      steps += 1;
      return {
        processed: ["l3"],
        failed: [],
        retrying: [],
        verified: 1,
        skipped: 0,
        results: [{ leadId: "l3", business: "Grace", researchStatus: "verified" }],
        claimed: 1,
        nextAttemptAt: null,
        job: {
          jobId: "job-1",
          campaignId: "camp-1",
          status: "completed",
          total: 3,
          done: 3,
          verified: 2,
          skipped: 0,
          failed: 0,
          cancelled: 0,
          pending: 0,
          percent: 100,
          terminal: true,
          canResume: false,
          lastError: null,
          updatedAt: "2026-12-21T08:01:00.000Z",
        },
      };
    },
  });
  assert.deepEqual(actions, ["resume", "step"]);
  assert.equal(steps, 1);
  assert.equal(outcome.verified, 2);
  assert.deepEqual(outcome.processed, ["l3"]);
});
