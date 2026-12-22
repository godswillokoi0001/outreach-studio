"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CalendarClock,
  Check,
  ChevronDown,
  Edit3,
  History,
  Loader2,
  Pencil,
  Play,
  RotateCcw,
  ShieldCheck,
  Square,
  PenLine,
  X,
} from "lucide-react";
import type { BackgroundJobRecord } from "@/lib/background-jobs";
import { authedGet, authedPost, errorMessage } from "@/lib/client";
import { runAutoHealingRewrite, type AutoHealingStatus } from "@/lib/resilient-rewrite";
import { runBatchUntilDone } from "@/lib/resilience/client-runner";
import { MAX_PROCESS_ATTEMPTS } from "@/lib/resilience/policy";
import { runStudioQueue, studioProspectLabel } from "@/lib/studio-queue";
import { createLatestRequestGuard } from "@/lib/latest-request";
import {
  countRewriteStudioItems,
  deriveStudioRowState,
  pruneGhostSelections,
  type ApprovedRewriteMessage,
  type EmailRewriteItem,
  type EmailRewriteWorkspaceState,
  type RewriteItemStatus,
  type RewriteProofReceipt,
  type RewriteScope,
} from "@/lib/email-rewrite";
import { Badge, Banner, Modal } from "./ui";
import { ResilientProgressBanner } from "./ui/ResilientProgressBanner";
import { MoreActionsMenu } from "./ui/PageActionBar";
import { useConfirm, useToast } from "./Feedback";

interface EmailRewriteWorkspaceProps {
  selectedIds: string[];
  preflightTrigger?: {
    scope: RewriteScope;
    selectedIds?: string[];
    campaignBatch?: boolean;
    nonce: number;
  } | null;
  /** /review's "rewrite next N" ids, so the first batch needs no extra request. */
  nextBatchIds?: string[];
  onAcceptedChanges: () => Promise<void> | void;
  /**
   * Called with the rows the server verified as saved AND approved/scheduled,
   * so the parent can merge them into its own state and re-fetch immediately.
   */
  onApprovedMessages?: (messages: ApprovedRewriteMessage[]) => Promise<void> | void;
  /** Live count of drafts waiting in the Studio, for /review's badge. */
  onQueueCountChange?: (count: number) => void;
  /** Keeps the parent from closing the Studio while an automatic repair run is active. */
  onBusyChange?: (busy: boolean) => void;
  /** Navigates back to /review filtered on Held by Gatekeeper. */
  onOpenHeldByGatekeeper?: () => void;
}

type StatusFilter = "all" | "ready" | "pending" | "retry" | "blocked" | "saved" | "skipped";

interface ActionResponse {
  workspace: EmailRewriteWorkspaceState;
  targetIds?: string[];
  updatedCount?: number;
  outcome?: "ready" | "skipped" | "held_by_gatekeeper" | "auto_deleted";
  heldReason?: string | null;
  ok?: boolean;
  approvedIds?: string[];
  approvedCount?: number;
  skippedIds?: string[];
  skipped?: Array<{ id: string; reason: string }>;
  updatedMessages?: ApprovedRewriteMessage[];
  scheduledIds?: string[];
  scheduled?: Array<{ id: string; scheduledFor: string | null; timeZone: string | null; reason: string | null }>;
  held?: Array<{ id: string; reasons: string[] }>;
  uncheckedIds?: string[];
  info?: string;
  /** Rows this call genuinely saved or scheduled. */
  updatedIds?: string[];
  /** Verified sent/scheduled/sending rows the server already pruned from Studio. */
  alreadyFinalizedIds?: string[];
  /** Unsent rows deliberately left untouched. */
  remainingIds?: string[];
  message?: string;
}

interface PromoteApiResponse {
  ok: boolean;
  targetStatus: "approved" | "scheduled";
  promotedIds: string[];
  promoted: Array<{
    id: string;
    status: "approved" | "scheduled";
    subject: string;
    body: string;
    approvedAt: string | null;
    scheduledFor?: string | null;
    timeZone?: string | null;
  }>;
  alreadyFinalizedIds: string[];
  needsAnotherPass: Array<{
    id: string;
    nextAttempt: number;
    remainingReasons: string[];
    retryDelayMs: number;
    subject: string;
    body: string;
  }>;
  heldItems: Array<{ id: string; reason: string; subject?: string; body?: string }>;
  workspace: EmailRewriteWorkspaceState;
  message: string;
}

interface StudioRow extends EmailRewriteItem {
  label: string;
  effectiveStatus: RewriteItemStatus;
  failureReason?: string;
  /** Single ready/blocked derivation (see deriveStudioRowState). */
  blocker: string | null;
  blocked: boolean;
  ready: boolean;
  actionable: boolean;
}

const BATCH_SIZES = [10, 25] as const;

function scheduleLabelFor(entry: { scheduledFor: string | null; timeZone: string | null }): string {
  if (!entry.scheduledFor) return "scheduled";
  const when = new Date(entry.scheduledFor);
  const label = Number.isNaN(when.getTime())
    ? entry.scheduledFor
    : when.toLocaleString(undefined, {
        weekday: "short",
        hour: "numeric",
        minute: "2-digit",
      });
  return entry.timeZone ? `${label} ${entry.timeZone}` : label;
}

export function EmailRewriteWorkspace({
  selectedIds,
  preflightTrigger,
  nextBatchIds,
  onAcceptedChanges,
  onApprovedMessages,
  onQueueCountChange,
  onBusyChange,
}: EmailRewriteWorkspaceProps) {
  const toast = useToast();
  const confirmDialog = useConfirm();

  const [workspace, setWorkspace] = useState<EmailRewriteWorkspaceState | null>(null);
  const [job, setJob] = useState<BackgroundJobRecord | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  /** Rows ticked for the bulk "Remove Selected" action (workspace only). */
  const [selectedQueueIds, setSelectedQueueIds] = useState<string[]>([]);
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  const [compareOriginal, setCompareOriginal] = useState(false);
  const [noticesOpen, setNoticesOpen] = useState(false);
  const [editingRequested, setEditing] = useState(false);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const editClosedNoticeForRef = useRef<string | null>(null);
  const [editSubject, setEditSubject] = useState("");
  const [editBody, setEditBody] = useState("");
  const [regenOpen, setRegenOpen] = useState(false);
  const [regenInstruction, setRegenInstruction] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [batchInstruction, setBatchInstruction] = useState("");
  /** Items this browser saw fail in the queue, so the badge & 1-line reason survive a re-render. */
  const [itemFailures, setItemFailures] = useState<
    Record<string, { reason: string; isSystemError: boolean }>
  >({});
  /** Gatekeeper hold reasons, keyed by message id (saved + approved, not scheduled). */
  const [holds, setHolds] = useState<Record<string, string[]>>({});
  const [queue, setQueue] = useState<{ index: number; total: number; messageId: string | null; label: string } | null>(
    null,
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Initial load failed: show a retry state, never "Nothing queued". */
  const [loadFailed, setLoadFailed] = useState(false);
  /** Calm live progress for the autonomous fix-until-pass loop. */
  const [promotion, setPromotion] = useState<{
    remaining: number;
    pass: number;
    maxAttempts: number;
    moved: number;
    target: "approved" | "scheduled";
  } | null>(null);
  /** One specific human blocker per email that could not be saved. */
  const [promoteHolds, setPromoteHolds] = useState<Record<string, string>>({});
  // Self-healing status. While a transient hiccup is being retried the editor
  // keeps the visible draft and shows this calm line instead of an error.
  const [healing, setHealing] = useState<AutoHealingStatus | null>(null);
  const healingAbortRef = useRef<AbortController | null>(null);
  /**
   * The queue is owned by refs, not by React state. A re-render (or a state
   * update after any single item) can never cancel the run; only Stop or an
   * unmounted drawer can.
   */
  const activeRunIdRef = useRef(0);
  const stopRequestedRef = useRef(false);
  /** The promotion loop is ref-driven too: rows moving to Approved must not cancel it. */
  const activePromoteRunIdRef = useRef(0);
  const promoteStopRef = useRef(false);

  const cancelHealing = useCallback(() => {
    healingAbortRef.current?.abort();
    setHealing(null);
  }, []);

  const loadGuard = useRef(createLatestRequestGuard());
  const loadState = useCallback(async () => {
    const token = loadGuard.current.begin();
    try {
      const res = await authedGet<{
        job: BackgroundJobRecord | null;
        workspace: EmailRewriteWorkspaceState;
      }>("/api/ai/review-rewrite");
      if (!loadGuard.current.isCurrent(token)) return;
      setJob(res.job);
      setWorkspace(res.workspace);
      setLoadFailed(false);
      setError(null);
    } catch (err) {
      if (!loadGuard.current.isCurrent(token)) return;
      setLoadFailed(true);
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => void loadState(), 0);
    return () => window.clearTimeout(t);
  }, [loadState]);

  // Closing the drawer is the only other way to stop the queue.
  useEffect(
    () => () => {
      stopRequestedRef.current = true;
      activeRunIdRef.current += 1;
      promoteStopRef.current = true;
      activePromoteRunIdRef.current += 1;
    },
    [],
  );

  // Poll cleanly while a server job is running/queued (survives tab switches)
  useEffect(() => {
    if (!job || (job.status !== "running" && job.status !== "queued")) return;
    const t = window.setInterval(() => {
      void loadState();
    }, 2500);
    return () => window.clearInterval(t);
  }, [job, loadState]);

  // Announce a server job's terminal state exactly as recorded: a batch
  // where items failed is never toasted as a clean success.
  const prevJobStatusRef = useRef<string | null>(null);
  useEffect(() => {
    if (!job) return;
    const prev = prevJobStatusRef.current;
    prevJobStatusRef.current = `${job.id}:${job.status}`;
    if (!prev || !prev.startsWith(`${job.id}:`)) return;
    const wasActive = prev.endsWith(":running") || prev.endsWith(":queued");
    if (!wasActive) return;
    if (job.status === "succeeded") {
      toast.success("Rewriting finished", job.currentStep || "Every rewrite is ready.");
    } else if (job.status === "completed_with_errors") {
      toast.info("Rewriting finished with some failures", job.errorMessage || job.currentStep);
    } else if (job.status === "failed") {
      toast.info("Rewriting failed", job.errorMessage || "No emails were rewritten. Try again when ready.");
    }
  }, [job, toast]);

  const rows: StudioRow[] = useMemo(() => {
    const raw = Object.values(workspace?.itemsByMessageId ?? {});
    raw.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return raw.map((item) => {
      const localFailure = itemFailures[item.messageId];
      const settled =
        item.status === "rewritten" ||
        item.status === "accepted" ||
        item.status === "skipped" ||
        item.status === "held_by_gatekeeper";
      const effectiveStatus: RewriteItemStatus =
        localFailure && !settled
          ? localFailure.isSystemError
            ? "system_retry"
            : "failed"
          : item.status;
      const state = deriveStudioRowState({
        status: effectiveStatus,
        contactBlocker: item.contactBlocker,
        gatekeeperStatus: item.gatekeeperStatus,
        gatekeeperReason: item.gatekeeperReason,
        promoteHold: promoteHolds[item.messageId] ?? null,
      });
      return {
        ...item,
        label: studioProspectLabel({
          business: item.business,
          email: item.leadEmail,
        }),
        effectiveStatus,
        failureReason: localFailure && !settled ? localFailure.reason : item.statusReason,
        blocker: state.blocker,
        blocked: state.blocked,
        ready: state.ready,
        actionable: state.actionable,
      };
    });
  }, [workspace, itemFailures, promoteHolds]);

  // Keep /review's direct-entry badge in step with what is actually queued.
  useEffect(() => {
    if (workspace === null) return;
    onQueueCountChange?.(rows.length);
  }, [rows.length, onQueueCountChange, workspace]);

  const counts = useMemo(
    () =>
      countRewriteStudioItems(
        rows.map((row) => ({
          status: row.effectiveStatus,
          contactBlocker: row.contactBlocker,
          gatekeeperStatus: row.gatekeeperStatus,
          gatekeeperReason: row.gatekeeperReason,
          promoteHold: promoteHolds[row.messageId] ?? null,
        })),
      ),
    [rows, promoteHolds],
  );

  const filteredRows = useMemo(() => {
    if (statusFilter === "all") return rows;
    if (statusFilter === "blocked") return rows.filter((r) => r.blocked);
    if (statusFilter === "ready") return rows.filter((r) => r.ready);
    if (statusFilter === "pending")
      return rows.filter((r) => r.effectiveStatus === "pending" && !r.blocked);
    if (statusFilter === "saved")
      return rows.filter((r) => r.effectiveStatus === "accepted" && !r.blocked);
    if (statusFilter === "skipped")
      return rows.filter((r) => r.effectiveStatus === "skipped" && !r.blocked);
    return rows.filter(
      (r) =>
        !r.blocked &&
        (r.effectiveStatus === "system_retry" ||
          r.effectiveStatus === "failed" ||
          r.effectiveStatus === "rejected" ||
          r.effectiveStatus === "needs_attention"),
    );
  }, [rows, statusFilter]);

  const activeRow: StudioRow | null = useMemo(() => {
    if (filteredRows.length === 0) return null;
    return filteredRows.find((r) => r.messageId === activeMessageId) ?? filteredRows[0];
  }, [filteredRows, activeMessageId]);

  // Editing is derived from the active row: if the row changes under an
  // open edit, the edit simply no longer applies — it can never render or
  // save onto a different email. No setState-in-effect needed.
  const editing =
    editingRequested && editingMessageId !== null && activeRow?.messageId === editingMessageId;
  useEffect(() => {
    if (
      editingRequested &&
      editingMessageId &&
      activeRow?.messageId !== editingMessageId &&
      editClosedNoticeForRef.current !== editingMessageId
    ) {
      editClosedNoticeForRef.current = editingMessageId;
      toast.info("Edit closed", "The email changed, so the unsaved edit was closed instead of saving onto a different email.");
    }
  }, [editingRequested, editingMessageId, activeRow?.messageId, toast]);

  const readyIds = useMemo(
    () => rows.filter((r) => r.ready).map((r) => r.messageId),
    [rows],
  );

  // Ghost selections: ids ticked for rows that have since left the Studio
  // must not count, render, or be sent to remove.
  const validSelectedQueueIds = useMemo(
    () => pruneGhostSelections(selectedQueueIds, rows.map((r) => r.messageId)),
    [selectedQueueIds, rows],
  );
  useEffect(() => {
    if (validSelectedQueueIds.length === selectedQueueIds.length) return undefined;
    const timer = window.setTimeout(() => setSelectedQueueIds(validSelectedQueueIds), 0);
    return () => window.clearTimeout(timer);
  }, [validSelectedQueueIds, selectedQueueIds.length]);

  /** Everything Retry Remaining should pick up, in queue order. */
  const retryTargets = useMemo(
    () =>
      rows
        .filter(
          (r) =>
            !r.blocked &&
            (r.effectiveStatus === "pending" ||
              r.effectiveStatus === "system_retry" ||
              r.effectiveStatus === "needs_attention" ||
              r.effectiveStatus === "failed"),
        )
        .map((r) => ({ messageId: r.messageId, label: r.label })),
    [rows],
  );

  const queueRunning = queue !== null;
  const activeRunning = Boolean(job && (job.status === "running" || job.status === "queued"));
  const showPanel = true;
  const isRewriting = (messageId: string) => queue?.messageId === messageId;

  const postAction = useCallback(
    async (
      action: string,
      payload: Record<string, unknown>,
      opts?: { healing?: boolean; signal?: AbortSignal },
    ): Promise<ActionResponse> => {
      const controller = new AbortController();
      if (opts?.healing) healingAbortRef.current = controller;
      const onCallerAbort = () => controller.abort();
      if (opts?.signal?.aborted) controller.abort();
      else opts?.signal?.addEventListener("abort", onCallerAbort, { once: true });
      const request = () =>
        authedPost<ActionResponse>(
          "/api/ai/review-rewrite/action",
          { action, ...payload },
          // The signal must actually reach fetch, or Cancel/healing abort
          // only stops the UI waiting while the request runs on.
          opts?.healing
            ? { retryTransient: false, signal: controller.signal }
            : { signal: controller.signal },
        );
      try {
        const res = opts?.healing
          ? await runAutoHealingRewrite({
              signal: controller.signal,
              onStatus: setHealing,
              request,
            })
          : await request();
        if (res.workspace) setWorkspace(res.workspace);
        return res;
      } finally {
        opts?.signal?.removeEventListener("abort", onCallerAbort);
        if (opts?.healing) healingAbortRef.current = null;
        setHealing(null);
      }
    },
    [],
  );

  /**
   * The one queue entry point. Runs strictly one email at a time, retries a
   * transient failure once, then records that item as failed and continues.
   */
  const startQueue = useCallback(
    async (
      targets: Array<{ messageId: string; label: string }>,
      opts?: { instruction?: string },
    ) => {
      if (targets.length === 0) return;
      const runId = activeRunIdRef.current + 1;
      activeRunIdRef.current = runId;
      stopRequestedRef.current = false;
      setError(null);
      setItemFailures({});
      setBusyAction("queue");
      setQueue({ index: 0, total: targets.length, messageId: null, label: targets[0]?.label ?? "" });
      const result = await runStudioQueue({
        items: targets.map((t) => ({ messageId: t.messageId })),
        shouldStop: () => stopRequestedRef.current || activeRunIdRef.current !== runId,
        onItemStart: (messageId, index, total) => {
          if (activeRunIdRef.current !== runId) return;
          const label = targets.find((t) => t.messageId === messageId)?.label ?? "";
          setQueue({ index, total, messageId, label });
          setActiveMessageId(messageId);
        },
        rewrite: async (messageId, signal) => {
          // One rewrite: verification, generation, $0 repairs, saved draft. The
          // Gatekeeper is never called here — it runs on Schedule/Send only.
          const res = await authedPost<ActionResponse>(
            "/api/ai/review-rewrite/action",
            {
              action: "regenerate",
              messageId,
              instruction: opts?.instruction || undefined,
            },
            { retryTransient: false, signal },
          );
          if (res.workspace) setWorkspace(res.workspace);
          if (res.outcome && res.outcome !== "ready") {
            // Skipped/held is not a finished rewrite: record it as such
            // instead of counting it done.
            throw new Error(
              res.heldReason ||
                res.message ||
                (res.outcome === "skipped"
                  ? "Skipped — this contact cannot be emailed."
                  : "Held by Gatekeeper — it still needs a fix."),
            );
          }
          if (activeRunIdRef.current !== runId) return;
          setItemFailures((prev) => {
            if (!prev[messageId]) return prev;
            const next = { ...prev };
            delete next[messageId];
            return next;
          });
        },
        onItemFailed: (messageId, reason, _index, _total, meta) => {
          if (activeRunIdRef.current !== runId) return;
          const isSystemError = Boolean(meta?.isSystemError);
          setItemFailures((prev) => ({ ...prev, [messageId]: { reason, isSystemError } }));
        },
      });

      if (activeRunIdRef.current !== runId) return;
      setQueue(null);
      setBusyAction(null);
      if (result.stopped) {
        toast.info(
          "Rewriting stopped",
          `${result.done} rewritten · ${result.failed} failed. The rest were left as they were.`,
        );
      } else if (result.failed > 0) {
        toast.info(
          `Finished ${result.total} email${result.total === 1 ? "" : "s"}`,
          `${result.done} ready · ${result.failed} failed — Retry remaining covers just those.`,
        );
      } else {
        toast.success(
          `Finished ${result.total} email${result.total === 1 ? "" : "s"}`,
          "Every rewrite is ready.",
        );
      }
    },
    [toast],
  );

  const stopQueue = useCallback(() => {
    stopRequestedRef.current = true;
  }, []);

  /**
   * Load explicit emails into the Studio and start writing immediately. This is
   * the only rewrite entry: there is no scope/preflight modal in front of it.
   */
  const enqueueAndRun = useCallback(
    async (ids: string[]) => {
      const unique = Array.from(new Set(ids.filter(Boolean)));
      if (unique.length === 0) {
        setError("Select at least one email first.");
        return;
      }
      setBusyAction("load");
      setError(null);
      try {
        const res = await authedPost<ActionResponse>("/api/ai/review-rewrite/action", {
          action: "enqueue",
          messageIds: unique,
        });
        setWorkspace(res.workspace);
        const items = res.workspace.itemsByMessageId;
        const targets = (res.targetIds ?? [])
          .map((id) => {
            const item = items[id];
            return {
              messageId: id,
              label: item ? studioProspectLabel({ business: item.business, email: item.leadEmail }) : "Prospect",
            };
          })
          .filter((t) => Boolean(items[t.messageId]));
        setBusyAction(null);
        if (targets.length === 0) {
          toast.info("Nothing left to rewrite", "Those emails already have a finished draft here.");
          return;
        }
        await startQueue(targets, {
          instruction: batchInstruction.trim() || undefined,
        });
      } catch (err) {
        setError(errorMessage(err));
        setBusyAction(null);
      }
    },
    [batchInstruction, startQueue, toast],
  );

  const loadNext = useCallback(
    async (count: number) => {
      setBusyAction("load");
      setError(null);
      try {
        if (count === BATCH_SIZES[0] && nextBatchIds && nextBatchIds.length > 0) {
          setBusyAction(null);
          await enqueueAndRun(nextBatchIds.slice(0, count));
          return;
        }
        const res = await authedGet<{ preflight: { messageIdsInScope: string[] } }>(
          "/api/ai/review-rewrite?preflight=1&scope=unapproved",
        );
        const ids = (res.preflight?.messageIdsInScope ?? []).slice(0, count);
        setBusyAction(null);
        if (ids.length === 0) {
          toast.info("No emails left to rewrite", "Everything in review already has a draft.");
          return;
        }
        await enqueueAndRun(ids);
      } catch (err) {
        setError(errorMessage(err));
        setBusyAction(null);
      }
    },
    [enqueueAndRun, nextBatchIds, toast],
  );

  // "Rewrite" on /review lands straight in this queue and starts writing.
  useEffect(() => {
    if (!preflightTrigger) return;
    const ids = preflightTrigger.selectedIds ?? selectedIds;
    const t = window.setTimeout(() => {
      if (ids.length > 0) void enqueueAndRun(ids);
      else void loadNext(BATCH_SIZES[0]);
    }, 0);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preflightTrigger?.nonce]);

  const advanceAfter = (nextWorkspace: EmailRewriteWorkspaceState | undefined, removedIds: string[]) => {
    setItemFailures((prev) => {
      if (removedIds.every((id) => !prev[id])) return prev;
      const next = { ...prev };
      for (const id of removedIds) delete next[id];
      return next;
    });
    const remaining = Object.values(nextWorkspace?.itemsByMessageId ?? {}).filter(
      (item) => item.status === "rewritten",
    );
    setActiveMessageId(remaining[0]?.messageId ?? null);
  };

  /**
   * The one promotion loop: 1 item per request to
   * /api/emails/resolve-and-promote via `runBatchUntilDone`, so no Vercel
   * function ever times out on multi-item crawls/rewrites and no 504/HTML error
   * stops the remaining queue. Strictly ref-driven, so re-renders or rows
   * moving to Approved never cancel the active queue.
   */
  const promote = async (
    ids: string[],
    target: "approved" | "scheduled",
    overrides?: Record<string, { subject?: string; body?: string }>,
  ) => {
    const unique = Array.from(new Set(ids.filter(Boolean)));
    if (unique.length === 0) return;
    const maxAttempts = MAX_PROCESS_ATTEMPTS;
    const runId = activePromoteRunIdRef.current + 1;
    activePromoteRunIdRef.current = runId;
    promoteStopRef.current = false;
    const busyKey =
      unique.length === 1
        ? target === "approved"
          ? `approve:${unique[0]}`
          : `schedule:${unique[0]}`
        : target === "approved"
          ? "approve_all"
          : "schedule_all";
    setBusyAction(busyKey);
    setError(null);
    setEditing(false);
    setPromoteHolds({});
    setPromotion({ remaining: unique.length, pass: 1, maxAttempts, moved: 0, target });

    const rowById = new Map(rows.map((row) => [row.messageId, row] as const));
    const draftMap = new Map(
      unique.map((id) => [
        id,
        {
          messageId: id,
          subject: overrides?.[id]?.subject ?? rowById.get(id)?.rewrittenSubject,
          body: overrides?.[id]?.body ?? rowById.get(id)?.rewrittenBody,
        },
      ]),
    );

    let moved = 0;
    let pruned = 0;
    const held: Array<{ id: string; reason: string }> = [];

    const result = await runBatchUntilDone({
      items: unique,
      stopRef: promoteStopRef,
      maxAttemptsPerItem: maxAttempts,
      attemptTimeoutMs: 50_000,
      staggerMs: 250,
      onProgress: (progress) => {
        if (activePromoteRunIdRef.current !== runId) return;
        const left = Math.max(0, progress.total - progress.done - progress.failed - progress.held);
        setPromotion({
          remaining: left,
          pass: Math.max(1, progress.retrying > 0 ? 2 : 1),
          maxAttempts,
          moved,
          target,
        });
      },
      processItem: async ({ item: id, attempt, signal }) => {
        if (activePromoteRunIdRef.current !== runId) {
          promoteStopRef.current = true;
        }
        const entry = draftMap.get(id) ?? { messageId: id };
        const res = await authedPost<PromoteApiResponse>(
          "/api/emails/resolve-and-promote",
          { items: [entry], targetStatus: target, attempt, maxAttempts },
          { retryTransient: false, signal, timeoutMs: 55_000 },
        );
        // Even if Stop/unmount landed mid-request, a promotion the server
        // completed must sync to the parent — never silently drop it.
        if (res.workspace) setWorkspace(res.workspace);

        if (res.promoted.length > 0) {
          moved += res.promotedIds.length;
          await onApprovedMessages?.(
            res.promoted.map((promotedRow) => ({
              id: promotedRow.id,
              subject: promotedRow.subject,
              body: promotedRow.body,
              status: promotedRow.status,
              approved_at: promotedRow.approvedAt,
              scheduled_for: promotedRow.scheduledFor ?? null,
              schedule_timezone: promotedRow.timeZone ?? null,
            })),
          );
        } else if (res.promotedIds.includes(id)) {
          moved += 1;
        }

        if (res.alreadyFinalizedIds.includes(id)) {
          pruned += 1;
        }

        for (const heldEntry of res.heldItems) {
          held.push({ id: heldEntry.id, reason: heldEntry.reason });
          setPromoteHolds((prev) => ({ ...prev, [heldEntry.id]: heldEntry.reason }));
        }

        const cleared = [
          ...res.promotedIds,
          ...res.alreadyFinalizedIds,
          ...res.heldItems.map((heldEntry) => heldEntry.id),
        ];
        if (cleared.length > 0) {
          setSelectedQueueIds((prev) => prev.filter((sid) => !cleared.includes(sid)));
          advanceAfter(res.workspace, cleared);
        }

        if (activePromoteRunIdRef.current !== runId) {
          return { state: "already_finalized" };
        }
        if (res.promotedIds.includes(id)) {
          return { state: "completed" };
        }
        if (res.alreadyFinalizedIds.includes(id)) {
          return { state: "already_finalized" };
        }
        if (res.heldItems.some((heldEntry) => heldEntry.id === id)) {
          return { state: "held_human_blocker" };
        }

        const retryEntry = res.needsAnotherPass.find((candidate) => candidate.id === id);
        if (retryEntry) {
          draftMap.set(id, {
            messageId: id,
            subject: retryEntry.subject,
            body: retryEntry.body,
          });
          return {
            retry: true,
            reason: retryEntry.remainingReasons[0] ?? "Rewriting to clear remaining check",
            retryAfterMs: retryEntry.retryDelayMs,
          };
        }
        return { state: "completed" };
      },
    });

    if (activePromoteRunIdRef.current !== runId) return;
    setPromotion(null);
    setBusyAction(null);
    const failedExhausted = result.outcomes.filter((outcome) => outcome.state === "failed_after_8_attempts");
    if (failedExhausted.length > 0 && moved === 0) {
      setError(failedExhausted[0]?.reason ?? "Could not finish verifying these emails.");
    }
    const destination = target === "scheduled" ? "Scheduled" : "Approved";
    if (result.stopped) {
      toast.info("Stopped", `${moved} moved to ${destination}. The rest stay in Studio.`);
      return;
    }
    const prunedNote = pruned > 0 ? ` · ${pruned} already finalized removed` : "";
    if (held.length > 0 && moved > 0) {
      toast.success(
        `✓ ${moved} email${moved === 1 ? "" : "s"} verified & moved to ${destination} · ${held.length} held (${held[0].reason})${prunedNote}`,
      );
    } else if (held.length > 0) {
      toast.info(
        `Nothing moved to ${destination} · ${held.length} held (${held[0].reason})${prunedNote}`,
      );
    } else if (moved > 0) {
      toast.success(
        `✓ All ${moved} email${moved === 1 ? "" : "s"} verified and moved to ${destination}${prunedNote}`,
      );
    } else if (pruned > 0) {
      toast.info(`Removed ${pruned} already finalized email${pruned === 1 ? "" : "s"} from Studio.`);
    } else if (failedExhausted.length > 0) {
      toast.info("Needs another try", `${failedExhausted.length} email${failedExhausted.length === 1 ? "" : "s"} could not be finished after several tries.`);
    } else {
      toast.info("Nothing to save", "Those emails are no longer in the Studio.");
    }
  };

  const stopPromotion = useCallback(() => {
    // Flag only: the in-flight item finishes and syncs, then promote()
    // reports the stopped outcome. Clearing busy/promotion here hid work
    // that was still landing on the server.
    if (promoteStopRef.current) return;
    promoteStopRef.current = true;
    toast.info("Stopping…", "The email being checked will finish and sync; the rest stay in Studio.");
  }, [toast]);

  /** Save to Approved (single or all ready) — auto-fixes until it passes. */
  const saveToApproved = async (ids: string[], kind: "one" | "all") => {
    if (editing && ids.length > 1) {
      toast.info("Finish your edit first", "Save or cancel the open edit before using Schedule/Save all, so it is not silently discarded.");
      return;
    }
    void kind;
    await promote(
      ids,
      "approved",
      editing && activeRow && ids.length === 1
        ? { [activeRow.messageId]: { subject: editSubject, body: editBody } }
        : undefined,
    );
  };

  /** Schedule (single or all ready) — auto-fixes until it passes, then schedules. */
  const schedule = async (ids: string[], kind: "one" | "all") => {
    if (editing && ids.length > 1) {
      toast.info("Finish your edit first", "Save or cancel the open edit before using Schedule/Save all, so it is not silently discarded.");
      return;
    }
    void kind;
    await promote(
      ids,
      "scheduled",
      editing && activeRow && ids.length === 1
        ? { [activeRow.messageId]: { subject: editSubject, body: editBody } }
        : undefined,
    );
  };

  /** Apply-Fix path: the copy is already verified, so schedule it by its hash. */
  const scheduleVerified = async (ids: string[], trustedHashes: Record<string, string>) => {
    if (ids.length === 0) return;
    setBusyAction(ids.length === 1 ? `schedule:${ids[0]}` : "schedule_all");
    setError(null);
    try {
      const res = await postAction("schedule", { messageIds: ids, trustedHashes });
      if (res.workspace) setWorkspace(res.workspace);
      const scheduled = res.scheduledIds?.length ?? 0;
      const held = res.held ?? [];
      if (scheduled > 0) {
        advanceAfter(res.workspace, res.scheduledIds ?? []);
        if ((res.updatedMessages?.length ?? 0) > 0) {
          await onApprovedMessages?.(res.updatedMessages ?? []);
        }
        const first = res.scheduled?.[0];
        toast.success(
          scheduled === 1 && first
            ? `Scheduled for ${scheduleLabelFor(first)}`
            : `Scheduled ${scheduled} email${scheduled === 1 ? "" : "s"}`,
          "It will send at their best local time.",
        );
      } else if (held.length > 0) {
        setHolds((prev) => {
          const next = { ...prev };
          for (const entry of held) next[entry.id] = entry.reasons;
          return next;
        });
        toast.info("Still held by Gatekeeper", held[0]?.reasons[0] ?? "The draft still needs a fix.");
      } else {
        toast.info("Saved, not scheduled yet", "Choose Schedule again to finish.");
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  /** One-click repair for a held email, then schedule it again. */
  const applyFixAndSchedule = async (messageId: string) => {
    setBusyAction(`fix:${messageId}`);
    setError(null);
    try {
      const res = await authedPost<{
        ready?: string[];
        verifiedHashes?: Record<string, string>;
        held?: Array<{ id: string; reasons: string[] }>;
        failed?: Array<{ id: string; error: string }>;
      }>("/api/gatekeeper/apply-fix", { messageIds: [messageId], intent: "schedule" });
      const ready = res.ready ?? [];
      if (ready.length === 0) {
        setHolds((prev) => ({
          ...prev,
          [messageId]:
            res.held?.find((entry) => entry.id === messageId)?.reasons ?? [
              "This one still needs a human fix before it can be scheduled.",
            ],
        }));
        toast.info("Still held by Gatekeeper", "Check the contact and the wording, then try again.");
        return;
      }
      // The copy is already verified: schedule it by hash instead of asking a
      // second LLM pass to judge it again (that was the fix → hold loop).
      setBusyAction(null);
      await scheduleVerified(ready, res.verifiedHashes ?? {});
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const saveDraft = async () => {
    if (!activeRow) return;
    setBusyAction(`accept:${activeRow.messageId}`);
    setError(null);
    try {
      const res = await postAction("accept", {
        messageId: activeRow.messageId,
        subject: editing ? editSubject : activeRow.rewrittenSubject,
        body: editing ? editBody : activeRow.rewrittenBody,
      });
      const pruned = res.alreadyFinalizedIds ?? [];
      if ((res.updatedCount ?? 0) === 0 && pruned.length === 0) {
        toast.info("Nothing saved", res.message ?? "That email is no longer in the Studio.");
        return;
      }
      setEditing(false);
      if (pruned.length > 0) {
        advanceAfter(res.workspace, pruned);
        toast.info(
          `Removed ${pruned.length} email from Studio (already scheduled or sent).`,
        );
        return;
      }
      await onAcceptedChanges();
      toast.success("Saved as draft", "It stays under Awaiting approval.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const saveEdit = async () => {
    if (!activeRow || editingMessageId !== activeRow.messageId) {
      toast.info("Edit closed", "That edit belonged to a different email and was not saved.");
      setEditing(false);
      return;
    }
    setBusyAction(`edit:${activeRow.messageId}`);
    setError(null);
    try {
      const res = await postAction("edit", {
        messageId: activeRow.messageId,
        subject: editSubject,
        body: editBody,
      });
      if ((res.updatedCount ?? 0) === 0) {
        toast.info("Nothing saved", res.message ?? "That email is no longer in the Studio.");
        return;
      }
      setEditing(false);
      toast.success("Edit saved");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const skip = async () => {
    if (!activeRow) return;
    setBusyAction(`dismiss:${activeRow.messageId}`);
    setError(null);
    try {
      const res = await postAction("dismiss", { messageId: activeRow.messageId });
      setHolds((prev) => {
        const next = { ...prev };
        delete next[activeRow.messageId];
        return next;
      });
      advanceAfter(res.workspace, [activeRow.messageId]);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  /**
   * Removes cards from the Studio working queue ONLY. The server deletes the
   * workspace entries, so the removal survives a reopen; `public.messages` (and
   * /review) are never touched. The next email is selected for you.
   */
  const removeFromStudio = async (ids: string[]) => {
    const unique = Array.from(new Set(ids.filter(Boolean)));
    if (unique.length === 0 || busyAction !== null) return;
    const removed = new Set(unique);
    const ordered = rows.map((row) => row.messageId);
    const anchorIndex = ordered.findIndex((id) => removed.has(id));
    const nextId =
      ordered.slice(anchorIndex + 1).find((id) => !removed.has(id)) ??
      ordered.find((id) => !removed.has(id)) ??
      null;
    setBusyAction("remove");
    setError(null);
    try {
      const res = await postAction("remove", { messageIds: unique });
      setItemFailures((prev) => {
        if (unique.every((id) => !prev[id])) return prev;
        const next = { ...prev };
        for (const id of unique) delete next[id];
        return next;
      });
      setHolds((prev) => {
        if (unique.every((id) => !prev[id])) return prev;
        const next = { ...prev };
        for (const id of unique) delete next[id];
        return next;
      });
      setSelectedQueueIds((prev) => prev.filter((id) => !removed.has(id)));
      setEditing(false);
      setActiveMessageId(nextId);
      const count = res.updatedIds?.length ?? res.updatedCount ?? 0;
      if (count > 0) {
        toast.info(
          `Removed ${count} email${count === 1 ? "" : "s"} from Studio`,
          "The emails themselves are untouched — remove only clears this working queue.",
        );
      } else {
        toast.info("Nothing removed", res.message ?? "Those emails were already out of the Studio.");
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const clearStudioQueue = async () => {
    if (rows.length === 0 || busyAction !== null) return;
    const ok = await confirmDialog({
      title: `Clear the Studio queue (${rows.length} email${rows.length === 1 ? "" : "s"})?`,
      message:
        "Every card leaves the Rewrite Studio working queue. The emails themselves stay in Email Review, unchanged — nothing is deleted or sent.",
      confirmLabel: "Clear queue",
    });
    if (!ok) return;
    await removeFromStudio(rows.map((row) => row.messageId));
  };

  const rewriteAgain = async () => {
    if (!activeRow) return;
    setBusyAction(`regenerate:${activeRow.messageId}`);
    setError(null);
    try {
      const res = await postAction(
        "regenerate",
        {
          messageId: activeRow.messageId,
          instruction: regenInstruction.trim() || undefined,
        },
        { healing: true },
      );
      setRegenOpen(false);
      setRegenInstruction("");
      if (res.outcome && res.outcome !== "ready") {
        toast.info(
          res.outcome === "skipped" ? "Skipped" : "Still held by Gatekeeper",
          res.heldReason || res.message || "This one still needs a fix before it can be approved.",
        );
        return;
      }
      setHolds((prev) => {
        const next = { ...prev };
        delete next[activeRow.messageId];
        return next;
      });
      toast.success("Email rewritten");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const chooseSubject = async (messageId: string, subject: string, body: string) => {
    if (busyAction !== null) return;
    setBusyAction(`subject:${messageId}`);
    setError(null);
    try {
      const res = await postAction("edit", { messageId, subject, body });
      if ((res.updatedCount ?? 0) === 0) {
        toast.info("Subject not changed", res.message ?? "That email is no longer in the Studio.");
      }
    } catch (err) {
      setError(errorMessage(err));
      toast.info("Subject not changed", errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const busy = busyAction !== null;
  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);
  const isReadyRow = (row: StudioRow | null) => Boolean(row?.actionable);
  const hasRewriteCopy = Boolean(
    activeRow?.rewrittenBody?.trim() && activeRow.rewrittenBody !== activeRow.originalBody,
  );

  const headerStatus = queueRunning
    ? `Rewriting ${Math.max(1, queue!.index)} of ${queue!.total}${queue!.label ? `: ${queue!.label}` : "…"}`
    : activeRunning && job
      ? `${job.currentStep || "Rewriting…"} · ${job.progressPct}%`
      : loadFailed && workspace === null
        ? "Couldn't load the queue — try again."
        : rows.length === 0
          ? "Nothing queued — load a batch to start."
        : [
            `${counts.ready} ready`,
            `${counts.pending} waiting`,
            counts.blocked > 0 ? `${counts.blocked} blocked` : null,
            counts.retry > 0 ? `${counts.retry} needs retry` : null,
            counts.saved > 0 ? `${counts.saved} saved` : null,
            counts.skipped > 0 ? `${counts.skipped} skipped` : null,
          ]
            .filter(Boolean)
            .join(" · ");

  const progressPct = queueRunning
    ? Math.round(((Math.max(1, queue!.index) - 1) / Math.max(1, queue!.total)) * 100)
    : activeRunning && job
      ? job.progressPct
      : null;

  // Three always-on tabs, plus a quiet Needs Retry tab only when a hard
  // failure survived every automatic attempt.
  const filterPills: Array<[StatusFilter, string, number]> = (
    [
      ["all", "All", rows.length],
      ["ready", "Ready", counts.ready],
      ["pending", "Waiting", counts.pending],
      ["blocked", "Blocked", counts.blocked],
      ["retry", "Needs retry", counts.retry],
      ["saved", "Saved", counts.saved],
      ["skipped", "Skipped", counts.skipped],
    ] as Array<[StatusFilter, string, number]>
  ).filter(
    ([key, , count]) =>
      key === "all" || key === "ready" || key === "pending" || count > 0 || statusFilter === key,
  );

  return (
    <>
      {healing && (
        <div style={{ marginBottom: 12 }}>
          <Banner tone="warn">
            <div className="row" style={{ gap: 10, justifyContent: "space-between", width: "100%" }}>
              <span className="row" style={{ gap: 8 }}>
                <Loader2 size={14} className="spin" />
                {healing.message}
              </span>
              <button type="button" className="btn btn-sm" onClick={cancelHealing}>
                Cancel
              </button>
            </div>
          </Banner>
        </div>
      )}

      {promotion && (
        <div style={{ marginBottom: 12 }}>
          <ResilientProgressBanner
            verb="Auto-fixing"
            done={promotion.moved}
            total={promotion.moved + promotion.remaining}
            retrying={{ attempt: promotion.pass, maxAttempts: promotion.maxAttempts }}
            onStop={stopPromotion}
          />
        </div>
      )}

      {error && (
        <div style={{ marginBottom: 12 }}>
          <Banner tone="bad">{error}</Banner>
        </div>
      )}

      {showPanel && (
        <section className="card tight" aria-label="Rewrite Studio">
          {/* Sticky header: title + status on the left, at most three controls on the right. */}
          <div
            style={{
              position: "sticky",
              top: 0,
              zIndex: 5,
              background: "var(--surface)",
              borderBottom: "1px solid var(--line)",
              borderTopLeftRadius: "var(--radius-lg)",
              borderTopRightRadius: "var(--radius-lg)",
              padding: "16px 18px 12px",
            }}
          >
            <div
              className="row"
              style={{ justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}
            >
              <div style={{ minWidth: 0, flex: "1 1 220px" }}>
                <div
                  className="strong"
                  style={{
                    fontSize: 17,
                    lineHeight: 1.25,
                    fontFamily: "var(--font-display)",
                    letterSpacing: "-0.02em",
                  }}
                >
                  Rewrite Studio
                </div>
                <div className="tiny muted" style={{ marginTop: 3, lineHeight: 1.5 }}>
                  {headerStatus}
                </div>
              </div>
              <div className="row" style={{ gap: 8, flexWrap: "wrap", flexShrink: 0 }}>
                {queueRunning || promotion ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => (queueRunning ? stopQueue() : stopPromotion())}
                    title="Stop after the email being processed right now"
                  >
                    <Square size={12} aria-hidden="true" />
                    Stop
                  </button>
                ) : (
                  <>
                    {counts.ready > 0 && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={busy || activeRunning}
                        onClick={() => (void schedule(readyIds, "all"))}
                        title="Save every ready rewrite, check it with Gatekeeper, and schedule it for their best send time"
                      >
                        {busyAction === "schedule_all" ? (
                          <>
                            <Loader2 size={12} className="spin" aria-hidden="true" />
                            Checking &amp; scheduling…
                          </>
                        ) : (
                          <>
                            <CalendarClock size={13} aria-hidden="true" />
                            Schedule all ready ({counts.ready})
                          </>
                        )}
                      </button>
                    )}
                    {counts.ready > 0 && (
                      <button
                        type="button"
                        className="btn"
                        disabled={busy || activeRunning}
                        onClick={() => void saveToApproved(readyIds, "all")}
                        title="Saves every ready rewrite and moves it to the Approved tab"
                      >
                        {busyAction === "approve_all" ? (
                          <>
                            <Loader2 size={12} className="spin" aria-hidden="true" />
                            Saving…
                          </>
                        ) : (
                          <>
                            <Check size={13} aria-hidden="true" />
                            Save all to Approved ({counts.ready})
                          </>
                        )}
                      </button>
                    )}
                    {/* Quiet More menu keeps the header at three controls. */}
                    <MoreActionsMenu
                      items={[
                        ...(retryTargets.length > 0
                          ? [
                              {
                                label: "Retry remaining",
                                section: "Queue",
                                icon: <RotateCcw size={14} aria-hidden="true" />,
                                hint: String(retryTargets.length),
                                onSelect: () =>
                                  void enqueueAndRun(retryTargets.map((t) => t.messageId)),
                                disabled: busy || activeRunning,
                                title: "Rewrite every waiting and failed email, one at a time",
                              },
                            ]
                          : []),
                        {
                          label: "Clear Studio queue",
                          section: "Queue",
                          icon: <X size={14} aria-hidden="true" />,
                          hint: rows.length > 0 ? String(rows.length) : undefined,
                          onSelect: () => void clearStudioQueue(),
                          disabled: busy || activeRunning || rows.length === 0,
                          title:
                            "Remove every card from this queue. The emails themselves stay in Review.",
                        },
                      ]}
                    />
                  </>
                )}
              </div>
            </div>
            {progressPct !== null && (
              <div
                className="progress-track"
                style={{ marginTop: 10 }}
                role="progressbar"
                aria-label="Rewrite progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progressPct}
                data-determinate="true"
              >
                <span style={{ width: `${Math.max(3, progressPct)}%` }} />
              </div>
            )}
          </div>

          <div style={{ padding: "12px 18px 16px" }}>
            {workspace?.pausedForQuota && workspace.pausedMessage && (
              <div style={{ marginBottom: 12 }}>
                <Banner tone="warn">{workspace.pausedMessage}</Banner>
              </div>
            )}

            {(() => {
              const autoDeleted = workspace?.autoDeleted ?? [];
              const kbGaps = workspace?.kbGaps ?? [];
              const summary = workspace?.crossLeadSummary ?? null;
              const noticeCount =
                (autoDeleted.length > 0 ? 1 : 0) + (kbGaps.length > 0 ? 1 : 0) + (summary ? 1 : 0);
              if (noticeCount === 0) return null;
              const parts = [
                autoDeleted.length > 0 ? `${autoDeleted.length} removed` : null,
                kbGaps.length > 0
                  ? `${kbGaps.length} missing detail${kbGaps.length === 1 ? "" : "s"}`
                  : null,
                summary ? "patterns across prospects" : null,
              ].filter(Boolean);
              return (
                <div
                  style={{
                    marginBottom: 12,
                    border: "1px solid var(--line)",
                    borderRadius: "var(--radius)",
                    background: "var(--surface-2)",
                  }}
                >
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    style={{ width: "100%", justifyContent: "space-between", minHeight: 40, padding: "0 12px" }}
                    onClick={() => setNoticesOpen((v) => !v)}
                    aria-expanded={noticesOpen}
                    aria-controls="rewrite-studio-notices"
                  >
                    <span className="tiny">
                      <strong>Notices</strong> · {parts.join(" · ")}
                    </span>
                    <ChevronDown
                      size={13}
                      aria-hidden="true"
                      style={{
                        transform: noticesOpen ? "rotate(180deg)" : "none",
                        transition: "transform 0.15s ease",
                        flexShrink: 0,
                      }}
                    />
                  </button>
                  {noticesOpen && (
                    <div id="rewrite-studio-notices" className="stack" style={{ gap: 12, padding: "0 12px 12px" }}>
                      {autoDeleted.length > 0 && (
                        <div className="stack" style={{ gap: 4 }}>
                          <strong className="tiny">Removed ({autoDeleted.length})</strong>
                          <span className="tiny muted">
                            These could not be contacted, so they were taken out of the queue.
                          </span>
                          {autoDeleted.slice(-5).reverse().map((entry) => (
                            <span key={`${entry.messageId}:${entry.deletedAt}`} className="tiny muted">
                              {entry.prospect}: {entry.reason}
                            </span>
                          ))}
                        </div>
                      )}
                      {kbGaps.length > 0 && (
                        <div>
                          <div className="row" style={{ justifyContent: "space-between", gap: 8, marginBottom: 6, flexWrap: "wrap" }}>
                            <span className="strong tiny">
                              Missing from your Knowledge Base ({kbGaps.length})
                            </span>
                            <Link href="/knowledge" className="tiny" style={{ textDecoration: "underline" }}>
                              Add in Knowledge Base
                            </Link>
                          </div>
                          <ul className="tiny" style={{ paddingLeft: 16, margin: 0 }}>
                            {kbGaps.slice(0, 3).map((g) => (
                              <li key={g.key} style={{ marginBottom: 4 }}>
                                <strong>{g.label}:</strong> <span className="muted">{g.promptToFill}</span>
                              </li>
                            ))}
                          </ul>
                          {kbGaps.length > 3 && (
                            <p className="tiny muted" style={{ margin: "6px 0 0" }}>
                              And {kbGaps.length - 3} more to add.
                            </p>
                          )}
                        </div>
                      )}
                      {summary && (
                        <div>
                          <div className="strong tiny" style={{ marginBottom: 6 }}>
                            Patterns across prospects
                          </div>
                          <div className="tiny muted" style={{ marginBottom: 8 }}>{summary.label}</div>
                          {summary.patterns.map((pattern, idx) => (
                            <div key={idx} className="tiny" style={{ marginBottom: 6 }}>
                              <strong>{pattern.segment}:</strong> {pattern.pattern} —{" "}
                              <span className="muted">{pattern.explanation}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}

            {workspace === null && !error ? (
              <div className="stack" style={{ gap: 8, padding: "26px 18px", alignItems: "center" }} role="status" aria-live="polite">
                <Loader2 size={18} className="spin" aria-hidden="true" />
                <span className="tiny muted">Loading your Studio queue…</span>
              </div>
            ) : loadFailed && workspace === null ? (
              <div
                className="stack"
                style={{
                  gap: 10,
                  padding: "26px 18px",
                  border: "1px dashed var(--line-strong)",
                  borderRadius: "var(--radius-lg)",
                  alignItems: "center",
                  textAlign: "center",
                }}
                role="alert"
              >
                <AlertTriangle size={22} aria-hidden="true" style={{ color: "var(--warn)" }} />
                <div className="strong" style={{ fontSize: 15 }}>
                  Couldn&apos;t load your Studio queue
                </div>
                <div className="tiny muted" style={{ maxWidth: 420, lineHeight: 1.6 }}>
                  {error ?? "The queue could not be read. Nothing was changed."}
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={busy}
                  onClick={() => void loadState()}
                >
                  Try again
                </button>
              </div>
            ) : rows.length === 0 ? (
              <div
                className="stack"
                style={{
                  gap: 10,
                  padding: "26px 18px",
                  border: "1px dashed var(--line-strong)",
                  borderRadius: "var(--radius-lg)",
                  alignItems: "center",
                  textAlign: "center",
                }}
              >
                <PenLine size={22} aria-hidden="true" style={{ color: "var(--muted)" }} />
                <div className="strong" style={{ fontSize: 15, fontFamily: "var(--font-display)" }}>
                  Nothing queued yet
                </div>
                <div className="tiny muted" style={{ maxWidth: 420, lineHeight: 1.6 }}>
                  Load a batch and each email is rewritten from the research we verified, one at
                  a time. Close this any time — the queue is saved here for when you come back.
                </div>
                <input
                  className="input"
                  style={{ maxWidth: 420, width: "100%" }}
                  placeholder="Optional note for this batch (e.g. keep it under 80 words)…"
                  value={batchInstruction}
                  onChange={(e) => setBatchInstruction(e.target.value)}
                  aria-label="Optional note for this batch"
                />
                <div className="row" style={{ gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={busy}
                    onClick={() => void loadNext(BATCH_SIZES[0])}
                  >
                    {busyAction === "load" ? (
                      <>
                        <Loader2 size={12} className="spin" aria-hidden="true" />
                        Loading…
                      </>
                    ) : (
                      <>Load next {BATCH_SIZES[0]}</>
                    )}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy || selectedIds.length === 0}
                    onClick={() => void enqueueAndRun(selectedIds)}
                    title={
                      selectedIds.length === 0
                        ? "Select emails in the review list first"
                        : `Load the ${selectedIds.length} selected email${selectedIds.length === 1 ? "" : "s"}`
                    }
                  >
                    Load selected ({selectedIds.length})
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={busy}
                    onClick={() => void loadNext(BATCH_SIZES[1])}
                  >
                    Load next {BATCH_SIZES[1]}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="segmented" role="group" aria-label="Filter Studio queue" style={{ marginBottom: 12 }}>
                  {filterPills.map(([key, text, count]) => (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={statusFilter === key}
                      className={`btn btn-sm ${statusFilter === key ? "segmented-on" : ""}`}
                      onClick={() => setStatusFilter(key)}
                    >
                      {text}
                      <span className="tab-count">{count}</span>
                    </button>
                  ))}
                </div>

                {validSelectedQueueIds.length > 0 && (
                  <div className="selection-bar" role="status" style={{ marginBottom: 12 }}>
                    <span>
                      <strong>{validSelectedQueueIds.length} selected</strong>
                      <span className="muted"> · removing only takes them out of the Studio</span>
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ marginLeft: "auto" }}
                      disabled={busy}
                      onClick={() => void removeFromStudio(validSelectedQueueIds)}
                      title="Remove only these cards from the Studio. The emails stay in Review."
                    >
                      {busyAction === "remove" ? (
                        <>
                          <Loader2 size={12} className="spin" aria-hidden="true" />
                          Removing…
                        </>
                      ) : (
                        <>Remove selected ({validSelectedQueueIds.length})</>
                      )}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => setSelectedQueueIds([])}
                    >
                      Clear selection
                    </button>
                  </div>
                )}

                {filteredRows.length === 0 ? (
                  <div
                    className="tiny muted"
                    style={{
                      padding: "22px 10px",
                      textAlign: "center",
                      border: "1px dashed var(--line-strong)",
                      borderRadius: "var(--radius)",
                    }}
                  >
                    <div>Nothing here under this filter.</div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ marginTop: 10 }}
                      onClick={() => setStatusFilter("all")}
                    >
                      Show all
                    </button>
                  </div>
                ) : (
                  <div className="rewrite-layout">
                    {/* Left: one clean row per email */}
                    <div className="stack" style={{ gap: 6, maxHeight: "62vh", overflowY: "auto", paddingRight: 2 }}>
                      {filteredRows.map((row) => {
                        const selected = row.messageId === activeRow?.messageId;
                        const ticked = selectedQueueIds.includes(row.messageId);
                        return (
                          <div
                            key={row.messageId}
                            className="studio-row"
                            style={{
                              borderRadius: "var(--radius)",
                              border: `1px solid ${selected ? "var(--accent)" : "var(--line)"}`,
                              background: selected ? "var(--accent-soft)" : "var(--surface)",
                              boxShadow: selected ? "inset 2px 0 0 var(--accent)" : undefined,
                            }}
                          >
                            <input
                              type="checkbox"
                              className="studio-row-check"
                              checked={ticked}
                              onChange={() =>
                                setSelectedQueueIds((prev) =>
                                  prev.includes(row.messageId)
                                    ? prev.filter((id) => id !== row.messageId)
                                    : [...prev, row.messageId],
                                )
                              }
                              aria-label={`Select ${row.label} for bulk removal`}
                            />
                            <button
                              type="button"
                              className="studio-row-main"
                              onClick={() => {
                                setActiveMessageId(row.messageId);
                                setEditing(false);
                                setRegenOpen(false);
                                setRegenInstruction("");
                              }}
                              aria-current={selected ? "true" : undefined}
                            >
                              <div className="row" style={{ justifyContent: "space-between", gap: 6, minWidth: 0 }}>
                                <span
                                  className="strong"
                                  style={{
                                    fontSize: 13,
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                    minWidth: 0,
                                  }}
                                  title={row.label}
                                >
                                  {row.label}
                                </span>
                                <StatusBadge
                                  status={row.effectiveStatus}
                                  rewriting={
                                    isRewriting(row.messageId) ||
                                    (queueRunning && row.effectiveStatus === "needs_attention")
                                  }
                                  held={Boolean(holds[row.messageId])}
                                  blocked={Boolean(row.blocker)}
                                />
                              </div>
                              <div
                                className="tiny muted"
                                style={{
                                  marginTop: 3,
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {row.rewrittenSubject || row.originalSubject || "No subject yet"}
                              </div>
                              {row.blocker && (
                                <div
                                  className="tiny"
                                  style={{ marginTop: 3, color: "var(--bad)", lineHeight: 1.45 }}
                                >
                                  {row.blocker}
                                </div>
                              )}
                              {!row.blocker && row.failureReason &&
                                row.effectiveStatus !== "rewritten" &&
                                row.effectiveStatus !== "accepted" && (
                                  <div
                                    className="tiny"
                                    style={{
                                      marginTop: 3,
                                      lineHeight: 1.45,
                                      color:
                                        row.effectiveStatus === "system_retry"
                                          ? "var(--warn)"
                                          : "var(--bad)",
                                    }}
                                  >
                                    {row.failureReason}
                                  </div>
                                )}
                            </button>
                            <button
                              type="button"
                              className="studio-row-remove"
                              disabled={busy}
                              onClick={() => void removeFromStudio([row.messageId])}
                              aria-label={`Remove ${row.label} from Studio`}
                              title="Remove from Studio (the email itself is not deleted)"
                            >
                              <X size={13} aria-hidden="true" />
                            </button>
                          </div>
                        );
                      })}
                    </div>

                    {/* Right: one focused email canvas */}
                    {activeRow && (
                      <div className="stack" style={{ gap: 12, minWidth: 0 }}>
                        <div
                          className="row"
                          style={{
                            justifyContent: "space-between",
                            gap: 10,
                            alignItems: "flex-start",
                            flexWrap: "wrap",
                          }}
                        >
                          <div style={{ minWidth: 0, flex: "1 1 200px" }}>
                            <div
                              className="strong"
                              style={{
                                fontSize: 16,
                                fontFamily: "var(--font-display)",
                                letterSpacing: "-0.02em",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                              title={activeRow.label}
                            >
                              {activeRow.label}
                            </div>
                            <div className="tiny muted" style={{ marginTop: 2 }}>
                              {activeRow.leadEmail || "No email address on file"}
                            </div>
                          </div>
                          <div className="row" style={{ gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
                            {activeRow.rewriteProof && <ProofBadge proof={activeRow.rewriteProof} />}
                            <button
                              type="button"
                              className={`btn btn-sm ${compareOriginal ? "segmented-on" : "btn-ghost"}`}
                              onClick={() => setCompareOriginal((v) => !v)}
                              aria-pressed={compareOriginal}
                              title="Show the original draft above the rewrite"
                            >
                              Compare original
                            </button>
                            {!editing ? (
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={busy}
                                onClick={() => {
                                  setEditSubject(activeRow.rewrittenSubject);
                                  setEditBody(activeRow.rewrittenBody);
                                  setEditingMessageId(activeRow.messageId);
                                  setEditing(true);
                                }}
                              >
                                <Edit3 size={12} aria-hidden="true" />
                                Edit
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                onClick={() => setEditing(false)}
                              >
                                Cancel edit
                              </button>
                            )}
                            {activeRow.versions.length > 1 && (
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost btn-icon"
                                onClick={() => setHistoryOpen(true)}
                                title="Version history"
                                aria-label="Version history"
                              >
                                <History size={12} aria-hidden="true" />
                              </button>
                            )}
                          </div>
                        </div>

                        {activeRow.blocker && (
                          <Banner tone="warn">
                            <strong>Blocked:</strong> {activeRow.blocker}. It is not counted as
                            ready and cannot be approved or scheduled.{" "}
                            <Link href="/leads" style={{ textDecoration: "underline" }}>
                              Fix the contact in Leads
                            </Link>
                            , then reload the Studio. Nothing was saved or sent.
                          </Banner>
                        )}

                        {holds[activeRow.messageId] && (
                          <Banner tone="warn">
                            <div className="stack" style={{ gap: 6 }}>
                              <div className="strong row" style={{ gap: 6, fontSize: 13.5 }}>
                                <ShieldCheck size={14} aria-hidden="true" />
                                Held by Gatekeeper — nothing was scheduled
                              </div>
                              <ul style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 3, fontSize: 13, lineHeight: 1.55 }}>
                                {holds[activeRow.messageId].slice(0, 3).map((reason, index) => (
                                  <li key={index}>
                                    {reason}
                                  </li>
                                ))}
                              </ul>
                              <div>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-primary"
                                  disabled={busy}
                                  onClick={() => void applyFixAndSchedule(activeRow.messageId)}
                                >
                                  {busyAction === `fix:${activeRow.messageId}` ? (
                                    <>
                                      <Loader2 size={12} className="spin" aria-hidden="true" />
                                      Fixing &amp; scheduling…
                                    </>
                                  ) : (
                                    "Apply fix & schedule"
                                  )}
                                </button>
                              </div>
                            </div>
                          </Banner>
                        )}

                        {activeRow.failureReason && !activeRow.blocker && !isReadyRow(activeRow) && (
                          <Banner tone={activeRow.effectiveStatus === "pending" ? "info" : "warn"}>
                            <strong>
                              {activeRow.effectiveStatus === "failed" ? "Rewrite failed:" : "Note:"}
                            </strong>{" "}
                            {activeRow.failureReason}
                          </Banner>
                        )}

                        {compareOriginal && (
                          <div
                            style={{
                              padding: 14,
                              borderRadius: "var(--radius)",
                              border: "1px solid var(--line-soft)",
                              background: "var(--surface-2)",
                            }}
                          >
                            <div className="tiny strong muted" style={{ marginBottom: 6 }}>
                              Original draft — kept until you approve the rewrite
                            </div>
                            <div className="strong" style={{ fontSize: 13.5, marginBottom: 6 }}>
                              {activeRow.originalSubject || "No subject yet"}
                            </div>
                            <div style={{ whiteSpace: "pre-wrap", lineHeight: 1.65, fontSize: 13.5 }}>
                              {activeRow.originalBody || "No body saved."}
                            </div>
                          </div>
                        )}

                        <div
                          style={{
                            padding: 18,
                            borderRadius: "var(--radius-lg)",
                            border: "1px solid var(--line)",
                            background: "var(--surface)",
                            boxShadow: "var(--shadow-card)",
                            minHeight: 220,
                          }}
                        >
                          {editing ? (
                            <div className="stack" style={{ gap: 10 }}>
                              <div className="field">
                                <label className="label" htmlFor="studio-edit-subject">
                                  Subject
                                </label>
                                <input
                                  id="studio-edit-subject"
                                  className="input"
                                  value={editSubject}
                                  onChange={(e) => setEditSubject(e.target.value)}
                                />
                              </div>
                              <div className="field">
                                <label className="label" htmlFor="studio-edit-body">
                                  Email
                                </label>
                                <textarea
                                  id="studio-edit-body"
                                  className="textarea"
                                  style={{ minHeight: 220 }}
                                  value={editBody}
                                  onChange={(e) => setEditBody(e.target.value)}
                                />
                              </div>
                            </div>
                          ) : hasRewriteCopy ? (
                            <>
                              {activeRow.subjectOptions.length > 0 && activeRow.effectiveStatus === "rewritten" && (
                                <div
                                  className="row"
                                  style={{ gap: 4, flexWrap: "wrap", marginBottom: 10, alignItems: "center" }}
                                >
                                  <span className="tiny muted">Subject options</span>
                                  {activeRow.subjectOptions.slice(0, 3).map((opt) => (
                                    <button
                                      key={opt}
                                      type="button"
                                      className={`btn btn-sm ${
                                        opt === activeRow.rewrittenSubject ? "segmented-on" : ""
                                      }`}
                                      aria-pressed={opt === activeRow.rewrittenSubject}
                                      disabled={busy}
                                      onClick={() =>
                                        void chooseSubject(
                                          activeRow.messageId,
                                          opt,
                                          activeRow.rewrittenBody,
                                        )
                                      }
                                    >
                                      {opt}
                                    </button>
                                  ))}
                                </div>
                              )}
                              <div
                                className="strong"
                                style={{ fontSize: 15, marginBottom: 10, lineHeight: 1.4 }}
                              >
                                {activeRow.rewrittenSubject || "No subject yet"}
                              </div>
                              <div style={{ whiteSpace: "pre-wrap", lineHeight: 1.7, fontSize: 14 }}>
                                {activeRow.rewrittenBody}
                              </div>
                            </>
                          ) : (
                            <div
                              className="stack"
                              style={{
                                gap: 8,
                                alignItems: "center",
                                justifyContent: "center",
                                textAlign: "center",
                                minHeight: 190,
                              }}
                            >
                              {isRewriting(activeRow.messageId) ||
                              activeRow.effectiveStatus === "pending" ? (
                                <Loader2 size={20} className="spin" aria-hidden="true" />
                              ) : (
                                <AlertTriangle size={20} aria-hidden="true" style={{ color: "var(--warn)" }} />
                              )}
                              <div className="strong" style={{ fontSize: 14 }}>
                                {isRewriting(activeRow.messageId)
                                  ? "Writing this email…"
                                  : activeRow.effectiveStatus === "pending"
                                    ? "Waiting its turn"
                                    : activeRow.effectiveStatus === "system_retry"
                                      ? "Something interrupted this — ready to retry"
                                      : activeRow.effectiveStatus === "skipped"
                                        ? "Skipped — no usable email address"
                                        : "No rewrite yet"}
                              </div>
                              <div className="tiny muted" style={{ maxWidth: 380, lineHeight: 1.6 }}>
                                {isRewriting(activeRow.messageId) || activeRow.effectiveStatus === "pending"
                                  ? "Based on the research we verified for this prospect. This takes a moment."
                                  : activeRow.failureReason ||
                                    "Use Rewrite again to write a fresh version from the verified research."}
                              </div>
                            </div>
                          )}
                        </div>

                        <div className="stack" style={{ gap: 8 }}>
                          {regenOpen && (
                            <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                              <input
                                className="input"
                                style={{ flex: 1, minWidth: 180 }}
                                placeholder="Optional note, e.g. shorter and warmer…"
                                value={regenInstruction}
                                onChange={(e) => setRegenInstruction(e.target.value)}
                                aria-label="Optional note for the rewrite"
                              />
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                disabled={busy}
                                onClick={() => void rewriteAgain()}
                              >
                                {busyAction === `regenerate:${activeRow.messageId}` ? (
                                  <>
                                    <Loader2 size={12} className="spin" aria-hidden="true" />
                                    Rewriting…
                                  </>
                                ) : (
                                  <>
                                    <Play size={12} aria-hidden="true" />
                                    Rewrite
                                  </>
                                )}
                              </button>
                            </div>
                          )}

                          <div
                            style={{
                              position: "sticky",
                              bottom: 0,
                              background: "var(--surface)",
                              borderTop: "1px solid var(--line)",
                              paddingTop: 10,
                              paddingBottom: 4,
                              display: "flex",
                              gap: 8,
                              alignItems: "center",
                              flexWrap: "wrap",
                            }}
                          >
                            {editing ? (
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                disabled={busy}
                                onClick={() => void saveEdit()}
                              >
                                {busyAction === `edit:${activeRow.messageId}` ? "Saving…" : "Save edit"}
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                disabled={busy || !isReadyRow(activeRow)}
                                onClick={() => void schedule([activeRow.messageId], "one")}
                                title="Save the rewrite, check it with Gatekeeper, and schedule it for their best send time"
                              >
                                {busyAction === `schedule:${activeRow.messageId}` ? (
                                  <>
                                    <Loader2 size={12} className="spin" aria-hidden="true" />
                                    Checking &amp; scheduling…
                                  </>
                                ) : (
                                  <>
                                    <CalendarClock size={13} aria-hidden="true" />
                                    Schedule this one
                                  </>
                                )}
                              </button>
                            )}

                            {!editing && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={busy || !isReadyRow(activeRow)}
                                onClick={() => void saveToApproved([activeRow.messageId], "one")}
                                title="Save the rewrite and move it to the Approved tab"
                              >
                                {busyAction === `approve:${activeRow.messageId}` ? (
                                  <>
                                    <Loader2 size={12} className="spin" aria-hidden="true" />
                                    Saving…
                                  </>
                                ) : (
                                  <>
                                    <Check size={13} aria-hidden="true" />
                                    Save this one to Approved
                                  </>
                                )}
                              </button>
                            )}

                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              disabled={busy || Boolean(activeRow.blocker)}
                              title={
                                activeRow.blocker
                                  ? "Rewriting cannot clear a blocked contact — fix it in Leads first"
                                  : "Write a fresh version of this email"
                              }
                              onClick={() => setRegenOpen((v) => !v)}
                              aria-expanded={regenOpen}
                            >
                              <Pencil size={12} aria-hidden="true" />
                              Rewrite again
                            </button>

                            <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                              {!editing && (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-ghost"
                                  disabled={busy || !hasRewriteCopy}
                                  onClick={() => void saveDraft()}
                                >
                                  {busyAction === `accept:${activeRow.messageId}` ? "Saving…" : "Keep as draft"}
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={busy}
                                onClick={() => void removeFromStudio([activeRow.messageId])}
                                title="Remove this card from the Studio. The email itself is not deleted."
                              >
                                <X size={12} aria-hidden="true" />
                                Remove from Studio
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={busy}
                                onClick={() => void skip()}
                                title="Skip this one for now, without changing the email"
                              >
                                Skip for now
                              </button>
                            </div>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </section>
      )}

      {/* Version History Modal */}
      <Modal
        open={historyOpen && Boolean(activeRow)}
        onClose={() => setHistoryOpen(false)}
        title={`Version history — ${activeRow?.label ?? ""}`}
        large
      >
        {activeRow && (
          <div className="stack" style={{ gap: 10, maxHeight: "65vh", overflowY: "auto" }}>
            {activeRow.versions
              .slice()
              .reverse()
              .map((v) => (
                <div
                  key={v.versionId}
                  style={{
                    padding: 14,
                    borderRadius: "var(--radius)",
                    border: "1px solid var(--line-soft)",
                    background: "var(--surface-2)",
                  }}
                >
                  <div className="row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
                    <div className="row" style={{ gap: 6 }}>
                      <Badge tone={v.source === "original" ? undefined : "info"}>
                        {v.source.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase())}
                      </Badge>
                      <span className="tiny muted">{new Date(v.createdAt).toLocaleString()}</span>
                      {v.instruction && <span className="tiny muted">Note: &ldquo;{v.instruction}&rdquo;</span>}
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={async () => {
                        try {
                          const res = await postAction("restore_version", {
                            messageId: activeRow.messageId,
                            versionId: v.versionId,
                          });
                          if ((res.updatedCount ?? 0) === 0) {
                            toast.info("Nothing restored", res.message ?? "That version is no longer available.");
                            return;
                          }
                          setHistoryOpen(false);
                          toast.success("Version restored");
                        } catch (err) {
                          setError(errorMessage(err));
                        }
                      }}
                    >
                      Restore this version
                    </button>
                  </div>
                  <div className="strong" style={{ fontSize: 13.5, marginBottom: 6 }}>
                    {v.subject}
                  </div>
                  <div style={{ whiteSpace: "pre-wrap", fontSize: 13.5, lineHeight: 1.65 }}>
                    {v.body}
                  </div>
                </div>
              ))}
          </div>
        )}
      </Modal>
    </>
  );
}

/** One status per queue row, in the same words as Email Review. */
function StatusBadge({
  status,
  rewriting,
  held,
  blocked,
}: {
  status: RewriteItemStatus;
  rewriting: boolean;
  held?: boolean;
  blocked?: boolean;
}) {
  if (rewriting) {
    return (
      <span className="badge" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
        <Loader2 size={10} className="spin" aria-hidden="true" />
        Rewriting…
      </span>
    );
  }
  if (blocked && status !== "accepted") return <Badge tone="bad">Blocked</Badge>;
  if (status === "rewritten") return <Badge tone={held ? "warn" : "ok"}>{held ? "Needs fixes" : "Ready"}</Badge>;
  if (status === "accepted") return <Badge tone="info">Saved</Badge>;
  if (status === "skipped") return <Badge>Skipped</Badge>;
  if (
    status === "system_retry" ||
    status === "failed" ||
    status === "rejected" ||
    status === "needs_attention" ||
    status === "held_by_gatekeeper"
  ) {
    return <Badge tone="warn">Needs retry</Badge>;
  }
  return <Badge>Waiting</Badge>;
}

/**
 * The 2-second trust check: exactly which live URL, hook and proof point the
 * rewrite was built from. Collapsed by default so it never clutters the card.
 */
function ProofBadge({ proof }: { proof: RewriteProofReceipt }) {
  const liveCopy =
    proof.liveCheck === "reachable"
      ? "Website re-checked"
      : proof.liveCheck === "unreachable"
        ? "Website unreachable; saved research used"
        : "No website on file";
  return (
    <details className="proof-badge">
      <summary title={`${liveCopy} · ${new Date(proof.verifiedAt).toLocaleString()}`}>
        {proof.researchStatus === "verified"
          ? "✓ Research verified"
          : proof.researchStatus === "not_checked"
            ? "Research not checked"
            : "Research limited"}
      </summary>
      <div className="proof-badge-body tiny">
        <div>
          <strong>Website check:</strong> {liveCopy}
        </div>
        <div>
          <strong>Source:</strong>{" "}
          {proof.sourceUrl ? (
            <a href={proof.sourceUrl} target="_blank" rel="noreferrer">
              {proof.sourceUrl.replace(/^https?:\/\//, "")}
            </a>
          ) : (
            "no website on file"
          )}
        </div>
        <div>
          <strong>Opening hook:</strong>{" "}
          {proof.confirmedHook ??
            (proof.researchStatus === "verified"
              ? "None — opening written from verified facts"
              : "None verified")}
        </div>
        <div>
          <strong>Issue found{proof.issueSeverity ? ` (${proof.issueSeverity})` : ""}:</strong>{" "}
          {proof.confirmedIssue ?? "None cited"}
          {proof.issueProof ? ` — ${proof.issueProof}` : ""}
        </div>
        <div>
          <strong>Contact name:</strong>{" "}
          {proof.nameProofStatus === "verified"
            ? "Verified on their website"
            : "Not verified — a safe greeting was used"}
        </div>
      </div>
    </details>
  );
}
