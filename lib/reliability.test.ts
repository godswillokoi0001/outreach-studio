import assert from "node:assert/strict";
import test from "node:test";
import {
  RESEARCH_JOB_MAX_ITEMS,
  canClaimResearchJob,
  classifyResearchError,
  computeResearchJobProgress,
  isResearchJobTerminal,
  normalizeResearchLeadIds,
  researchItemRetryDelayMs,
  type ResearchJobRecord,
} from "./research-jobs";
import {
  approvalGateRefusal,
  criticalGatekeeperBlocks,
  gatekeeperVerdict,
  sendGateRefusal,
} from "./gatekeeper/approval-gate";
import {
  __configureGatekeeperAuditForTests,
  __configureGatekeeperStoreForTests,
  inspectGatekeeperBatch,
} from "./gatekeeper/server";
import { runResearchBatch } from "./research-batch-client";
import { classifyAiFailure, classifyProbeError } from "./llm/error-class";
import { GatewayProviderError } from "./llm/providers";
import {
  clearRouterStateForTests,
  clearKeyModelCooldowns,
  isCandidateCoolingDown,
  recordCandidateFailure,
  recoverExpiredCooldowns,
} from "./llm/router";
import type { AdminAiKeyRecord } from "./llm/types";

function jobRecord(patch: Partial<ResearchJobRecord> = {}): ResearchJobRecord {
  return {
    id: "job-1",
    owner_id: "owner-1",
    campaign_id: "camp-1",
    status: "queued",
    total_items: 0,
    completed_items: 0,
    verified_items: 0,
    skipped_items: 0,
    failed_items: 0,
    cancelled_items: 0,
    last_error: null,
    heartbeat_at: null,
    started_at: null,
    finished_at: null,
    cancelled_at: null,
    created_at: "2026-12-16T10:00:00.000Z",
    updated_at: "2026-12-16T10:00:00.000Z",
    ...patch,
  };
}

test("research job progress is derived from persisted counters and terminal states", () => {
  const running = computeResearchJobProgress(
    jobRecord({ status: "running", total_items: 10, completed_items: 4, verified_items: 3, skipped_items: 1, failed_items: 1 }),
  );
  assert.equal(running.total, 10);
  assert.equal(running.done, 6);
  assert.equal(running.verified, 3);
  assert.equal(running.skipped, 2);
  assert.equal(running.pending, 4);
  assert.equal(running.percent, 60);
  assert.equal(running.terminal, false);

  const paused = computeResearchJobProgress(jobRecord({ status: "paused", total_items: 4, completed_items: 1 }));
  assert.equal(paused.canResume, true);
  assert.equal(canClaimResearchJob("paused"), false);
  assert.equal(canClaimResearchJob("queued"), true);

  const finished = computeResearchJobProgress(
    jobRecord({ status: "completed_with_errors", total_items: 3, completed_items: 2, verified_items: 1, failed_items: 1 }),
  );
  assert.equal(finished.terminal, true);
  assert.equal(finished.done, 3);
  assert.equal(finished.pending, 0);
  assert.equal(finished.failed, 1);

  assert.equal(isResearchJobTerminal("completed"), true);
  assert.equal(isResearchJobTerminal("running"), false);
});

test("research retries use exponential backoff with bounded jitter and honour retry-after", () => {
  assert.equal(researchItemRetryDelayMs(1, null, () => 0), 5_000);
  assert.equal(researchItemRetryDelayMs(2, null, () => 0), 10_000);
  assert.equal(researchItemRetryDelayMs(3, null, () => 0), 20_000);
  assert.equal(researchItemRetryDelayMs(1, null, () => 1), 6_500);
  assert.equal(researchItemRetryDelayMs(20, null, () => 0), 300_000);
  assert.equal(researchItemRetryDelayMs(1, 30_000, () => 0), 30_000);
  assert.equal(researchItemRetryDelayMs(1, 100, () => 0), 2_000);
  assert.equal(researchItemRetryDelayMs(1, 999_999, () => 0), 300_000);
});

test("research failures are classified so retryable problems retry and blockers do not loop", () => {
  assert.equal(classifyResearchError(Object.assign(new Error("rate limit exceeded"), { status: 429 })).kind, "retry");
  assert.equal(classifyResearchError(Object.assign(new Error("timed out"), { status: 504 })).kind, "retry");
  assert.equal(classifyResearchError(new Error("Contact opted out")).kind, "skipped");
  assert.equal(classifyResearchError(Object.assign(new Error("Malformed payload"), { status: 422 })).kind, "failed");
});

test("research lead ids are trimmed, de-duplicated and bounded", () => {
  assert.deepEqual(normalizeResearchLeadIds([" l1 ", "l1", "", "l2", null]), ["l1", "l2"]);
  const many = Array.from({ length: RESEARCH_JOB_MAX_ITEMS + 10 }, (_, i) => `lead-${i}`);
  assert.equal(normalizeResearchLeadIds(many).length, RESEARCH_JOB_MAX_ITEMS);
});

test("durable research client drives a job to its terminal state from persisted progress", async () => {
  const actions: string[] = [];
  const progress: number[] = [];
  let second = false;

  const outcome = await runResearchBatch({
    chunks: [["l1", "l2"]],
    campaignId: "camp-1",
    control: {},
    wait: async () => undefined,
    onProgress: (p) => progress.push(p.done),
    jobPost: async (body) => {
      const action = String(body.action ?? "");
      actions.push(action);
      if (action === "start" || action === "resume") {
        return {
          created: true,
          job: {
            jobId: "job-1",
            campaignId: "camp-1",
            status: "queued",
            total: 2,
            done: 0,
            verified: 0,
            skipped: 0,
            failed: 0,
            cancelled: 0,
            pending: 2,
            percent: 0,
            terminal: false,
            canResume: false,
            lastError: null,
            updatedAt: new Date().toISOString(),
          },
        };
      }
      if (action === "step") {
        if (!second) {
          second = true;
          return {
            processed: ["l1"],
            failed: [],
            retrying: [],
            verified: 1,
            skipped: 0,
            results: [],
            claimed: 1,
            nextAttemptAt: null,
            job: {
              jobId: "job-1",
              campaignId: "camp-1",
              status: "running",
              total: 2,
              done: 1,
              verified: 1,
              skipped: 0,
              failed: 0,
              cancelled: 0,
              pending: 1,
              percent: 50,
              terminal: false,
              canResume: false,
              lastError: null,
              updatedAt: new Date().toISOString(),
            },
          };
        }
        return {
          processed: ["l2"],
          failed: [{ id: "l2", error: "Lead not found in this workspace." }],
          retrying: [],
          verified: 0,
          skipped: 1,
          results: [],
          claimed: 1,
          nextAttemptAt: null,
          job: {
            jobId: "job-1",
            campaignId: "camp-1",
            status: "completed_with_errors",
            total: 2,
            done: 2,
            verified: 1,
            skipped: 1,
            failed: 1,
            cancelled: 0,
            pending: 0,
            percent: 100,
            terminal: true,
            canResume: false,
            lastError: null,
            updatedAt: new Date().toISOString(),
          },
        };
      }
      throw new Error(`unexpected action ${action}`);
    },
  });

  assert.deepEqual(actions, ["start", "step", "step"]);
  assert.equal(outcome.verified, 1);
  assert.equal(outcome.skipped, 1);
  assert.equal(outcome.stopped, false);
  assert.equal(outcome.jobId, "job-1");
  assert.equal(outcome.job?.status, "completed_with_errors");
  assert.equal(outcome.failed[0]?.id, "l2");
  assert.deepEqual(progress, [0, 1, 2]);
});

test("stopping a durable research run pauses the job on the server and preserves its id", async () => {
  const actions: string[] = [];
  const control = { stopped: false };
  const activeJob = {
    jobId: "job-stop",
    campaignId: "camp-1",
    status: "running",
    total: 3,
    done: 1,
    verified: 1,
    skipped: 0,
    failed: 0,
    cancelled: 0,
    pending: 2,
    percent: 33,
    terminal: false,
    canResume: false,
    lastError: null,
    updatedAt: new Date().toISOString(),
  };

  const outcome = await runResearchBatch({
    chunks: [["l1", "l2", "l3"]],
    campaignId: "camp-1",
    control,
    wait: async () => undefined,
    onProgress: () => {
      control.stopped = true;
    },
    jobPost: async (body) => {
      const action = String(body.action ?? "");
      actions.push(action);
      if (action === "start") return { created: true, job: { ...activeJob, status: "queued", done: 0, pending: 3 } };
      if (action === "pause") return { job: { ...activeJob, status: "paused" } };
      return { processed: [], failed: [], retrying: [], verified: 0, skipped: 0, results: [], claimed: 0, nextAttemptAt: null, job: activeJob };
    },
  });

  assert.ok(actions.includes("pause"), "stopping persists a paused job on the server");
  assert.equal(outcome.stopped, true);
  assert.equal(outcome.jobId, "job-stop");
});

test("transient HTTP failures retry with a bounded budget instead of looping forever", async () => {
  let steps = 0;
  let starts = 0;
  await assert.rejects(
    () =>
      runResearchBatch({
        chunks: [["l1"]],
        campaignId: "camp-1",
        control: {},
        wait: async () => undefined,
        jobPost: async (body) => {
          const action = String(body.action ?? "");
          if (action === "start") {
            starts += 1;
            return {
              created: true,
              job: {
                jobId: "job-err",
                campaignId: "camp-1",
                status: "queued",
                total: 1,
                done: 0,
                verified: 0,
                skipped: 0,
                failed: 0,
                cancelled: 0,
                pending: 1,
                percent: 0,
                terminal: false,
                canResume: false,
                lastError: null,
                updatedAt: new Date().toISOString(),
              },
            };
          }
          if (action === "step") {
            steps += 1;
            throw new Error("Service unavailable");
          }
          return { job: null };
        },
      }),
    /Service unavailable/,
  );
  assert.equal(starts, 1);
  assert.equal(steps, 8);
});

test("approval and send gates refuse held, blocked and incomplete messages", () => {
  assert.match(approvalGateRefusal({ gatekeeperStatus: "blocked", subject: "Hi", body: "Body" }) ?? "", /blocked/i);
  assert.match(approvalGateRefusal({ gatekeeperStatus: "held", subject: "Hi", body: "Body" }) ?? "", /held for review/i);
  assert.match(approvalGateRefusal({ gatekeeperStatus: "passed", subject: "", body: "Body" }) ?? "", /no subject/i);
  assert.match(approvalGateRefusal({ gatekeeperStatus: "passed", subject: "Hi", body: "   " }) ?? "", /empty body/i);
  assert.equal(approvalGateRefusal({ gatekeeperStatus: "passed", subject: "Hi", body: "Body" }), null);

  assert.match(sendGateRefusal({ gatekeeperStatus: "blocked", subject: "Hi", body: "Body" }) ?? "", /cannot be sent/i);
  assert.match(sendGateRefusal({ gatekeeperStatus: "held", subject: "Hi", body: "Body" }) ?? "", /cannot be sent/i);
  assert.match(
    sendGateRefusal({ gatekeeperStatus: "passed", subject: "Hi", body: "Body", alreadySent: true }) ?? "",
    /already sent/i,
  );
  assert.equal(sendGateRefusal({ gatekeeperStatus: "passed", subject: "Hi", body: "Body" }), null);
});

test("critical issues block and quality failures require review", () => {
  assert.deepEqual(
    criticalGatekeeperBlocks({ recipientEmail: "not-an-email", contactStatus: "new", subject: "Hi", body: "Body" }),
    ["Recipient email address is not valid."],
  );
  assert.ok(
    criticalGatekeeperBlocks({ recipientEmail: "a@b.co", contactStatus: "unsubscribed", subject: "", body: "" }).length >= 3,
  );
  assert.equal(gatekeeperVerdict({ blocks: ["Missing subject"], checksPassed: true }), "block");
  assert.equal(gatekeeperVerdict({ blocks: [], checksPassed: false }), "review");
  assert.equal(gatekeeperVerdict({ blocks: [], checksPassed: true }), "pass");
  assert.equal(gatekeeperVerdict({ blocks: [], checksPassed: true, missingProspect: true }), "block");
});

test("Gatekeeper inspection blocks missing/invalid recipients and flags review-needed copy", async () => {
  const store = new Map<string, Record<string, unknown>>();
  const leads = new Map<string, Record<string, unknown>>();
  const writes: { id: string; patch: Record<string, unknown> }[] = [];

  store.set("msg-blocked", {
    id: "msg-blocked",
    owner_id: "owner-gk",
    lead_id: "lead-no-email",
    subject: "",
    body: "",
    kind: "initial",
    status: "pending_approval",
  });
  store.set("msg-review", {
    id: "msg-review",
    owner_id: "owner-gk",
    lead_id: "lead-ok",
    subject: "Quick question about your clinic",
    body: "Hi Dana,\n\nI looked at your website and wanted to reach out about a quick idea.\n\nAlex",
    kind: "initial",
    status: "pending_approval",
  });
  leads.set("lead-no-email", {
    id: "lead-no-email",
    business: "No Email Church",
    email: "",
    status: "new",
    research: null,
  });
  leads.set("lead-ok", {
    id: "lead-ok",
    business: "Grace Church",
    email: "dana@gracechurch.org",
    contact_name: "Dana",
    website: "",
    status: "new",
    research: null,
  });

  __configureGatekeeperStoreForTests({
    loadMessages: async (_owner, ids) => ids.map((id) => store.get(id)).filter(Boolean) as Record<string, unknown>[],
    loadLeads: async (_owner, ids) => ids.map((id) => leads.get(id)).filter(Boolean) as Record<string, unknown>[],
    loadSettings: async () => ({ sender_name: "Alex", sender_company: "Apex Web" }),
    updateMessage: async (_owner, id, patch) => {
      writes.push({ id, patch });
      const row = store.get(id);
      if (!row) return null;
      Object.assign(row, patch);
      return row;
    },
    loadKnowledge: async () => ({ masterKnowledge: "", samples: "" }),
  });
  __configureGatekeeperAuditForTests(async () => ({ passed: true, reasons: [], estimatedTokens: 5 }));

  try {
    const result = await inspectGatekeeperBatch({
      ownerId: "owner-gk",
      messageIds: ["msg-blocked", "msg-review"],
      intent: "send",
    });
    assert.deepEqual(result.blocked.map((entry) => entry.messageId), ["msg-blocked"]);
    assert.equal(result.blocked[0]?.report.outcome, "block");
    assert.ok(result.blocked[0]?.report.reasons.length);
    assert.equal(store.get("msg-blocked")?.gatekeeper_status, "blocked");

    assert.equal(result.passed.length, 0);
    assert.deepEqual(result.held.map((entry) => entry.messageId), ["msg-review"]);
    assert.equal(result.held[0]?.report.outcome, "review");
    assert.equal(store.get("msg-review")?.gatekeeper_status, "held");
    assert.ok(writes.some((write) => write.id === "msg-review" && write.patch.gatekeeper_status === "held"));
  } finally {
    __configureGatekeeperStoreForTests(null);
    __configureGatekeeperAuditForTests(null);
  }
});

function testAdminKey(id: string, provider: AdminAiKeyRecord["provider"] = "google"): AdminAiKeyRecord {
  return {
    id,
    provider,
    label: id,
    encryptedKey: "enc",
    maskedKey: "***",
    enabled: true,
    models: [],
    rpmLimit: 15,
    rpdLimit: 1500,
    healthStatus: "healthy",
    cooldownUntil: null,
    cooldownStep: 0,
    lastError: null,
    lastCheckedAt: null,
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
  };
}

test("AI failure taxonomy separates billing, quota, auth, timeout and model output errors", () => {
  assert.equal(classifyAiFailure({ status: 401, authFailed: true }), "invalid_credentials");
  assert.equal(classifyAiFailure({ status: 402, message: "Payment required" }), "billing_restricted");
  assert.equal(
    classifyAiFailure({ status: 429, message: "Quota exceeded for per day limit", quotaExhausted: true }),
    "quota_exhausted",
  );
  assert.equal(classifyAiFailure({ status: 429, message: "Too many requests" }), "rate_limited");
  assert.equal(classifyAiFailure({ status: 504, message: "Request timed out" }), "timeout");
  assert.equal(
    classifyAiFailure({ status: 502, message: "Could not parse JSON response" }),
    "invalid_model_response",
  );
  assert.equal(classifyAiFailure({ status: 400, message: "tools not supported" }), "unsupported_capability");
  assert.equal(classifyAiFailure({ status: 503, message: "upstream unavailable" }), "provider_unavailable");
  assert.equal(classifyProbeError("402 insufficient credits"), "billing_restricted");
});

test("provider health keeps billing and quota blocks across cooldown expiry, manual reset clears only temporary limits", () => {
  clearRouterStateForTests();
  try {
    const key = testAdminKey("adm_health_test");
    const now = Date.parse("2026-12-18T00:00:00.000Z");

    // Temporary server failure benches only the model pair; key stays healthy.
    const transient = recordCandidateFailure(
      key,
      "model-a",
      new GatewayProviderError("503 upstream", { status: 503, retryable: true }),
      now,
    );
    assert.equal(transient.healthStatus, "healthy");
    assert.equal(isCandidateCoolingDown(key, "model-a", now), true);
    // A manual reset clears the pair cooldown immediately.
    assert.ok(clearKeyModelCooldowns(key.id) >= 1);
    assert.equal(isCandidateCoolingDown(key, "model-a", now), false);

    // Daily quota exhaustion is a distinct state and does not auto-clear early.
    const quota = recordCandidateFailure(
      key,
      "model-b",
      new GatewayProviderError("429 per day quota exceeded", {
        status: 429,
        rateLimited: true,
        dailyQuotaExhausted: true,
      }),
      now,
    );
    assert.equal(quota.healthStatus, "quota_exhausted");
    recoverExpiredCooldowns([key], now + 60_000);
    assert.equal(key.healthStatus, "quota_exhausted");
    // After the reset window it recovers automatically.
    recoverExpiredCooldowns([key], now + 25 * 60 * 60_000);
    assert.equal(key.healthStatus, "healthy");

    // Billing block never auto-recovers.
    recordCandidateFailure(
      key,
      "model-c",
      new GatewayProviderError("402 insufficient credits", { status: 402, creditsExhausted: true }),
      now,
    );
    assert.equal(key.healthStatus, "billing_blocked");
    recoverExpiredCooldowns([key], now + 365 * 24 * 60 * 60_000);
    assert.equal(key.healthStatus, "billing_blocked");
    assert.equal(isCandidateCoolingDown(key, "model-c", now + 365 * 24 * 60 * 60_000), true);
  } finally {
    clearRouterStateForTests();
  }
});
