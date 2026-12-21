import assert from "node:assert/strict";
import test from "node:test";
import {
  AI_REQUEST_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  isRequestTimeout,
  requestDeadline,
  resolveRequestTimeoutMs,
} from "./request-timeout";
import {
  countToastTone,
  deleteConfirmationMessage,
  drawerActionGate,
  isHeldReviewRow,
  researchBlocksSend,
} from "./review-queue";
import {
  countRewriteStudioItems,
  deriveStudioRowState,
  pruneGhostSelections,
} from "./email-rewrite";
import { shouldRetryAgentTool } from "./agent-meta";

test("default request timeout: 20s ordinary, 90s AI, explicit wins, null opts out", () => {
  assert.equal(resolveRequestTimeoutMs("/api/data?table=messages"), DEFAULT_REQUEST_TIMEOUT_MS);
  assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 20_000);
  assert.equal(resolveRequestTimeoutMs("/api/ai/review-rewrite/action"), AI_REQUEST_TIMEOUT_MS);
  assert.equal(AI_REQUEST_TIMEOUT_MS, 55_000);
  assert.equal(resolveRequestTimeoutMs("/api/gatekeeper/inspect-batch", 60_000), 60_000);
  assert.equal(resolveRequestTimeoutMs("/api/ai/chat", 75_000), 75_000);
  assert.equal(resolveRequestTimeoutMs("/api/data", null), null);
  assert.equal(resolveRequestTimeoutMs("/api/data", 0), DEFAULT_REQUEST_TIMEOUT_MS);
});

test("request deadline distinguishes timeout abort from caller abort", async () => {
  const timed = requestDeadline("/api/data", 5);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(timed.signal?.aborted, true);
  assert.equal(isRequestTimeout(timed.deadline), true);

  const caller = new AbortController();
  const combined = requestDeadline("/api/data", 60_000, caller.signal);
  caller.abort();
  assert.equal(combined.signal?.aborted, true);
  assert.equal(isRequestTimeout(combined.deadline, caller.signal), false);
});

test("held excludes sent, sending and scheduled rows", () => {
  assert.equal(isHeldReviewRow({ status: "pending_approval", gatekeeper_status: "held" }), true);
  assert.equal(isHeldReviewRow({ status: "approved", gatekeeper_status: "blocked" }), true);
  assert.equal(isHeldReviewRow({ status: "sent", gatekeeper_status: "held" }), false);
  assert.equal(isHeldReviewRow({ status: "sending", gatekeeper_status: "blocked" }), false);
  assert.equal(isHeldReviewRow({ status: "scheduled", gatekeeper_status: "held" }), false);
  assert.equal(isHeldReviewRow({ status: "pending_approval", gatekeeper_status: "passed" }), false);
  assert.equal(isHeldReviewRow({ status: "pending_approval", gatekeeper_status: null }), false);
});

test("drawer gate: sent/scheduled/blocked are read-only, actions follow status", () => {
  const sent = drawerActionGate({ status: "sent", gatekeeper_status: "passed" });
  assert.equal(sent.readOnly, true);
  assert.equal(sent.canApprove, false);
  assert.equal(sent.canSend, false);
  assert.equal(sent.canRewrite, false);
  assert.equal(sent.canDelete, false);

  const scheduled = drawerActionGate({ status: "scheduled", gatekeeper_status: "passed" });
  assert.equal(scheduled.readOnly, true);
  assert.equal(scheduled.canEdit, false);
  assert.equal(scheduled.canCancelSchedule, true);
  assert.equal(scheduled.canSchedule, true);
  assert.equal(scheduled.canSendScheduledNow, true);
  assert.equal(scheduled.canSend, false);
  assert.equal(scheduled.canDelete, false);

  const blocked = drawerActionGate({ status: "pending_approval", gatekeeper_status: "blocked" });
  assert.equal(blocked.readOnly, true);
  assert.equal(blocked.canApprove, false);
  assert.equal(blocked.canSend, false);
  assert.equal(blocked.canSchedule, false);
  assert.equal(blocked.canDelete, true);

  const held = drawerActionGate({ status: "pending_approval", gatekeeper_status: "held" });
  assert.equal(held.readOnly, false);
  assert.equal(held.canApprove, true); // approving re-checks; only a pass proceeds
  assert.equal(held.canSend, false);

  const approved = drawerActionGate({ status: "approved", gatekeeper_status: "passed" });
  assert.equal(approved.canSend, true);
  assert.equal(approved.canSchedule, true);
  assert.equal(approved.canApprove, false);
  assert.equal(approved.canMoveBack, true);
});

test("delete confirmation discloses possible lead deletion only when it applies", () => {
  const plain = deleteConfirmationMessage({ count: 1 });
  assert.match(plain, /prospect stays in Leads/);
  const withLead = deleteConfirmationMessage({ count: 1, deleteUncontactableLead: true });
  assert.match(withLead, /may also be deleted from Leads/);
  assert.doesNotMatch(withLead, /prospect stays in Leads/);
  const bulk = deleteConfirmationMessage({ count: 3, deleteUncontactableLead: true });
  assert.match(bulk, /Prospects with no usable contact/);
});

test("zero counts are never a success toast", () => {
  assert.equal(countToastTone(0), "info");
  assert.equal(countToastTone(-1), "info");
  assert.equal(countToastTone(1), "success");
});

test("studio ready/blocked single derivation", () => {
  assert.deepEqual(
    deriveStudioRowState({ status: "rewritten", gatekeeperStatus: "passed" }),
    { blocker: null, blocked: false, ready: true, actionable: true },
  );
  const held = deriveStudioRowState({
    status: "rewritten",
    gatekeeperStatus: "held",
    gatekeeperReason: "Name not verified",
  });
  assert.equal(held.blocked, true);
  assert.equal(held.ready, false);
  assert.equal(held.actionable, false);
  assert.equal(held.blocker, "Name not verified");

  const contact = deriveStudioRowState({
    status: "rewritten",
    contactBlocker: "Contact is disqualified",
  });
  assert.equal(contact.blocked, true);
  assert.equal(contact.ready, false);

  const promoted = deriveStudioRowState({ status: "rewritten", promoteHold: "Held: fix greeting" });
  assert.equal(promoted.blocked, true);
  assert.equal(promoted.ready, false);

  const acceptedBlocked = deriveStudioRowState({
    status: "accepted",
    contactBlocker: "Missing email address",
  });
  assert.equal(acceptedBlocked.actionable, false);

  const counts = countRewriteStudioItems([
    { status: "rewritten", gatekeeperStatus: "passed" },
    { status: "rewritten", gatekeeperStatus: "held", gatekeeperReason: "x" },
    { status: "rewritten", contactBlocker: "y" },
    { status: "pending" },
  ]);
  assert.equal(counts.ready, 1);
  assert.equal(counts.blocked, 2);
  assert.equal(counts.pending, 1);
  assert.equal(counts.total, 4);
});

test("ghost selections are pruned to existing rows", () => {
  assert.deepEqual(pruneGhostSelections(["a", "ghost", "b"], ["a", "b"]), ["a", "b"]);
  assert.deepEqual(pruneGhostSelections(["ghost"], []), []);
  assert.deepEqual(pruneGhostSelections([], ["a"]), []);
});

test("agent never auto-retries mutating or unknown tools", () => {
  assert.equal(shouldRetryAgentTool("list_leads"), true);
  assert.equal(shouldRetryAgentTool("get_workspace_summary"), true);
  assert.equal(shouldRetryAgentTool("navigate_to_page"), true);
  assert.equal(shouldRetryAgentTool("send_approved_emails"), false);
  assert.equal(shouldRetryAgentTool("delete_lead"), false);
  assert.equal(shouldRetryAgentTool("add_lead"), false);
  assert.equal(shouldRetryAgentTool("approve_all_messages"), false);
  assert.equal(shouldRetryAgentTool("bulk_update_email_status"), false);
  assert.equal(shouldRetryAgentTool("some_future_tool"), false);
});

test("research-incomplete rows cannot send or schedule, same as approve", () => {
  const approvedIncomplete = drawerActionGate({
    status: "approved", gatekeeper_status: "passed", research_ok: false, lead_status: "qualified",
  });
  assert.equal(approvedIncomplete.canSend, false);
  assert.equal(approvedIncomplete.canSchedule, false);
  assert.equal(approvedIncomplete.canEdit, true); // still fixable, not read-only

  const scheduledIncomplete = drawerActionGate({
    status: "scheduled", gatekeeper_status: "passed", research_ok: true, lead_status: "needs_research",
  });
  assert.equal(scheduledIncomplete.canSendScheduledNow, false);
  assert.equal(scheduledIncomplete.canCancelSchedule, true);

  const pendingIncomplete = drawerActionGate({
    status: "pending_approval", gatekeeper_status: "passed", research_ok: false,
  });
  assert.equal(pendingIncomplete.canApprove, false);
  assert.equal(pendingIncomplete.canSend, false);

  const ready = drawerActionGate({
    status: "approved", gatekeeper_status: "passed", research_ok: true, lead_status: "qualified",
  });
  assert.equal(ready.canSend, true);
  assert.equal(researchBlocksSend({ research_ok: true, lead_status: "qualified" }), false);
  assert.equal(researchBlocksSend({ lead_status: "disqualified" }), true);
});
