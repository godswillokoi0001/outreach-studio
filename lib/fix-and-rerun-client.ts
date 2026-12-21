"use client";

import { authedPost } from "./client";
import { invalidateDataCache } from "./db-client";
import type { FixAndRerunItemReceipt } from "./fix-and-rerun-server";
import { runBatchUntilDone, type StopRef } from "./resilience/client-runner";
import { MAX_PROCESS_ATTEMPTS } from "./resilience/policy";
import type { FailureCategory } from "./send-failure";

export interface FixAndRerunLiveState {
  total: number;
  settled: number;
  currentIndex: number;
  currentId: string | null;
  currentBusiness: string | null;
  sentNowCount: number;
  scheduledCount: number;
  approvedCount: number;
  retryingCount: number;
  retryAttempt: number | null;
  cantBeFixedCount: number;
  replacedCount: number;
  receipts: FixAndRerunItemReceipt[];
  stopped: boolean;
  done: boolean;
}

export interface FixAndRerunClientOutcome {
  sentNowIds: string[];
  scheduledIds: string[];
  approvedIds: string[];
  cantBeFixedIds: string[];
  replacedCount: number;
  stillFailedItems: Array<{
    id: string;
    failureCategory: FailureCategory;
    failureReason: string;
    recommendedAction: string;
    cantBeFixed?: boolean;
    cantBeFixedReason?: string;
  }>;
  receipts: FixAndRerunItemReceipt[];
  stopped: boolean;
  summary: string;
}

/**
 * Run smart "Fix & Re-run" strictly 1 item per HTTP request via
 * `runBatchUntilDone` (8-attempt queue-rotation retry budget, never aborting
 * the rest of the queue on a single 504 or HTML error page), emitting live
 * progress badges and full per-email fix receipts after every item.
 */
export async function runFixAndRerunFailed(input: {
  messageIds: string[];
  mode?: "send_or_schedule" | "approve_only";
  /** Optional display labels `{ [messageId]: businessName }` for live UI progress. */
  businessById?: Record<string, string>;
  onProgress?: (label: string) => void;
  onLiveState?: (state: FixAndRerunLiveState) => void;
  stopRef?: StopRef;
}): Promise<FixAndRerunClientOutcome> {
  const unique = Array.from(new Set(input.messageIds.map((id) => id.trim()).filter(Boolean)));
  const total = unique.length;
  const sentNowIds: string[] = [];
  const scheduledIds: string[] = [];
  const approvedIds: string[] = [];
  const cantBeFixedIds: string[] = [];
  let replacedCount = 0;
  const stillFailedItems: FixAndRerunClientOutcome["stillFailedItems"] = [];
  const receipts: FixAndRerunItemReceipt[] = [];
  const retryingSet = new Set<string>();
  let currentRetryAttempt: number | null = null;

  const emitState = (extra: {
    currentId?: string | null;
    settled?: number;
    stopped?: boolean;
    done?: boolean;
  }) => {
    const settled = extra.settled ?? receipts.length;
    const currentId = extra.currentId ?? null;
    const currentBusiness =
      (currentId && input.businessById?.[currentId]) || (currentId ? "prospect" : null);
    input.onLiveState?.({
      total,
      settled,
      currentIndex: Math.min(total, settled + (extra.done ? 0 : 1)),
      currentId,
      currentBusiness,
      sentNowCount: sentNowIds.length,
      scheduledCount: scheduledIds.length,
      approvedCount: approvedIds.length,
      retryingCount: retryingSet.size,
      retryAttempt: currentRetryAttempt,
      cantBeFixedCount: cantBeFixedIds.length,
      replacedCount,
      receipts: [...receipts],
      stopped: Boolean(extra.stopped),
      done: Boolean(extra.done),
    });
  };

  if (total === 0) {
    emitState({ settled: 0, done: true });
    return {
      sentNowIds,
      scheduledIds,
      approvedIds,
      cantBeFixedIds,
      replacedCount,
      stillFailedItems,
      receipts,
      stopped: false,
      summary: "No failed emails needed action.",
    };
  }

  let settled = 0;
  const firstId = unique[0] ?? null;
  const firstLabel = (firstId && input.businessById?.[firstId]) || "email";
  input.onProgress?.(
    total === 1
      ? `Fixing ${firstLabel}: verifying address & scheduling…`
      : `Fixing 1 of ${total} (${firstLabel})…`,
  );
  emitState({ currentId: firstId, settled: 0, done: false });

  const batchResult = await runBatchUntilDone({
    items: unique,
    stopRef: input.stopRef,
    maxAttemptsPerItem: MAX_PROCESS_ATTEMPTS,
    attemptTimeoutMs: 55_000,
    staggerMs: 250,
    processItem: async ({ item: id, attempt, signal }) => {
      if (attempt > 1) {
        retryingSet.add(id);
        currentRetryAttempt = attempt;
        const biz = input.businessById?.[id] || "email";
        input.onProgress?.(`Retrying ${biz} (Attempt ${attempt} of ${MAX_PROCESS_ATTEMPTS})…`);
        emitState({ currentId: id, settled, done: false });
      }
      const res = await authedPost<{
        sentNowIds?: string[];
        scheduledIds?: string[];
        approvedIds?: string[];
        cantBeFixedIds?: string[];
        needsRetryIds?: string[];
        retryReason?: string;
        replacedEmails?: unknown[];
        stillFailedItems?: FixAndRerunClientOutcome["stillFailedItems"];
        receipts?: FixAndRerunItemReceipt[];
      }>(
        "/api/emails/fix-and-rerun-failed",
        {
          messageIds: [id],
          attempt,
          maxAttempts: MAX_PROCESS_ATTEMPTS,
          ...(input.mode ? { mode: input.mode } : {}),
        },
        { attachWorkspace: true, retryTransient: false, signal, timeoutMs: 60_000 },
      );

      if (Array.isArray(res.needsRetryIds) && res.needsRetryIds.includes(id)) {
        retryingSet.add(id);
        currentRetryAttempt = Math.min(MAX_PROCESS_ATTEMPTS, attempt + 1);
        emitState({ currentId: id, settled, done: false });
        return {
          retry: true,
          reason: res.retryReason ?? "Auto-rewriting copy to pass send protocol…",
          retryAfterMs: 1_200,
        };
      }

      retryingSet.delete(id);
      if (retryingSet.size === 0) currentRetryAttempt = null;

      if (Array.isArray(res.sentNowIds)) sentNowIds.push(...res.sentNowIds);
      if (Array.isArray(res.scheduledIds)) scheduledIds.push(...res.scheduledIds);
      if (Array.isArray(res.approvedIds)) approvedIds.push(...res.approvedIds);
      if (Array.isArray(res.cantBeFixedIds)) cantBeFixedIds.push(...res.cantBeFixedIds);
      if (Array.isArray(res.replacedEmails)) replacedCount += res.replacedEmails.length;
      if (Array.isArray(res.stillFailedItems)) stillFailedItems.push(...res.stillFailedItems);
      if (Array.isArray(res.receipts)) receipts.push(...res.receipts);

      return { state: "completed" };
    },
    onProgress: (progress) => {
      if (progress.retrying > 0 && retryingSet.size === 0) {
        emitState({ currentId: unique[progress.done] ?? null, settled: progress.done, done: false });
      }
    },
    onItemDone: (outcome) => {
      settled += 1;
      retryingSet.delete(outcome.item);
      if (retryingSet.size === 0) currentRetryAttempt = null;
      if (outcome.state === "failed_after_8_attempts") {
        const reason = outcome.reason ?? "Fix & Re-run timed out after 8 automatic attempts.";
        cantBeFixedIds.push(outcome.item);
        stillFailedItems.push({
          id: outcome.item,
          failureCategory: "transient_send",
          failureReason: reason,
          recommendedAction: "Retry Fix & Re-run or delete this failed email.",
          cantBeFixed: true,
          cantBeFixedReason: reason,
        });
        receipts.push({
          id: outcome.item,
          leadId: "",
          business: input.businessById?.[outcome.item] || "Prospect",
          outcome: "cant_be_fixed",
          recipientEmail: null,
          fixesApplied: [],
          cantBeFixed: true,
          reason,
          recommendedAction: "Retry Fix & Re-run or delete this failed email.",
        });
      }
      const nextId = unique[settled] ?? null;
      const nextBiz = (nextId && input.businessById?.[nextId]) || "";
      input.onProgress?.(
        settled >= total
          ? `Finished ${total} of ${total} emails.`
          : `Fixing ${settled + 1} of ${total}${nextBiz ? ` (${nextBiz})` : ""}…`,
      );
      emitState({ currentId: nextId, settled, done: false });
    },
  });

  emitState({ currentId: null, settled, stopped: batchResult.stopped, done: true });
  invalidateDataCache("messages");
  invalidateDataCache("leads");

  const parts: string[] = [];
  if (sentNowIds.length > 0) parts.push(`${sentNowIds.length} sent now`);
  if (scheduledIds.length > 0) parts.push(`${scheduledIds.length} fixed & scheduled for prime window`);
  if (approvedIds.length > 0) parts.push(`${approvedIds.length} fixed & moved to Approved`);
  if (cantBeFixedIds.length > 0) parts.push(`${cantBeFixedIds.length} can't be fixed`);
  const retryableRemaining = stillFailedItems.filter((item) => !item.cantBeFixed);
  if (retryableRemaining.length > 0) {
    const first = retryableRemaining[0];
    const reasonTag =
      first?.failureCategory === "gmail_auth"
        ? "needs Google reconnect"
        : first?.failureCategory === "invalid_email" ||
            first?.failureCategory === "missing_email" ||
            first?.failureCategory === "unverifiable_recipient"
          ? "needs manual email"
          : "still needs attention";
    parts.push(`${retryableRemaining.length} ${reasonTag}`);
  }

  return {
    sentNowIds,
    scheduledIds,
    approvedIds,
    cantBeFixedIds,
    replacedCount,
    stillFailedItems,
    receipts,
    stopped: batchResult.stopped,
    summary: parts.length > 0 ? parts.join(" · ") : "No failed emails needed action.",
  };
}
