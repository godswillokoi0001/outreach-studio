"use client";

import { authedPost } from "./client";
import { invalidateDataCache } from "./db-client";
import type { FixAndRerunItemReceipt } from "./fix-and-rerun-server";
import type { PromoteResponse } from "./promote-server";
import { runBatchUntilDone, type StopRef } from "./resilience/client-runner";
import { MAX_PROCESS_ATTEMPTS } from "./resilience/policy";

export interface ScheduleApprovedLiveState {
  total: number;
  settled: number;
  currentIndex: number;
  currentId: string | null;
  currentBusiness: string | null;
  scheduledCount: number;
  alreadyFinalizedCount: number;
  retryingCount: number;
  retryAttempt: number | null;
  heldCount: number;
  cantBeFixedCount: number;
  receipts: FixAndRerunItemReceipt[];
  stopped: boolean;
  done: boolean;
}

export interface ScheduleApprovedOutcome {
  scheduledIds: string[];
  alreadyFinalizedIds: string[];
  heldItems: Array<{ id: string; reason: string; cantBeFixed?: boolean }>;
  nextAt: string | null;
  receipts: FixAndRerunItemReceipt[];
  stopped: boolean;
  summary: string;
}

/**
 * Autonomous 1-by-1 "Auto-fix until pass, then schedule" runner for the
 * Approved tab and Confirm Schedule dialog.
 *
 * Replaces passive Gatekeeper holds that used to stop with
 * "N emails are held on the Approved tab with an exact reason":
 * every item runs through `POST /api/emails/resolve-and-promote` (`targetStatus: "scheduled"`)
 * up to 8 attempts via `runBatchUntilDone`, updating live counts/badges after each email.
 */
export async function scheduleApprovedWithAutoFix(input: {
  messageIds: string[];
  businessById?: Record<string, string>;
  stopRef?: StopRef;
  onLiveState?: (state: ScheduleApprovedLiveState) => void;
}): Promise<ScheduleApprovedOutcome> {
  const unique = Array.from(new Set(input.messageIds.map((id) => id.trim()).filter(Boolean)));
  const total = unique.length;
  const scheduledIds: string[] = [];
  const alreadyFinalizedIds: string[] = [];
  const heldItems: ScheduleApprovedOutcome["heldItems"] = [];
  const receipts: FixAndRerunItemReceipt[] = [];
  const draftById = new Map<string, { subject?: string; body?: string }>();
  const retryingSet = new Set<string>();
  let currentRetryAttempt: number | null = null;
  let earliestAt: string | null = null;
  let cantBeFixedCount = 0;

  const emit = (extra: { currentId?: string | null; settled?: number; stopped?: boolean; done?: boolean }) => {
    const settled = extra.settled ?? receipts.length;
    const currentId = extra.currentId ?? null;
    input.onLiveState?.({
      total,
      settled,
      currentIndex: Math.min(total, settled + (extra.done ? 0 : 1)),
      currentId,
      currentBusiness: (currentId && input.businessById?.[currentId]) || (currentId ? "prospect" : null),
      scheduledCount: scheduledIds.length + alreadyFinalizedIds.length,
      alreadyFinalizedCount: alreadyFinalizedIds.length,
      retryingCount: retryingSet.size,
      retryAttempt: currentRetryAttempt,
      heldCount: heldItems.length,
      cantBeFixedCount,
      receipts: [...receipts],
      stopped: Boolean(extra.stopped),
      done: Boolean(extra.done),
    });
  };

  if (total === 0) {
    emit({ settled: 0, done: true });
    return {
      scheduledIds,
      alreadyFinalizedIds,
      heldItems,
      nextAt: null,
      receipts,
      stopped: false,
      summary: "Nothing waiting to schedule.",
    };
  }

  let settled = 0;
  emit({ currentId: unique[0] ?? null, settled: 0, done: false });

  const batchResult = await runBatchUntilDone({
    items: unique,
    stopRef: input.stopRef,
    maxAttemptsPerItem: MAX_PROCESS_ATTEMPTS,
    attemptTimeoutMs: 55_000,
    staggerMs: 200,
    processItem: async ({ item: id, attempt, signal }) => {
      if (attempt > 1) {
        retryingSet.add(id);
        currentRetryAttempt = attempt;
        emit({ currentId: id, settled, done: false });
      }
      const cachedDraft = draftById.get(id);
      const res = await authedPost<PromoteResponse>(
        "/api/emails/resolve-and-promote",
        {
          items: [
            {
              messageId: id,
              ...(cachedDraft?.subject ? { subject: cachedDraft.subject } : {}),
              ...(cachedDraft?.body ? { body: cachedDraft.body } : {}),
            },
          ],
          targetStatus: "scheduled",
          attempt,
          maxAttempts: MAX_PROCESS_ATTEMPTS,
        },
        { attachWorkspace: true, retryTransient: false, signal },
      );

      retryingSet.delete(id);
      if (retryingSet.size === 0) currentRetryAttempt = null;

      if (res.promoted.length > 0) {
        for (const row of res.promoted) {
          if (!scheduledIds.includes(row.id)) scheduledIds.push(row.id);
          if (row.scheduledFor && (!earliestAt || row.scheduledFor < earliestAt)) {
            earliestAt = row.scheduledFor;
          }
          receipts.push({
            id: row.id,
            leadId: "",
            business: input.businessById?.[row.id] || "Prospect",
            outcome: "scheduled",
            recipientEmail: null,
            subject: row.subject,
            scheduledFor: row.scheduledFor ?? null,
            timeZone: row.timeZone ?? null,
            fixesApplied: [
              ...(attempt > 1 ? [`Auto-rewrote & fixed copy on attempt ${attempt}`] : ["Verified copy, greeting, subject & sign-off"]),
              "Passed 5-stage Send Protocol & queued in prime window",
            ],
          });
        }
        return { state: "completed" };
      }

      if (res.alreadyFinalizedIds.includes(id)) {
        if (!alreadyFinalizedIds.includes(id)) alreadyFinalizedIds.push(id);
        return { state: "already_finalized" };
      }

      const held = res.heldItems.find((entry) => entry.id === id);
      if (held) {
        heldItems.push({ id: held.id, reason: held.reason, cantBeFixed: held.cantBeFixed });
        if (held.cantBeFixed) cantBeFixedCount += 1;
        receipts.push({
          id: held.id,
          leadId: "",
          business: input.businessById?.[held.id] || "Prospect",
          outcome: held.cantBeFixed ? "cant_be_fixed" : "still_failed",
          recipientEmail: null,
          fixesApplied: [],
          cantBeFixed: held.cantBeFixed,
          reason: held.reason,
          recommendedAction: held.cantBeFixed
            ? "Delete this unfixable email from Held by Gatekeeper."
            : "Review & edit this draft on Held by Gatekeeper or delete it.",
        });
        return { state: "held_human_blocker", reason: held.reason };
      }

      const nextPass = res.needsAnotherPass.find((entry) => entry.id === id);
      if (nextPass) {
        draftById.set(id, { subject: nextPass.subject, body: nextPass.body });
        retryingSet.add(id);
        currentRetryAttempt = nextPass.nextAttempt;
        emit({ currentId: id, settled, done: false });
        return {
          retry: true,
          reason: nextPass.remainingReasons[0] ?? "Auto-rewriting copy to pass send protocol…",
          retryAfterMs: nextPass.retryDelayMs,
        };
      }

      return { state: "completed" };
    },
    onItemDone: (outcome) => {
      settled += 1;
      retryingSet.delete(outcome.item);
      if (retryingSet.size === 0) currentRetryAttempt = null;
      if (outcome.state === "failed_after_8_attempts") {
        const reason = outcome.reason ?? "Could not pass send protocol after 8 automatic attempts.";
        heldItems.push({ id: outcome.item, reason, cantBeFixed: false });
        receipts.push({
          id: outcome.item,
          leadId: "",
          business: input.businessById?.[outcome.item] || "Prospect",
          outcome: "still_failed",
          recipientEmail: null,
          fixesApplied: [],
          cantBeFixed: false,
          reason,
        });
      }
      const nextId = unique[settled] ?? null;
      emit({ currentId: nextId, settled, done: false });
    },
  });

  emit({ currentId: null, settled, stopped: batchResult.stopped, done: true });
  invalidateDataCache("messages");
  invalidateDataCache("leads");

  const parts: string[] = [];
  if (scheduledIds.length > 0) {
    parts.push(`${scheduledIds.length} auto-fixed & scheduled for prime window`);
  }
  if (alreadyFinalizedIds.length > 0) {
    parts.push(`${alreadyFinalizedIds.length} already scheduled`);
  }
  if (heldItems.length > 0) {
    parts.push(`${heldItems.length} could not pass (${heldItems[0]?.reason})`);
  }

  return {
    scheduledIds,
    alreadyFinalizedIds,
    heldItems,
    nextAt: earliestAt,
    receipts,
    stopped: batchResult.stopped,
    summary: parts.length > 0 ? parts.join(" · ") : "Nothing waiting to schedule.",
  };
}
