"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  Edit3,
  History,
  Loader2,
  Pencil,
  Play,
  RotateCcw,
  Square,
} from "lucide-react";
import type { BackgroundJobRecord } from "@/lib/background-jobs";
import { authedGet, authedPost, errorMessage } from "@/lib/client";
import { runAutoHealingRewrite, type AutoHealingStatus } from "@/lib/resilient-rewrite";
import { runStudioQueue, studioProspectLabel } from "@/lib/studio-queue";
import {
  type ApprovedRewriteMessage,
  type EmailRewriteItem,
  type EmailRewriteWorkspaceState,
  type RewriteItemStatus,
  type RewritePreflightSummary,
  type RewriteProofReceipt,
  type RewriteScope,
} from "@/lib/email-rewrite";
import { Badge, Banner, Modal } from "./ui";
import { useToast } from "./Feedback";

interface EmailRewriteWorkspaceProps {
  selectedIds: string[];
  preflightTrigger?: { scope: RewriteScope; selectedIds?: string[]; nonce: number } | null;
  onAcceptedChanges: () => Promise<void> | void;
  /**
   * Called with the rows the server verified as saved AND approved, so the
   * parent can merge them into its own state and re-fetch immediately.
   */
  onApprovedMessages?: (messages: ApprovedRewriteMessage[]) => Promise<void> | void;
}

type StatusFilter = "all" | "ready" | "pending" | "failed";

interface ActionResponse {
  workspace: EmailRewriteWorkspaceState;
  updatedCount?: number;
  ok?: boolean;
  approvedIds?: string[];
  approvedCount?: number;
  skippedIds?: string[];
  skipped?: Array<{ id: string; reason: string }>;
  updatedMessages?: ApprovedRewriteMessage[];
}

interface StudioRow extends EmailRewriteItem {
  label: string;
  effectiveStatus: RewriteItemStatus;
  failureReason?: string;
}

function approvalErrorMessage(skipped: Array<{ id: string; reason: string }>): string {
  if (skipped.length > 0 && skipped.every((s) => s.reason === "already_sent_or_scheduled")) {
    return "Those emails are already sent or scheduled, so they were left untouched. Nothing was approved.";
  }
  if (skipped.some((s) => s.reason === "missing_email")) {
    return "Those emails have a missing, invalid or suppressed address. Fix the contact, then approve again.";
  }
  if (skipped.some((s) => s.reason === "missing_copy")) {
    return "Some rewrites had no subject or body to save. Rewrite them again, then approve.";
  }
  if (skipped.some((s) => s.reason === "failed_protocol")) {
    return "Some rewrites did not pass the send protocol (greeting, research proof, copy or sign-off). Rewrite them again.";
  }
  if (skipped.length > 0) {
    return "Those emails changed on the server before they could be approved. Refresh and try again.";
  }
  return "No rewritten email could be approved. Refresh and try again.";
}

export function EmailRewriteWorkspace({
  selectedIds,
  preflightTrigger,
  onAcceptedChanges,
  onApprovedMessages,
}: EmailRewriteWorkspaceProps) {
  const toast = useToast();

  const [workspace, setWorkspace] = useState<EmailRewriteWorkspaceState | null>(null);
  const [job, setJob] = useState<BackgroundJobRecord | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  const [compareOriginal, setCompareOriginal] = useState(false);
  const [insightsOpen, setInsightsOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editSubject, setEditSubject] = useState("");
  const [editBody, setEditBody] = useState("");
  const [regenOpen, setRegenOpen] = useState(false);
  const [regenInstruction, setRegenInstruction] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  /** Items this browser saw fail in the queue, so the badge survives a re-render. */
  const [itemFailures, setItemFailures] = useState<Record<string, string>>({});
  const [queue, setQueue] = useState<{ index: number; total: number; messageId: string | null; label: string } | null>(
    null,
  );

  // Preflight modal state
  const [preflightOpen, setPreflightOpen] = useState(false);
  const [preflightScope, setPreflightScope] = useState<RewriteScope>("all");
  const [preflightSelectedIds, setPreflightSelectedIds] = useState<string[]>([]);
  const [preflight, setPreflight] = useState<RewritePreflightSummary | null>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [startInstruction, setStartInstruction] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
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

  // Open preflight modal whenever parent triggers it ("Rewrite all with AI" or per-row "Rewrite")
  const loadPreflight = useCallback(async (scope: RewriteScope, ids: string[]) => {
    setPreflightLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ preflight: "1", scope });
      if (ids.length > 0) qs.set("selected", ids.join(","));
      const res = await authedGet<{
        preflight: RewritePreflightSummary;
        workspace: EmailRewriteWorkspaceState;
        latestJob: BackgroundJobRecord | null;
      }>(`/api/ai/review-rewrite?${qs.toString()}`);
      setPreflight(res.preflight);
      setWorkspace(res.workspace);
      if (res.latestJob) setJob(res.latestJob);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPreflightLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!preflightTrigger) return;
    const ids = preflightTrigger.selectedIds ?? selectedIds;
    const t = window.setTimeout(() => {
      setPreflightScope(preflightTrigger.scope);
      setPreflightSelectedIds(ids);
      setStartInstruction("");
      setPreflightOpen(true);
      void loadPreflight(preflightTrigger.scope, ids);
    }, 0);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preflightTrigger?.nonce]);

  const rows: StudioRow[] = useMemo(() => {
    const raw = Object.values(workspace?.itemsByMessageId ?? {});
    raw.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return raw.map((item) => {
      const localFailure = itemFailures[item.messageId];
      const settled = item.status === "rewritten" || item.status === "accepted";
      const effectiveStatus: RewriteItemStatus = localFailure && !settled ? "failed" : item.status;
      return {
        ...item,
        label: studioProspectLabel({
          business: item.business,
          email: item.leadEmail,
        }),
        effectiveStatus,
        failureReason: localFailure && !settled ? localFailure : item.statusReason,
      };
    });
  }, [workspace, itemFailures]);

  const counts = useMemo(() => {
    const c = { ready: 0, pending: 0, failed: 0, saved: 0 };
    for (const row of rows) {
      if (row.effectiveStatus === "rewritten") c.ready += 1;
      else if (row.effectiveStatus === "accepted") c.saved += 1;
      else if (row.effectiveStatus === "failed" || row.effectiveStatus === "rejected") c.failed += 1;
      else c.pending += 1;
    }
    return c;
  }, [rows]);

  const filteredRows = useMemo(() => {
    if (statusFilter === "all") return rows;
    if (statusFilter === "ready") return rows.filter((r) => r.effectiveStatus === "rewritten");
    if (statusFilter === "pending") {
      return rows.filter(
        (r) => r.effectiveStatus === "pending" || r.effectiveStatus === "needs_attention",
      );
    }
    return rows.filter((r) => r.effectiveStatus === "failed" || r.effectiveStatus === "rejected");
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
            r.effectiveStatus === "needs_attention" ||
            r.effectiveStatus === "failed" ||
            (r.effectiveStatus === "rewritten" && r.check?.passed === false),
        )
        .map((r) => ({ messageId: r.messageId, label: r.label })),
    [rows],
  );

  const queueRunning = queue !== null;
  const activeRunning = Boolean(job && (job.status === "running" || job.status === "queued"));
  const showPanel = Boolean(activeRunning || rows.length > 0 || workspace?.pausedForQuota);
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
    async (targets: Array<{ messageId: string; label: string }>, opts?: { instruction?: string }) => {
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
          const res = await authedPost<ActionResponse>(
            "/api/ai/review-rewrite/action",
            {
              action: "regenerate",
              messageId,
              instruction: opts?.instruction || undefined,
            },
            { retryTransient: false, signal },
          );
          if (activeRunIdRef.current !== runId) return;
          if (res.workspace) setWorkspace(res.workspace);
          setItemFailures((prev) => {
            if (!prev[messageId]) return prev;
            const next = { ...prev };
            delete next[messageId];
            return next;
          });
        },
        onItemFailed: (messageId, reason) => {
          if (activeRunIdRef.current !== runId) return;
          setItemFailures((prev) => ({ ...prev, [messageId]: reason }));
        },
      });

      if (activeRunIdRef.current !== runId) return;
      setQueue(null);
      setBusyAction(null);
      if (result.stopped) {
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
    [toast],
  );

  const stopQueue = useCallback(() => {
    stopRequestedRef.current = true;
  }, []);

  const startRewrite = async (opts?: { retryFailedOnly?: boolean }) => {
    setBusyAction(opts?.retryFailedOnly ? "retry" : "start");
    setError(null);
    const controller = new AbortController();
    healingAbortRef.current = controller;
    try {
      const res = await runAutoHealingRewrite({
        signal: controller.signal,
        onStatus: setHealing,
        request: () =>
          authedPost<{
            job: BackgroundJobRecord;
            workspace: EmailRewriteWorkspaceState;
            reused: boolean;
          }>(
            "/api/ai/review-rewrite",
            {
              scope: preflightScope,
              selectedIds: preflightSelectedIds,
              retryFailedOnly: Boolean(opts?.retryFailedOnly),
              instruction: startInstruction.trim() || undefined,
            },
            { retryTransient: false },
          ),
      });
      setJob(res.job);
      setWorkspace(res.workspace);
      setPreflightOpen(false);
      toast.success(
        opts?.retryFailedOnly ? "Retrying remaining emails" : "AI Rewrite started",
        "You can stay or leave this page — progress is saved automatically.",
      );
    } catch (err) {
      if (!controller.signal.aborted) setError(errorMessage(err));
    } finally {
      healingAbortRef.current = null;
      setHealing(null);
      setBusyAction(null);
    }
  };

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

  /** Approve & Move / Approve All Ready — one verified server pass each. */
  const approve = async (ids: string[], kind: "one" | "all") => {
    if (ids.length === 0) return;
    const current = activeRow;
    setBusyAction(kind === "all" ? "approve_all" : `approve:${ids[0]}`);
    setError(null);
    try {
      const res = await postAction(
        kind === "all" ? "approve_all" : "approve",
        kind === "all"
          ? { messageIds: ids }
          : {
              messageId: ids[0],
              subject: editing ? editSubject : current?.rewrittenSubject,
              body: editing ? editBody : current?.rewrittenBody,
            },
      );
      if (!res.ok || (res.approvedCount ?? 0) === 0) {
        throw new Error(approvalErrorMessage(res.skipped ?? []));
      }
      const count = res.approvedCount ?? 0;
      setEditing(false);
      advanceAfter(res.workspace, res.approvedIds ?? ids);
      // The parent merges the verified rows and refreshes before the toast.
      await onApprovedMessages?.(res.updatedMessages ?? []);
      toast.success(
        kind === "all"
          ? `Approved ${count} rewritten email${count === 1 ? "" : "s"} — moved to Approved`
          : "Approved & moved to Approved",
        "Saved and ready to send.",
      );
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
      await postAction("accept", {
        messageId: activeRow.messageId,
        subject: editing ? editSubject : activeRow.rewrittenSubject,
        body: editing ? editBody : activeRow.rewrittenBody,
      });
      setEditing(false);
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
      advanceAfter(res.workspace, [activeRow.messageId]);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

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
  const isReadyRow = (row: StudioRow | null) =>
    Boolean(row && (row.effectiveStatus === "rewritten" || row.effectiveStatus === "accepted"));
  const hasRewriteCopy = Boolean(
    activeRow?.rewrittenBody?.trim() && activeRow.rewrittenBody !== activeRow.originalBody,
  );

  const headerStatus = queueRunning
    ? `Rewriting ${Math.max(1, queue!.index)} of ${queue!.total}${queue!.label ? `: ${queue!.label}` : "…"}`
    : activeRunning && job
      ? `${job.currentStep || "Running AI rewrite…"} · ${job.progressPct}%`
      : rows.length === 0
        ? "No emails in the Studio yet."
        : `${counts.ready} ready · ${counts.pending} pending · ${counts.failed} failed`;

  const progressPct = queueRunning
    ? Math.round(((Math.max(1, queue!.index) - 1) / Math.max(1, queue!.total)) * 100)
    : activeRunning && job
      ? job.progressPct
      : null;

  const filterPills: Array<[StatusFilter, string, number]> = [
    ["all", "All", rows.length],
    ["ready", "Ready", counts.ready],
    ["pending", "Pending", counts.pending],
    ["failed", "Failed", counts.failed],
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
                  AI Rewrite Studio
                </div>
                <div
                  className="tiny muted"
                  style={{ marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  title={headerStatus}
                >
                  {headerStatus}
                </div>
              </div>
              <div className="row" style={{ gap: 8, flexShrink: 0 }}>
                {queueRunning ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ height: 36 }}
                    onClick={stopQueue}
                    title="Stop after the email being written right now"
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
                        onClick={() => void approve(readyIds, "all")}
                        title="Saves and approves every ready rewrite, moving it to the Approved tab"
                      >
                        {busyAction === "approve_all" ? (
                          <>
                            <Loader2 size={12} className="spin" aria-hidden="true" />
                            Approving…
                          </>
                        ) : (
                          <>
                            <Check size={13} aria-hidden="true" />
                            Approve All Ready ({counts.ready})
                          </>
                        )}
                      </button>
                    )}
                    {retryTargets.length > 0 && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ height: 36 }}
                        disabled={busy || activeRunning}
                        title={
                          activeRunning
                            ? "A background rewrite is already running"
                            : "Rewrites every pending and failed email, one at a time"
                        }
                        onClick={() => void startQueue(retryTargets)}
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        Retry Remaining ({retryTargets.length})
                      </button>
                    )}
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

            {rows.length > 0 && (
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
            )}

            {filteredRows.length === 0 ? (
              <div
                className="tiny muted"
                style={{ padding: "22px 10px", textAlign: "center", border: "1px dashed var(--line)", borderRadius: 10 }}
              >
                {rows.length === 0
                  ? "Start a rewrite to see emails here."
                  : "Nothing in this filter — pick another one."}
              </div>
            ) : (
              <div className="rewrite-layout">
                {/* Left: one clean row per email */}
                <div className="stack" style={{ gap: 6, maxHeight: "62vh", overflowY: "auto", paddingRight: 2 }}>
                  {filteredRows.map((row) => {
                    const selected = row.messageId === activeRow?.messageId;
                    return (
                      <button
                        key={row.messageId}
                        type="button"
                        onClick={() => {
                          setActiveMessageId(row.messageId);
                          setEditing(false);
                          setRegenOpen(false);
                          setRegenInstruction("");
                        }}
                        aria-current={selected ? "true" : undefined}
                        style={{
                          textAlign: "left",
                          width: "100%",
                          padding: "9px 10px",
                          borderRadius: 10,
                          cursor: "pointer",
                          border: `1.5px solid ${selected ? "var(--teal, #20ccc8)" : "var(--line)"}`,
                          background: selected ? "var(--accent-soft)" : "var(--surface)",
                        }}
                      >
                        <div className="row" style={{ justifyContent: "space-between", gap: 6, minWidth: 0 }}>
                          <span
                            className="strong tiny"
                            style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                          >
                            {row.label}
                          </span>
                          <StatusBadge status={row.effectiveStatus} rewriting={isRewriting(row.messageId)} />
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
                      </button>
                    );
                  })}
                </div>

                {/* Right: one focused email canvas */}
                {activeRow && (
                  <div className="stack" style={{ gap: 12, minWidth: 0 }}>
                    <div
                      className="row"
                      style={{ justifyContent: "space-between", gap: 10, alignItems: "flex-start", flexWrap: "wrap" }}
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
                                : activeRow.effectiveStatus === "needs_attention"
                                  ? "Needs a human fix before rewriting"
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
                            onClick={() => void approve([activeRow.messageId], "one")}
                            title="Saves the rewrite, approves it and moves it to the Approved tab"
                          >
                            {busyAction === `approve:${activeRow.messageId}` ? (
                              <>
                                <Loader2 size={12} className="spin" aria-hidden="true" />
                                Approving…
                              </>
                            ) : (
                              <>
                                <Check size={13} aria-hidden="true" />
                                Approve &amp; Move
                              </>
                            )}
                          </button>
                        )}

                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={() => setRegenOpen((v) => !v)}
                          aria-expanded={regenOpen}
                        >
                          <Pencil size={12} aria-hidden="true" />
                          Rewrite Again
                        </button>

                        <div className="row" style={{ gap: 6, marginLeft: "auto" }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            disabled={busy || !hasRewriteCopy}
                            onClick={() => void saveDraft()}
                          >
                            {busyAction === `accept:${activeRow.messageId}` ? "Saving…" : "Save Draft"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            disabled={busy}
                            onClick={() => void skip()}
                            title="Removes this card from the Studio without approving or changing the email"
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
          </div>
        </section>
      )}

      {/* Pre-Flight Scope & Knowledge Summary Confirmation Modal */}
      <Modal
        open={preflightOpen}
        onClose={() => setPreflightOpen(false)}
        title="Rewrite emails with AI"
        large
      >
        <div className="stack" style={{ gap: 12 }}>
          <div>
            <div className="label" style={{ marginBottom: 6 }}>
              Choose which emails to rewrite
            </div>
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              {(
                [
                  ["all", "All emails (recommended default)"],
                  ["selected", `Only selected (${preflightSelectedIds.length})`],
                  ["unapproved", "Only not yet approved"],
                ] as [RewriteScope, string][]
              ).map(([val, txt]) => (
                <button
                  key={val}
                  type="button"
                  disabled={val === "selected" && preflightSelectedIds.length === 0}
                  className={`btn btn-sm ${preflightScope === val ? "btn-primary" : ""}`}
                  onClick={() => {
                    setPreflightScope(val);
                    void loadPreflight(val, preflightSelectedIds);
                  }}
                >
                  {txt}
                </button>
              ))}
            </div>
          </div>

          {preflightLoading && !preflight ? (
            <div className="row" style={{ gap: 8 }}>
              <Loader2 size={15} className="spin" />
              <span className="tiny">Checking Knowledge Base &amp; emails in scope…</span>
            </div>
          ) : preflight ? (
            <>
              <Banner tone={preflight.inScopeEmails > 0 ? "info" : "warn"}>
                <strong>
                  {preflight.inScopeEmails} email{preflight.inScopeEmails === 1 ? "" : "s"}
                </strong>{" "}
                across <strong>{preflight.uniqueLeadsCount}</strong> unique lead
                {preflight.uniqueLeadsCount === 1 ? "" : "s"} will be analysed, rewritten, and self-checked. Nothing
                is sent automatically, and originals are preserved until you accept.
              </Banner>

              <div>
                <div className="label" style={{ marginBottom: 6 }}>
                  Knowledge Base sections used (source of truth)
                </div>
                <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                  {preflight.sectionsUsed.map((sec) => (
                    <Badge key={sec.key} tone={sec.present ? "ok" : "warn"}>
                      {sec.present ? (
                        <CheckCircle2 size={11} style={{ marginRight: 4 }} />
                      ) : (
                        <AlertTriangle size={11} style={{ marginRight: 4 }} />
                      )}
                      {sec.label}
                    </Badge>
                  ))}
                </div>
              </div>

              {preflight.gaps.length > 0 && (
                <Banner tone="warn">
                  <div className="stack" style={{ gap: 4 }}>
                    <div className="strong">
                      {preflight.gaps.length} Knowledge Base gap{preflight.gaps.length === 1 ? "" : "s"} found (AI
                      will not guess missing facts):
                    </div>
                    <ul style={{ margin: 0, paddingLeft: 18 }}>
                      {preflight.gaps.map((g) => (
                        <li key={g.key} className="tiny">
                          <strong>{g.label}</strong> — {g.promptToFill}
                        </li>
                      ))}
                    </ul>
                  </div>
                </Banner>
              )}
            </>
          ) : null}

          <div>
            <div className="label" style={{ marginBottom: 6 }}>
              Optional guidance for this run
            </div>
            <input
              className="input"
              placeholder="e.g. Keep under 75 words, lean into proof points when available"
              value={startInstruction}
              onChange={(e) => setStartInstruction(e.target.value)}
            />
          </div>

          <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
            <button type="button" className="btn btn-sm" onClick={() => setPreflightOpen(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={busyAction === "start" || !preflight || preflight.inScopeEmails === 0}
              onClick={() => void startRewrite()}
            >
              <Pencil size={13} />
              {busyAction === "start"
                ? "Starting background job…"
                : `Confirm & rewrite ${preflight?.inScopeEmails ?? 0} email(s)`}
            </button>
          </div>
        </div>
      </Modal>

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

/** One crisp badge per queue row: Pending, Rewriting…, Ready, Failed. */
function StatusBadge({ status, rewriting }: { status: RewriteItemStatus; rewriting: boolean }) {
  if (rewriting) {
    return (
      <span className="badge" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
        <Loader2 size={10} className="spin" aria-hidden="true" />
        Rewriting…
      </span>
    );
  }
  if (status === "rewritten") return <Badge tone="ok">Ready</Badge>;
  if (status === "accepted") return <Badge tone="info">Saved</Badge>;
  if (status === "failed" || status === "rejected") return <Badge tone="bad">Failed</Badge>;
  if (status === "needs_attention") return <Badge tone="warn">Needs fix</Badge>;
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
