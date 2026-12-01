"use client";

import { authedPost } from "./client";
import { invalidateDataCache } from "./db-client";
import { runBatchUntilDone, type StopRef } from "./resilience/client-runner";
import { MAX_PROCESS_ATTEMPTS } from "./resilience/policy";
import type { FailureCategory } from "./send-failure";

export interface FixAndRerunClientOutcome {
  sentNowIds: string[];
  scheduledIds: string[];
  replacedCount: number;
  stillFailedItems: Array<{
    id: string;
    failureCategory: FailureCategory;
    failureReason: string;
    recommendedAction: string;
  }>;
  summary: string;
}

/**
 * Run smart "Fix & Re-run" strictly 1 item per HTTP request via
 * `runBatchUntilDone` (8-attempt queue-rotation retry budget, never aborting
 * the rest of the queue on a single 504 or HTML error page).
 */
export async function runFixAndRerunFailed(input: {
  messageIds: string[];
  onProgress?: (label: string) => void;
  stopRef?: StopRef;
}): Promise<FixAndRerunClientOutcome> {
  const unique = Array.from(new Set(input.messageIds.map((id) => id.trim()).filter(Boolean)));
  const total = unique.length;
  const sentNowIds: string[] = [];
  const scheduledIds: string[] = [];
  let replacedCount = 0;
  const stillFailedItems: FixAndRerunClientOutcome["stillFailedItems"] = [];

  if (total === 0) {
    return {
      sentNowIds,
      scheduledIds,
      replacedCount,
      stillFailedItems,
      summary: "No failed emails needed action.",
    };
  }

  let settled = 0;
  input.onProgress?.(
    total === 1
      ? "Fixing email: verifying address & scheduling…"
      : `Fixing 1 of ${total}: finding valid email & scheduling…`,
  );

  const batchResult = await runBatchUntilDone({
    items: unique,
    stopRef: input.stopRef,
    maxAttemptsPerItem: MAX_PROCESS_ATTEMPTS,
    attemptTimeoutMs: 55_000,
    staggerMs: 250,
    processItem: async ({ item: id, signal }) => {
      const res = await authedPost<{
        sentNowIds?: string[];
        scheduledIds?: string[];
        replacedEmails?: unknown[];
        stillFailedItems?: FixAndRerunClientOutcome["stillFailedItems"];
      }>(
        "/api/emails/fix-and-rerun-failed",
        { messageIds: [id] },
        { attachWorkspace: true, retryTransient: false, signal },
      );

      if (Array.isArray(res.sentNowIds)) sentNowIds.push(...res.sentNowIds);
      if (Array.isArray(res.scheduledIds)) scheduledIds.push(...res.scheduledIds);
      if (Array.isArray(res.replacedEmails)) replacedCount += res.replacedEmails.length;
      if (Array.isArray(res.stillFailedItems)) stillFailedItems.push(...res.stillFailedItems);

      return { state: "completed" };
    },
    onItemDone: (outcome) => {
      settled += 1;
      if (outcome.state === "failed_after_8_attempts") {
        stillFailedItems.push({
          id: outcome.item,
          failureCategory: "transient_send",
          failureReason: outcome.reason ?? "Fix & Re-run timed out after 8 automatic attempts.",
          recommendedAction: "Retry Fix & Re-run or inspect the recipient details.",
        });
      }
      input.onProgress?.(
        total === 1
          ? "Finished fixing email."
          : `Fixed ${settled} of ${total}: finding valid email & scheduling…`,
      );
    },
  });

  void batchResult;
  invalidateDataCache("messages");
  invalidateDataCache("leads");

  const parts: string[] = [];
  if (sentNowIds.length > 0) parts.push(`${sentNowIds.length} sent now`);
  if (scheduledIds.length > 0) parts.push(`${scheduledIds.length} fixed & scheduled for prime window`);
  if (stillFailedItems.length > 0) {
    const first = stillFailedItems[0];
    const reasonTag =
      first?.failureCategory === "gmail_auth"
        ? "needs Google reconnect"
        : first?.failureCategory === "invalid_email"
          ? "needs manual email"
          : "still needs attention";
    parts.push(`${stillFailedItems.length} ${reasonTag}`);
  }

  return {
    sentNowIds,
    scheduledIds,
    replacedCount,
    stillFailedItems,
    summary: parts.length > 0 ? parts.join(" · ") : "No failed emails needed action.",
  };
}
