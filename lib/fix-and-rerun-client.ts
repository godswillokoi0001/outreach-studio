"use client";

import { authedPost } from "./client";
import { invalidateDataCache } from "./db-client";
import { runWithAutoRetry } from "./resilience/client-runner";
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

const CHUNK_SIZE = 3;

/**
 * Run smart "Fix & Re-run" across 1 or N failed emails in chunks of 3 with the
 * shared 8-attempt resilience runner and live progress updates.
 */
export async function runFixAndRerunFailed(input: {
  messageIds: string[];
  onProgress?: (label: string) => void;
}): Promise<FixAndRerunClientOutcome> {
  const unique = Array.from(new Set(input.messageIds.map((id) => id.trim()).filter(Boolean)));
  const total = unique.length;
  const sentNowIds: string[] = [];
  const scheduledIds: string[] = [];
  let replacedCount = 0;
  const stillFailedItems: FixAndRerunClientOutcome["stillFailedItems"] = [];

  for (let start = 0; start < unique.length; start += CHUNK_SIZE) {
    const chunk = unique.slice(start, start + CHUNK_SIZE);
    const doneCount = Math.min(total, start + chunk.length);
    input.onProgress?.(
      total === 1
        ? "Fixing email: verifying address & scheduling…"
        : `Fixing ${doneCount} of ${total}: finding valid email & scheduling…`,
    );

    const res = await runWithAutoRetry({
      label: "Fix & Re-run Failed",
      execute: () =>
        authedPost<{
          sentNowIds?: string[];
          scheduledIds?: string[];
          replacedEmails?: unknown[];
          stillFailedItems?: FixAndRerunClientOutcome["stillFailedItems"];
        }>(
          "/api/emails/fix-and-rerun-failed",
          { messageIds: chunk },
          { attachWorkspace: true, retryTransient: false },
        ),
    });

    if (Array.isArray(res.sentNowIds)) sentNowIds.push(...res.sentNowIds);
    if (Array.isArray(res.scheduledIds)) scheduledIds.push(...res.scheduledIds);
    if (Array.isArray(res.replacedEmails)) replacedCount += res.replacedEmails.length;
    if (Array.isArray(res.stillFailedItems)) stillFailedItems.push(...res.stillFailedItems);
  }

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
