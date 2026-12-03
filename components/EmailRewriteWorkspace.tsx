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
import {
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
import { useToast } from "./Feedback";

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

type StatusFilter = "all" | "ready" | "pending" | "gatekeeper" | "retry";

interface ActionResponse {
  workspace: EmailRewriteWorkspaceState;
  targetIds?: string[];
  updatedCount?: number;
  outcome?: "ready" | "held_by_gatekeeper" | "auto_deleted";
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
  onOpenHeldByGatekeeper,
}: EmailRewriteWorkspaceProps) {
  const toast = useToast();

  const [workspace, setWorkspace] = useState<EmailRewriteWorkspaceState | null>(null);
  const [job, setJob] = useState<BackgroundJobRecord | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  /** Rows ticked for the bulk "Remove Selected" action (workspace only). */
  const [selectedQueueIds, setSelectedQueueIds] = useState<string[]>([]);
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  const [compareOriginal, setCompareOriginal] = useState(false);
  const [insightsOpen, setInsightsOpen] = useState(false);
  const [editing, setEditing] = useState(false);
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
  /** Hard 3-strike circuit breaker banner when AI providers/system error repeatedly. */
  const [circuitPaused, setCircuitPaused] = useState<{ reason: string; consecutive: number } | null>(
    null,
  );
  /** Gatekeeper hold reasons, keyed by message id (saved + approved, not scheduled). */
  const [holds, setHolds] = useState<Record<string, string[]>>({});
  const [queue, setQueue] = useState<{ index: number; total: number; messageId: string | null; label: string } | null>(
    null,
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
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
  const [autoDeleteUnfixable, setAutoDeleteUnfixable] = useState(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem("rewrite:auto-delete-unfixable") === "true";
    } catch {
      return false;
    }
  });

  const toggleAutoDeleteUnfixable = (enabled: boolean) => {
    setAutoDeleteUnfixable(enabled);
    try {
      window.localStorage.setItem("rewrite:auto-delete-unfixable", String(enabled));
    } catch {
      /* local preference is optional */
    }
  };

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

  const loadState = useCallback(async () => {
    try {
      const res = await authedGet<{
        job: BackgroundJobRecord | null;
        workspace: EmailRewriteWorkspaceState;
      }>("/api/ai/review-rewrite");
      setJob(res.job);
      setWorkspace(res.workspace);
    } catch (err) {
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

  const rows: StudioRow[] = useMemo(() => {
    const raw = Object.values(workspace?.itemsByMessageId ?? {});
    raw.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return raw.map((item) => {
      const localFailure = itemFailures[item.messageId];
      const settled =
        item.status === "rewritten" ||
        item.status === "accepted" ||
        item.status === "held_by_gatekeeper";
      const effectiveStatus: RewriteItemStatus =
        localFailure && !settled
          ? localFailure.isSystemError
            ? "system_retry"
            : "held_by_gatekeeper"
          : item.status;
      return {
        ...item,
        label: studioProspectLabel({
          business: item.business,
          email: item.leadEmail,
        }),
        effectiveStatus,
        failureReason: localFailure && !settled ? localFailure.reason : item.statusReason,
      };
    });
  }, [workspace, itemFailures]);

  // Keep /review's direct-entry badge in step with what is actually queued.
  useEffect(() => {
    onQueueCountChange?.(rows.length);
  }, [rows.length, onQueueCountChange]);

  const counts = useMemo(() => {
    const c = { ready: 0, pending: 0, gatekeeper: 0, retry: 0, saved: 0 };
    for (const row of rows) {
      if (row.effectiveStatus === "rewritten") c.ready += 1;
      else if (row.effectiveStatus === "accepted") c.saved += 1;
      else if (row.effectiveStatus === "system_retry") c.retry += 1;
      else if (
        row.effectiveStatus === "held_by_gatekeeper" ||
        row.effectiveStatus === "failed" ||
        row.effectiveStatus === "rejected" ||
        row.effectiveStatus === "needs_attention"
      ) {
        c.gatekeeper += 1;
      } else {
        c.pending += 1;
      }
    }
    return c;
  }, [rows]);

  const filteredRows = useMemo(() => {
    if (statusFilter === "all") return rows;
    if (statusFilter === "ready") return rows.filter((r) => r.effectiveStatus === "rewritten");
    if (statusFilter === "pending") return rows.filter((r) => r.effectiveStatus === "pending");
    if (statusFilter === "retry") return rows.filter((r) => r.effectiveStatus === "system_retry");
    return rows.filter(
      (r) =>
        r.effectiveStatus === "held_by_gatekeeper" ||
        r.effectiveStatus === "failed" ||
        r.effectiveStatus === "rejected" ||
        r.effectiveStatus === "needs_attention",
    );
  }, [rows, statusFilter]);

  const activeRow: StudioRow | null = useMemo(() => {
    if (filteredRows.length === 0) return null;
    return filteredRows.find((r) => r.messageId === activeMessageId) ?? filteredRows[0];
  }, [filteredRows, activeMessageId]);

  const readyIds = useMemo(
    () => rows.filter((r) => r.effectiveStatus === "rewritten").map((r) => r.messageId),
    [rows],
  );

  /** Everything Retry Remaining should pick up, in queue order. */
  const retryTargets = useMemo(
    () =>
      rows
        .filter(
          (r) =>
            r.effectiveStatus === "pending" ||
            r.effectiveStatus === "system_retry" ||
            r.effectiveStatus === "needs_attention" ||
            r.effectiveStatus === "failed" ||
            (r.effectiveStatus === "rewritten" && r.check?.passed === false),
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
      opts?: { healing?: boolean },
    ): Promise<ActionResponse> => {
      const controller = new AbortController();
      if (opts?.healing) healingAbortRef.current = controller;
      const request = () =>
        authedPost<ActionResponse>(
          "/api/ai/review-rewrite/action",
          { action, ...payload },
          opts?.healing ? { retryTransient: false } : undefined,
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
      opts?: { instruction?: string; autoDeleteUnfixable?: boolean; holdFailures?: boolean },
    ) => {
      if (targets.length === 0) return;
      const runId = activeRunIdRef.current + 1;
      activeRunIdRef.current = runId;
      stopRequestedRef.current = false;
      setError(null);
      setCircuitPaused(null);
      setItemFailures({});
      setBusyAction("queue");
      setQueue({ index: 0, total: targets.length, messageId: null, label: targets[0]?.label ?? "" });
      const holdRequests: Promise<unknown>[] = [];
      let heldAny = false;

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
          // Server regenerate runs verification, compact rewrite, $0 repairs,
          // up to 3 focused Gatekeeper repair loops, and Held-by-Gatekeeper persistence.
          const res = await authedPost<ActionResponse>(
            "/api/ai/review-rewrite/action",
            {
              action: "regenerate",
              messageId,
              instruction: opts?.instruction || undefined,
              autoDeleteUnfixable: opts?.autoDeleteUnfixable ?? autoDeleteUnfixable,
            },
            { retryTransient: false, signal },
          );
          if (activeRunIdRef.current !== runId) return;
          if (res.workspace) setWorkspace(res.workspace);
          const current = res.workspace?.itemsByMessageId[messageId];
          if (res.outcome === "held_by_gatekeeper" || current?.status === "held_by_gatekeeper") {
            heldAny = true;
          } else if (opts?.holdFailures && current?.status === "needs_attention") {
            heldAny = true;
            await authedPost<ActionResponse>("/api/ai/review-rewrite/action", {
              action: "hold",
              messageId,
              reason: current.statusReason || "Rewrite failed Gatekeeper verification.",
            });
          }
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
          if (!isSystemError && opts?.holdFailures) {
            heldAny = true;
            holdRequests.push(
              authedPost<ActionResponse>("/api/ai/review-rewrite/action", {
                action: "hold",
                messageId,
                reason,
              }).catch(() => undefined),
            );
          }
        },
        onCircuitOpen: ({ reason, consecutive }) => {
          setCircuitPaused({ reason, consecutive });
        },
      });

      if (opts?.holdFailures) {
        await Promise.allSettled(holdRequests);
      }
      if (heldAny || opts?.holdFailures) {
        await onAcceptedChanges();
      }
      if (activeRunIdRef.current !== runId) return;
      setQueue(null);
      setBusyAction(null);
      if (result.paused) {
        toast.info("Rewrite Studio paused", result.pauseReason ?? "Temporary AI/provider errors reached the safety limit.");
      } else if (result.stopped) {
        toast.info(
          "Queue stopped",
          `${result.done} rewritten · ${result.failed} failed. Nothing else was sent to the AI.`,
        );
      } else if (result.failed > 0) {
        toast.info(
          `Finished ${result.total} email${result.total === 1 ? "" : "s"}`,
          `${result.done} ready · ${result.failed} failed — use Retry Remaining for just those.`,
        );
      } else {
        toast.success(
          `Finished ${result.total} email${result.total === 1 ? "" : "s"}`,
          "Every rewrite is ready to approve.",
        );
      }
    },
    [autoDeleteUnfixable, onAcceptedChanges, toast],
  );

  const stopQueue = useCallback(() => {
    stopRequestedRef.current = true;
  }, []);

  /**
   * Load explicit emails into the Studio and start writing immediately. This is
   * the only rewrite entry: there is no scope/preflight modal in front of it.
   */
  const enqueueAndRun = useCallback(
    async (ids: string[], opts?: { autoDeleteUnfixable?: boolean; holdFailures?: boolean }) => {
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
          autoDeleteUnfixable: opts?.autoDeleteUnfixable ?? autoDeleteUnfixable,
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
          autoDeleteUnfixable: opts?.autoDeleteUnfixable,
          holdFailures: opts?.holdFailures,
        });
      } catch (err) {
        setError(errorMessage(err));
        setBusyAction(null);
      }
    },
    [autoDeleteUnfixable, batchInstruction, startQueue, toast],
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
      if (ids.length > 0) {
        void enqueueAndRun(ids, {
          autoDeleteUnfixable: preflightTrigger.campaignBatch ? false : undefined,
          holdFailures: preflightTrigger.campaignBatch,
        });
      }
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
          { retryTransient: false, signal },
        );
        if (activePromoteRunIdRef.current !== runId) {
          return { state: "already_finalized" };
        }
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
    if (held.length > 0) {
      toast.success(
        `✓ ${moved} email${moved === 1 ? "" : "s"} verified & moved to ${destination} · ${held.length} held (${held[0].reason})${prunedNote}`,
      );
    } else if (moved > 0) {
      toast.success(
        `✓ All ${moved} email${moved === 1 ? "" : "s"} verified and moved to ${destination}${prunedNote}`,
      );
    } else if (pruned > 0) {
      toast.info(`Removed ${pruned} already finalized email${pruned === 1 ? "" : "s"} from Studio.`);
    } else if (failedExhausted.length > 0) {
      toast.info("Needs another try", `${failedExhausted.length} email${failedExhausted.length === 1 ? "" : "s"} failed after 8 attempts.`);
    } else {
      toast.info("Nothing to save", "Those emails are no longer in the Studio.");
    }
  };

  const stopPromotion = useCallback(() => {
    promoteStopRef.current = true;
    activePromoteRunIdRef.current += 1;
    setPromotion(null);
    setBusyAction(null);
  }, []);

  /** Save to Approved (single or all ready) — auto-fixes until it passes. */
  const saveToApproved = async (ids: string[], kind: "one" | "all") => {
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
          "It will send in the prospect's local prime window.",
        );
      } else if (held.length > 0) {
        setHolds((prev) => {
          const next = { ...prev };
          for (const entry of held) next[entry.id] = entry.reasons;
          return next;
        });
        toast.info("Still held", held[0]?.reasons[0] ?? "The copy still needs a real fix.");
      } else {
        toast.info("Saved, not scheduled", "Press Schedule again to finish.");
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
        toast.info("Still held", "The Gatekeeper needs a real fix: check the contact and the copy.");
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
      setEditing(false);
      const pruned = res.alreadyFinalizedIds ?? [];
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
    if (!activeRow) return;
    setBusyAction(`edit:${activeRow.messageId}`);
    setError(null);
    try {
      await postAction("edit", {
        messageId: activeRow.messageId,
        subject: editSubject,
        body: editBody,
      });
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
      const count = res.updatedIds?.length ?? unique.length;
      if (count > 0) {
        toast.info(
          `Removed ${count} email${count === 1 ? "" : "s"} from Studio`,
          "The emails themselves are untouched — remove only clears this working queue.",
        );
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const clearStudioQueue = () => void removeFromStudio(rows.map((row) => row.messageId));

  const rewriteAgain = async () => {
    if (!activeRow) return;
    setBusyAction(`regenerate:${activeRow.messageId}`);
    setError(null);
    try {
      await postAction(
        "regenerate",
        {
          messageId: activeRow.messageId,
          instruction: regenInstruction.trim() || undefined,
        },
        { healing: true },
      );
      setHolds((prev) => {
        const next = { ...prev };
        delete next[activeRow.messageId];
        return next;
      });
      setRegenOpen(false);
      setRegenInstruction("");
      toast.success("Email rewritten");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const busy = busyAction !== null;
  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);
  const isReadyRow = (row: StudioRow | null) =>
    Boolean(row && (row.effectiveStatus === "rewritten" || row.effectiveStatus === "accepted"));
  const hasRewriteCopy = Boolean(
    activeRow?.rewrittenBody?.trim() && activeRow.rewrittenBody !== activeRow.originalBody,
  );

  const headerStatus = queueRunning
    ? `Rewriting ${Math.max(1, queue!.index)} of ${queue!.total}${queue!.label ? `: ${queue!.label}` : "…"}`
    : activeRunning && job
      ? `${job.currentStep || "Rewriting…"} · ${job.progressPct}%`
      : rows.length === 0
        ? "Nothing queued — load a batch to start."
        : `${counts.ready} ready · ${counts.pending} pending · ${counts.gatekeeper} sent to Gatekeeper${counts.retry > 0 ? ` · ${counts.retry} retry` : ""}`;

  const progressPct = queueRunning
    ? Math.round(((Math.max(1, queue!.index) - 1) / Math.max(1, queue!.total)) * 100)
    : activeRunning && job
      ? job.progressPct
      : null;

  const filterPills: Array<[StatusFilter, string, number]> = [
    ["all", "All", rows.length],
    ["ready", "Ready", counts.ready],
    ["pending", "Pending", counts.pending],
    ["gatekeeper", "Sent to Gatekeeper", counts.gatekeeper],
    ["retry", "System / Retry", counts.retry],
  ];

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

      {circuitPaused && (
        <div style={{ marginBottom: 12 }}>
          <Banner tone="warn">
            <div className="row" style={{ gap: 10, justifyContent: "space-between", alignItems: "center", width: "100%", flexWrap: "wrap" }}>
              <span style={{ flex: "1 1 260px" }}>
                <strong>Paused after {circuitPaused.consecutive} consecutive AI errors:</strong>{" "}
                {circuitPaused.reason}. Click Resume when ready.
              </span>
              {retryTargets.length > 0 && !queueRunning && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => void enqueueAndRun(retryTargets.map((t) => t.messageId))}
                >
                  Resume ({retryTargets.length})
                </button>
              )}
            </div>
          </Banner>
        </div>
      )}

      {error && (
        <div style={{ marginBottom: 12 }}>
          <Banner tone="bad">{error}</Banner>
        </div>
      )}

      {showPanel && (
        <section className="card" style={{ padding: 0 }}>
          {/* Sticky header: title + status on the left, at most three controls on the right. */}
          <div
            style={{
              position: "sticky",
              top: 0,
              zIndex: 5,
              background: "var(--surface)",
              borderBottom: "1px solid var(--line)",
              borderTopLeftRadius: 12,
              borderTopRightRadius: 12,
              padding: "14px 18px 10px",
            }}
          >
            <div
              className="row"
              style={{ justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}
            >
              <div style={{ minWidth: 0, flex: "1 1 220px" }}>
                <div className="strong" style={{ fontSize: 16, lineHeight: 1.3 }}>
                  Rewrite Studio
                </div>
                <div
                  className="tiny muted"
                  style={{ marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  title={headerStatus}
                >
                  {headerStatus}
                </div>
              </div>
              <div className="row" style={{ gap: 8, flexWrap: "wrap", flexShrink: 0 }}>
                <label className="tiny row" style={{ gap: 6, cursor: "pointer" }} title="Permanently remove only emails with a confirmed permanent contact blocker after all automatic recovery attempts">
                  <input
                    type="checkbox"
                    checked={autoDeleteUnfixable}
                    onChange={(event) => toggleAutoDeleteUnfixable(event.target.checked)}
                  />
                  Auto-delete unfixable emails: {autoDeleteUnfixable ? "ON" : "OFF"}
                </label>
                {queueRunning || promotion ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ height: 36 }}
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
                        className="btn btn-sm btn-primary"
                        style={{ height: 36 }}
                        disabled={busy || activeRunning}
                        onClick={() => (void schedule(readyIds, "all"))}
                        title="Saves every ready rewrite, checks it with the Gatekeeper and puts it in the prospect's prime window"
                      >
                        {busyAction === "schedule_all" ? (
                          <>
                            <Loader2 size={12} className="spin" aria-hidden="true" />
                            Checking Gatekeeper &amp; scheduling…
                          </>
                        ) : (
                          <>
                            <CalendarClock size={13} aria-hidden="true" />
                            Schedule All Ready ({counts.ready})
                          </>
                        )}
                      </button>
                    )}
                    {counts.ready > 0 && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ height: 36 }}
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
                            Save All to Approved ({counts.ready})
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
                                label: `Retry Remaining (${retryTargets.length})`,
                                onSelect: () =>
                                  void enqueueAndRun(retryTargets.map((t) => t.messageId)),
                                disabled: busy || activeRunning,
                                title: "Rewrites every pending and failed email, one at a time",
                              },
                            ]
                          : []),
                        {
                          label: "Clear Studio Queue",
                          onSelect: clearStudioQueue,
                          disabled: busy || activeRunning || rows.length === 0,
                          title:
                            "Removes every card from this working queue. The emails stay in Review.",
                        },
                      ]}
                    />
                  </>
                )}
              </div>
            </div>
            {progressPct !== null && (
              <div
                style={{
                  marginTop: 9,
                  height: 3,
                  borderRadius: 999,
                  background: "var(--line)",
                  overflow: "hidden",
                }}
                role="progressbar"
                aria-label="Rewrite progress"
                aria-valuenow={progressPct}
              >
                <div
                  style={{
                    height: "100%",
                    width: `${Math.max(3, progressPct)}%`,
                    background: "var(--teal, #20ccc8)",
                    transition: "width 0.3s ease",
                  }}
                />
              </div>
            )}
          </div>

          <div style={{ padding: "12px 18px 16px" }}>
            {workspace?.pausedForQuota && workspace.pausedMessage && (
              <div style={{ marginBottom: 12 }}>
                <Banner tone="warn">{workspace.pausedMessage}</Banner>
              </div>
            )}

            {(workspace?.autoDeleted?.length ?? 0) > 0 && (
              <Banner tone="warn">
                <div className="stack" style={{ gap: 4 }}>
                  <strong>Auto-Deleted ({workspace?.autoDeleted?.length ?? 0})</strong>
                  {workspace?.autoDeleted?.slice(-5).reverse().map((entry) => (
                    <span key={`${entry.messageId}:${entry.deletedAt}`} className="tiny">
                      {entry.prospect}: {entry.reason}
                    </span>
                  ))}
                </div>
              </Banner>
            )}

            {workspace?.crossLeadSummary && (
              <div style={{ marginBottom: 10 }}>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  style={{ height: 28, fontSize: 12, padding: "0 8px" }}
                  onClick={() => setInsightsOpen((v) => !v)}
                  aria-expanded={insightsOpen}
                >
                  Insights
                  <ChevronDown
                    size={12}
                    aria-hidden="true"
                    style={{
                      marginLeft: 4,
                      transform: insightsOpen ? "rotate(180deg)" : "none",
                      transition: "transform 0.15s ease",
                    }}
                  />
                </button>
                {insightsOpen && (
                  <div
                    style={{
                      marginTop: 8,
                      padding: 12,
                      borderRadius: 10,
                      background: "var(--surface-2)",
                      border: "1px solid var(--line)",
                    }}
                  >
                    <div className="tiny muted" style={{ marginBottom: 8 }}>
                      {workspace.crossLeadSummary.label}
                    </div>
                    {workspace.crossLeadSummary.patterns.map((p, idx) => (
                      <div key={idx} className="tiny" style={{ marginBottom: 6 }}>
                        <strong>{p.segment}:</strong> {p.pattern} —{" "}
                        <span className="muted">{p.explanation}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {(workspace?.kbGaps.length ?? 0) > 0 && (
              <div
                style={{
                  marginBottom: 12,
                  padding: 12,
                  borderRadius: 10,
                  background: "var(--surface-2)",
                  border: "1px solid var(--line)",
                }}
              >
                <div className="row" style={{ justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                  <span className="strong tiny">Knowledge Base gaps ({workspace!.kbGaps.length})</span>
                  <Link href="/knowledge" className="tiny" style={{ textDecoration: "underline" }}>
                    Fix in Knowledge Base
                  </Link>
                </div>
                <ul className="tiny" style={{ paddingLeft: 16, margin: 0 }}>
                  {workspace!.kbGaps.slice(0, 3).map((g) => (
                    <li key={g.key} style={{ marginBottom: 4 }}>
                      <strong>{g.label}:</strong> <span className="muted">{g.promptToFill}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {rows.length === 0 ? (
              <div
                className="stack"
                style={{
                  gap: 10,
                  padding: "26px 18px",
                  border: "1px dashed var(--line)",
                  borderRadius: 12,
                  alignItems: "center",
                  textAlign: "center",
                }}
              >
                <PenLine size={22} aria-hidden="true" />
                <div className="strong" style={{ fontSize: 14 }}>
                  Nothing queued yet
                </div>
                <div className="tiny muted" style={{ maxWidth: 420 }}>
                  Load a batch and the Studio writes each email from verified research, one at a time. Close this
                  drawer any time — the queue is saved and waiting here when you come back.
                </div>
                <input
                  className="input"
                  style={{ maxWidth: 420, width: "100%", height: 34, fontSize: 12.5 }}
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
                      <>Load Next {BATCH_SIZES[0]}</>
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
                        : `Load the ${selectedIds.length} selected email(s)`
                    }
                  >
                    Load Selected ({selectedIds.length})
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={busy}
                    onClick={() => void loadNext(BATCH_SIZES[1])}
                  >
                    Load Next {BATCH_SIZES[1]}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div
                  className="row"
                  style={{
                    gap: 6,
                    marginBottom: 12,
                    flexWrap: "nowrap",
                    overflowX: "auto",
                    paddingBottom: 2,
                  }}
                >
                  {filterPills.map(([key, text, count]) => (
                    <button
                      key={key}
                      type="button"
                      className={`btn btn-sm ${statusFilter === key ? "btn-primary" : "btn-ghost"}`}
                      style={{ whiteSpace: "nowrap" }}
                      onClick={() => setStatusFilter(key)}
                    >
                      {text} ({count})
                    </button>
                  ))}
                </div>

                {statusFilter === "gatekeeper" && counts.gatekeeper > 0 && onOpenHeldByGatekeeper && (
                  <div
                    className="row"
                    style={{
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 8,
                      flexWrap: "wrap",
                      padding: "8px 10px",
                      marginBottom: 10,
                      borderRadius: 8,
                      border: "1px solid var(--line)",
                      background: "var(--surface-2)",
                    }}
                  >
                    <span className="tiny muted">
                      These emails hit a verified blocker after auto-fix and were handed to Gatekeeper for human judgment.
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={onOpenHeldByGatekeeper}
                    >
                      Review in Held by Gatekeeper →
                    </button>
                  </div>
                )}

                {selectedQueueIds.length > 0 && (
                  <div
                    className="row"
                    style={{ gap: 8, alignItems: "center", marginBottom: 8, flexWrap: "wrap" }}
                  >
                    <span className="tiny muted">{selectedQueueIds.length} selected</span>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      style={{ height: 28, fontSize: 12 }}
                      disabled={busy}
                      onClick={() => void removeFromStudio(selectedQueueIds)}
                      title="Removes only these cards from the Studio. The emails stay in Review."
                    >
                      {busyAction === "remove" ? (
                        <>
                          <Loader2 size={12} className="spin" aria-hidden="true" />
                          Removing…
                        </>
                      ) : (
                        <>Remove Selected ({selectedQueueIds.length})</>
                      )}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      style={{ height: 28, fontSize: 12 }}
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
                      border: "1px dashed var(--line)",
                      borderRadius: 10,
                    }}
                  >
                    Nothing in this filter — pick another one.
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
                              borderRadius: 10,
                              border: `1.5px solid ${selected ? "var(--teal, #20ccc8)" : "var(--line)"}`,
                              background: selected ? "var(--accent-soft)" : "var(--surface)",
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
                                  className="strong tiny"
                                  style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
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
                                {row.rewrittenSubject || row.originalSubject || "(no subject)"}
                              </div>
                              {row.failureReason &&
                                row.effectiveStatus !== "rewritten" &&
                                row.effectiveStatus !== "accepted" && (
                                  <div
                                    className="tiny"
                                    title={row.failureReason}
                                    style={{
                                      marginTop: 3,
                                      color:
                                        row.effectiveStatus === "system_retry"
                                          ? "var(--warn, #d97706)"
                                          : "var(--bad, #dc2626)",
                                      overflow: "hidden",
                                      textOverflow: "ellipsis",
                                      whiteSpace: "nowrap",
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
                                fontSize: 15,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                              title={activeRow.label}
                            >
                              {activeRow.label}
                            </div>
                            <div className="tiny muted" style={{ marginTop: 2 }}>
                              {activeRow.leadEmail || "no email address on file"}
                            </div>
                          </div>
                          <div className="row" style={{ gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
                            {activeRow.rewriteProof && <ProofBadge proof={activeRow.rewriteProof} />}
                            <button
                              type="button"
                              className={`btn btn-sm ${compareOriginal ? "btn-primary" : "btn-ghost"}`}
                              onClick={() => setCompareOriginal((v) => !v)}
                              aria-pressed={compareOriginal}
                              title="Show the original email next to the rewrite"
                            >
                              Compare Original
                            </button>
                            {!editing ? (
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={busy}
                                onClick={() => {
                                  setEditSubject(activeRow.rewrittenSubject);
                                  setEditBody(activeRow.rewrittenBody);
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
                                className="btn btn-sm btn-ghost"
                                onClick={() => setHistoryOpen(true)}
                                title="Version history"
                                aria-label="Version history"
                              >
                                <History size={12} aria-hidden="true" />
                              </button>
                            )}
                          </div>
                        </div>

                        {promoteHolds[activeRow.messageId] && (
                          <Banner tone="warn">
                            <strong>Not saved:</strong> {promoteHolds[activeRow.messageId]}
                          </Banner>
                        )}

                        {holds[activeRow.messageId] && (
                          <Banner tone="warn">
                            <div className="stack" style={{ gap: 6 }}>
                              <div className="strong row" style={{ gap: 6 }}>
                                <ShieldCheck size={13} aria-hidden="true" />
                                Gatekeeper held this email — nothing was scheduled
                              </div>
                              <ul style={{ margin: 0, paddingLeft: 18 }}>
                                {holds[activeRow.messageId].slice(0, 3).map((reason, index) => (
                                  <li key={index} className="tiny">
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
                                    "Apply Fix & Schedule"
                                  )}
                                </button>
                              </div>
                            </div>
                          </Banner>
                        )}

                        {activeRow.failureReason && !isReadyRow(activeRow) && (
                          <Banner tone={activeRow.effectiveStatus === "pending" ? "info" : "warn"}>
                            <strong>{activeRow.effectiveStatus === "failed" ? "Failed:" : "Note:"}</strong>{" "}
                            {activeRow.failureReason}
                          </Banner>
                        )}

                        {compareOriginal && (
                          <div
                            style={{
                              padding: 12,
                              borderRadius: 10,
                              border: "1px solid var(--line)",
                              background: "var(--surface-2)",
                            }}
                          >
                            <div className="tiny strong muted" style={{ marginBottom: 6 }}>
                              ORIGINAL — preserved until you approve
                            </div>
                            <div className="strong" style={{ fontSize: 13, marginBottom: 6 }}>
                              {activeRow.originalSubject || "(no subject)"}
                            </div>
                            <div className="tiny" style={{ whiteSpace: "pre-wrap", lineHeight: 1.6 }}>
                              {activeRow.originalBody || "(no body)"}
                            </div>
                          </div>
                        )}

                        <div
                          style={{
                            padding: 14,
                            borderRadius: 10,
                            border: "1px solid var(--teal, #20ccc8)",
                            background: "var(--surface)",
                            minHeight: 220,
                          }}
                        >
                          {editing ? (
                            <div className="stack" style={{ gap: 8 }}>
                              <input
                                className="input"
                                value={editSubject}
                                onChange={(e) => setEditSubject(e.target.value)}
                                aria-label="Subject"
                              />
                              <textarea
                                className="textarea"
                                style={{ minHeight: 220 }}
                                value={editBody}
                                onChange={(e) => setEditBody(e.target.value)}
                                aria-label="Email body"
                              />
                            </div>
                          ) : hasRewriteCopy ? (
                            <>
                              {activeRow.subjectOptions.length > 0 && activeRow.effectiveStatus === "rewritten" && (
                                <div
                                  className="row"
                                  style={{ gap: 4, flexWrap: "wrap", marginBottom: 10, alignItems: "center" }}
                                >
                                  <span className="tiny muted">Subject:</span>
                                  {activeRow.subjectOptions.slice(0, 3).map((opt) => (
                                    <button
                                      key={opt}
                                      type="button"
                                      className={`btn btn-sm ${
                                        opt === activeRow.rewrittenSubject ? "btn-primary" : "btn-ghost"
                                      }`}
                                      style={{ padding: "2px 8px", fontSize: 11.5 }}
                                      disabled={busy}
                                      onClick={() =>
                                        void postAction("edit", {
                                          messageId: activeRow.messageId,
                                          subject: opt,
                                          body: activeRow.rewrittenBody,
                                        })
                                      }
                                    >
                                      {opt}
                                    </button>
                                  ))}
                                </div>
                              )}
                              <div className="strong" style={{ fontSize: 14, marginBottom: 8 }}>
                                {activeRow.rewrittenSubject || "(no subject)"}
                              </div>
                              <div style={{ whiteSpace: "pre-wrap", lineHeight: 1.68, fontSize: 13.5 }}>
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
                                <AlertTriangle size={20} aria-hidden="true" />
                              )}
                              <div className="strong" style={{ fontSize: 13.5 }}>
                                {isRewriting(activeRow.messageId)
                                  ? "Writing fresh email from verified research…"
                                  : activeRow.effectiveStatus === "pending"
                                    ? "Waiting in queue…"
                                    : activeRow.effectiveStatus === "system_retry"
                                      ? "Temporary AI/network error — ready to retry"
                                      : activeRow.effectiveStatus === "held_by_gatekeeper" ||
                                          activeRow.effectiveStatus === "needs_attention"
                                        ? "Sent to Held by Gatekeeper"
                                        : "No rewrite yet"}
                              </div>
                              <div className="tiny muted" style={{ maxWidth: 380 }}>
                                {isRewriting(activeRow.messageId) || activeRow.effectiveStatus === "pending"
                                  ? "Grounded in live research and your Knowledge Base — this takes a moment."
                                  : activeRow.failureReason ||
                                    "Use Rewrite Again to write a fresh email from verified research."}
                              </div>
                            </div>
                          )}
                        </div>

                        <div className="stack" style={{ gap: 8 }}>
                          {regenOpen && (
                            <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                              <input
                                className="input"
                                style={{ flex: 1, minWidth: 180, height: 34, fontSize: 12.5 }}
                                placeholder="Optional tweak…"
                                value={regenInstruction}
                                onChange={(e) => setRegenInstruction(e.target.value)}
                                aria-label="Optional tweak for the rewrite"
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
                                    Running…
                                  </>
                                ) : (
                                  <>
                                    <Play size={12} aria-hidden="true" />
                                    Run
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
                                title="Saves the rewrite, checks it with the Gatekeeper and schedules it in the prospect's prime window"
                              >
                                {busyAction === `schedule:${activeRow.messageId}` ? (
                                  <>
                                    <Loader2 size={12} className="spin" aria-hidden="true" />
                                    Checking &amp; scheduling…
                                  </>
                                ) : (
                                  <>
                                    <CalendarClock size={13} aria-hidden="true" />
                                    Schedule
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
                                title="Saves the rewrite and moves it to the Approved tab"
                              >
                                {busyAction === `approve:${activeRow.messageId}` ? (
                                  <>
                                    <Loader2 size={12} className="spin" aria-hidden="true" />
                                    Saving…
                                  </>
                                ) : (
                                  <>
                                    <Check size={13} aria-hidden="true" />
                                    Save to Approved
                                  </>
                                )}
                              </button>
                            )}

                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              disabled={busy}
                              onClick={() => setRegenOpen((v) => !v)}
                              aria-expanded={regenOpen}
                            >
                              <Pencil size={12} aria-hidden="true" />
                              Rewrite Again
                            </button>

                            <div className="row" style={{ gap: 6, marginLeft: "auto" }}>
                              {!editing && (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-ghost"
                                  disabled={busy || !hasRewriteCopy}
                                  onClick={() => void saveDraft()}
                                >
                                  {busyAction === `accept:${activeRow.messageId}` ? "Saving…" : "Save Draft"}
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={busy}
                                onClick={() => void removeFromStudio([activeRow.messageId])}
                                title="Removes this card from the Studio. The email itself is not deleted."
                              >
                                <X size={12} aria-hidden="true" />
                                Remove
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={busy}
                                onClick={() => void skip()}
                                title="Removes this card from the Studio without approving, scheduling or changing the email"
                              >
                                Skip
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
                    padding: 12,
                    borderRadius: 10,
                    border: "1px solid var(--line)",
                    background: "var(--surface-2)",
                  }}
                >
                  <div className="row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
                    <div className="row" style={{ gap: 6 }}>
                      <Badge tone={v.source === "original" ? undefined : "info"}>{v.source.replace(/_/g, " ")}</Badge>
                      <span className="tiny muted">{new Date(v.createdAt).toLocaleString()}</span>
                      {v.instruction && <span className="tiny">Instruction: &ldquo;{v.instruction}&rdquo;</span>}
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={async () => {
                        try {
                          await postAction("restore_version", {
                            messageId: activeRow.messageId,
                            versionId: v.versionId,
                          });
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
                  <div className="strong tiny" style={{ marginBottom: 4 }}>
                    {v.subject}
                  </div>
                  <div className="tiny" style={{ whiteSpace: "pre-wrap" }}>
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

/** One crisp badge per queue row: Pending, Rewriting…, Ready, Failed, Held. */
function StatusBadge({
  status,
  rewriting,
  held,
}: {
  status: RewriteItemStatus;
  rewriting: boolean;
  held?: boolean;
}) {
  if (rewriting) {
    return (
      <span className="badge" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
        <Loader2 size={10} className="spin" aria-hidden="true" />
        Rewriting…
      </span>
    );
  }
  if (status === "rewritten") return <Badge tone={held ? "warn" : "ok"}>{held ? "Held" : "Ready"}</Badge>;
  if (status === "accepted") return <Badge tone="info">Saved</Badge>;
  if (status === "system_retry") return <Badge tone="warn">Retry</Badge>;
  if (status === "held_by_gatekeeper" || status === "needs_attention" || status === "failed" || status === "rejected") {
    return <Badge tone="bad">Gatekeeper</Badge>;
  }
  return <Badge>Pending</Badge>;
}

/**
 * The 2-second trust check: exactly which live URL, hook and proof point the
 * rewrite was built from. Collapsed by default so it never clutters the card.
 */
function ProofBadge({ proof }: { proof: RewriteProofReceipt }) {
  const liveCopy =
    proof.liveCheck === "reachable"
      ? "Live site re-checked"
      : proof.liveCheck === "unreachable"
        ? "Site was unreachable; stored proof used"
        : "No website on file";
  return (
    <details className="proof-badge">
      <summary title={`${liveCopy} · ${new Date(proof.verifiedAt).toLocaleString()}`}>
        ✓ Research Verified
      </summary>
      <div className="proof-badge-body tiny">
        <div>
          <strong>Live check:</strong> {liveCopy}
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
          <strong>Appreciation hook:</strong>{" "}
          {proof.confirmedHook ?? "none — opening written from verified facts"}
        </div>
        <div>
          <strong>Site proof{proof.issueSeverity ? ` (${proof.issueSeverity})` : ""}:</strong>{" "}
          {proof.confirmedIssue ?? "none cited"}
          {proof.issueProof ? ` — ${proof.issueProof}` : ""}
        </div>
        <div>
          <strong>Decision-maker name:</strong>{" "}
          {proof.nameProofStatus === "verified"
            ? "verified on their live site"
            : "not verified — safe greeting used"}
        </div>
      </div>
    </details>
  );
}
