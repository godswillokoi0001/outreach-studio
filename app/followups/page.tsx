"use client";

import { prospectDisplayName } from "@/lib/review-queue";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  RotateCcw,
  Send,
  Settings2,
  SlidersHorizontal,
  Square,
  X,
} from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { Badge, Banner, EmptyState, ErrorBanner, LoadingState, Modal, Stat } from "@/components/ui";
import { WorkspaceHeader } from "@/components/ui/WorkspaceHeader";
import { UnderlineTabs } from "@/components/ui/UnderlineTabs";
import { useDialogFocus } from "@/components/ui/useDialogFocus";
import { confirmDialog, toast } from "@/components/Feedback";
import { authedGet, authedPost, authedPut, errorMessage } from "@/lib/client";
import { stripTrackingPixels } from "@/lib/email-format";
import { decodeDisplayText } from "@/lib/display-text";
import { createLatestRequestGuard } from "@/lib/latest-request";
import { processDueScheduledSends } from "@/lib/pipeline-client";
import { prospectScheduleLabel } from "@/lib/scheduler-plan";
import { validateCadenceDays } from "@/lib/followups/cadence";
import type {
  AutoFollowUpActiveRow,
  AutoFollowUpCompletedRow,
  AutoFollowUpFailedRow,
  AutoFollowUpSettings,
  AutoFollowUpStoppedRow,
  AutoFollowUpsViewPayload,
} from "@/lib/followups/auto-sequence";

type TabKey = "active" | "completed" | "stopped" | "failed";

/** Scheduler-slice payload additions; optional until integration lands them. */
interface FollowUpAutomation {
  state:
    | "live"
    | "paused_disabled"
    | "blocked_gmail_scope"
    | "blocked_gmail_disconnected"
    | "settings_unavailable";
  canSend?: boolean | null;
  reason?: string | null;
  reconnectPath?: string | null;
  gmail?: unknown;
}
type ActiveRow = AutoFollowUpActiveRow & {
  parentSentAt?: string | null;
  delayDays?: number | null;
  delayAnchorLabel?: string | null;
};
type FollowUpsView = Omit<AutoFollowUpsViewPayload, "active"> & {
  active: ActiveRow[];
  automation?: FollowUpAutomation | null;
  /** Stop also cancels sibling lead rows that share the same inbox. */
  stoppedLeadCount?: number;
  cancelledFollowUpCount?: number;
};

const DEFAULT_LOCAL_SETTINGS: AutoFollowUpSettings = {
  // Neutral until the server settings load: never flash "on" before the
  // real state arrives (the account may have follow-ups turned off).
  autoFollowUpEnabled: false,
  maxFollowUps: 5,
  cadenceDays: [1, 3, 5, 7, 14],
};

function formatExactDateTime(iso: string | null, timeZone?: string | null): string {
  if (!iso) return "Not scheduled";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "Not scheduled";
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone: timeZone || undefined,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(d);
  } catch {
    return d.toLocaleString();
  }
}

function formatStopReasonLabel(reason: AutoFollowUpStoppedRow["reason"]): { label: string; tone: string } {
  switch (reason) {
    case "Replied":
      return { label: "Replied", tone: "ok" };
    case "Bounced":
      return { label: "Bounced", tone: "bad" };
    case "Opted out":
      return { label: "Opted out", tone: "warn" };
    case "Do not contact":
      return { label: "Do not contact", tone: "warn" };
    default:
      return { label: reason === "Cancelled" ? "Cancelled" : "Stopped by you", tone: "muted" };
  }
}

function StepDots({ sent, total }: { sent: number; total: number }) {
  return (
    <span
      role="img"
      aria-label={`${sent} of ${total} follow-ups sent`}
      title={`${sent} of ${total} follow-ups sent`}
      style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
    >
      {Array.from({ length: total }).map((_, idx) => {
        const isDone = idx < sent;
        const isNext = idx === sent;
        return (
          <span
            key={idx}
            aria-hidden
            style={{
              width: 9,
              height: 9,
              borderRadius: "999px",
              display: "inline-block",
              // Green means sent. The next step is a hollow ring, never
              // filled — at "0 sent" no dot may look completed.
              background: isDone ? "var(--ok)" : "transparent",
              border: isDone ? "1px solid var(--ok)" : isNext ? "1.5px solid var(--accent)" : "1px solid var(--line-strong)",
              boxSizing: "border-box",
            }}
          />
        );
      })}
    </span>
  );
}

export default function FollowupsPage() {
  const { user, reconnectWorkspace } = useAuth();
  const [view, setView] = useState<FollowUpsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<TabKey>("active");
  // Named explicitly so an overdue row never renders a different minute on the
  // server and the client (a hydration mismatch would flash the whole table).
  const [nowMs, setNowMs] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNowMs(Date.now());
    // First tick lands after paint, so the table never re-renders mid-hydration.
    const first = window.setTimeout(tick, 0);
    const timer = window.setInterval(tick, 120_000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, []);
  // Track which action is running, not just which row, so only that button
  // shows its working label.
  const [busyAction, setBusyAction] = useState<{ id: string; action: string } | null>(null);
  const [sendingDue, setSendingDue] = useState(false);

  // Settings popover / modal state
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draftSettings, setDraftSettings] = useState<AutoFollowUpSettings>(DEFAULT_LOCAL_SETTINGS);
  const [savingSettings, setSavingSettings] = useState(false);

  // Preview slide-over drawer state
  const [selectedLeadId, setSelectedLeadId] = useState<string | null>(null);
  const [editSubject, setEditSubject] = useState("");
  const [editBody, setEditBody] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [sendingNow, setSendingNow] = useState(false);
  const [clockMs, setClockMs] = useState(() => Date.now());
  const [dueError, setDueError] = useState<string | null>(null);
  const lastDueFlushAt = useRef(0);
  const loadGuard = useRef(createLatestRequestGuard());
  const settingsOpenRef = useRef(false);
  useEffect(() => { settingsOpenRef.current = settingsOpen; }, [settingsOpen]);

  const userTimeZone = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
      return "UTC";
    }
  }, []);

  const loadView = useCallback(async (quiet = false) => {
    const token = loadGuard.current.begin();
    if (!quiet) setLoading(true);
    setError(null);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    try {
      const data = await authedGet<FollowUpsView & { ok?: boolean }>("/api/follow-ups", { signal: controller.signal });
      if (!loadGuard.current.isCurrent(token)) return;
      setView(data);
      // A background reload must never overwrite settings being edited.
      if (!settingsOpenRef.current) {
        setDraftSettings(data.settings ?? DEFAULT_LOCAL_SETTINGS);
      }
    } catch (err) {
      if (loadGuard.current.isCurrent(token)) {
        setError(err instanceof DOMException && err.name === "AbortError" ? "Loading follow-ups timed out. Try again." : errorMessage(err));
      }
    } finally {
      window.clearTimeout(timeout);
      if (!quiet && loadGuard.current.isCurrent(token)) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!user?.uid) return;
    let active = true;
    const token = loadGuard.current.begin();
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    authedGet<FollowUpsView & { ok?: boolean }>("/api/follow-ups", { signal: controller.signal })
      .then((data) => {
        if (!active || !loadGuard.current.isCurrent(token)) return;
        setView(data);
        if (!settingsOpenRef.current) {
          setDraftSettings(data.settings ?? DEFAULT_LOCAL_SETTINGS);
        }
        setError(null);
      })
      .catch((err) => {
        if (!active || !loadGuard.current.isCurrent(token)) return;
        setError(err instanceof DOMException && err.name === "AbortError" ? "Loading follow-ups timed out. Try again." : errorMessage(err));
      })
      .finally(() => {
        window.clearTimeout(timeout);
        if (active && loadGuard.current.isCurrent(token)) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [user?.uid]);

  useEffect(() => {
    const timer = window.setInterval(() => setClockMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const selectedRow: AutoFollowUpActiveRow | null = useMemo(() => {
    if (!selectedLeadId || !view) return null;
    return view.active.find((r) => r.leadId === selectedLeadId) ?? null;
  }, [selectedLeadId, view]);

  const drawerRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus({
    open: Boolean(selectedRow),
    onClose: () => setSelectedLeadId(null),
    panelRef: drawerRef,
    closeDisabled: savingEdit || sendingNow,
  });

  function openPreviewDrawer(row: AutoFollowUpActiveRow) {
    setSelectedLeadId(row.leadId);
    setEditSubject(decodeDisplayText(row.subject));
    setEditBody(stripTrackingPixels(row.body));
  }

  async function handleAction(
    action: "cancel" | "stop",
    row: AutoFollowUpActiveRow,
  ) {
    const label = prospectDisplayName({ business: row.business, contactName: row.contactName, email: row.email });
    // In-app confirm, never window.confirm: native dialogs are silently
    // suppressed (returning false) in embedded/automated browsers, which made
    // Stop/Cancel look completely unresponsive — no dialog, no effect.
    const confirmed = await confirmDialog(
      action === "stop"
        ? {
            title: `Stop all follow-ups for ${label}?`,
            message:
              "Every pending follow-up to this inbox is cancelled, including duplicate prospect records for the same email address. They will not be emailed again.",
            confirmLabel: "Stop follow-ups",
            tone: "bad",
          }
        : {
            title: `Cancel step ${row.nextFollowUpNumber} of ${row.maxFollowUps} for ${label}?`,
            message: "This step will not send. Later steps stay scheduled.",
            confirmLabel: "Cancel step",
            tone: "bad",
          },
    );
    if (!confirmed) return;
    if (busyAction) return;
    setBusyAction({ id: row.leadId, action });
    try {
      const next = await authedPost<FollowUpsView>("/api/follow-ups", {
        action,
        followUpId: row.nextMessageId,
        messageId: row.nextMessageId,
        leadId: row.leadId,
      });
      setView(next);
      if (selectedLeadId === row.leadId) {
        setSelectedLeadId(null);
      }
      toast({
        tone: "ok",
        title: action === "cancel" ? "Step cancelled" : "Follow-ups stopped for this prospect",
        message:
          action === "stop" && (next.cancelledFollowUpCount ?? 0) > 1
            ? `${next.cancelledFollowUpCount} pending follow-ups cancelled across ${next.stoppedLeadCount ?? 1} prospect record${(next.stoppedLeadCount ?? 1) === 1 ? "" : "s"} for this inbox.`
            : undefined,
      });
    } catch (err) {
      toast({ tone: "bad", title: "Could not update follow-up", message: errorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRetryFailed(row: AutoFollowUpFailedRow) {
    if (busyAction) return;
    setBusyAction({ id: row.followUpId, action: "retry" });
    try {
      const next = await authedPost<FollowUpsView>("/api/follow-ups", {
        action: "retry",
        followUpId: row.followUpId,
      });
      setView(next);
      toast({ tone: "ok", title: "Follow-up rescheduled", message: "It is back in the Scheduled tab." });
    } catch (err) {
      toast({ tone: "bad", title: "Could not retry follow-up", message: errorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveMessageEdit() {
    if (!selectedRow) return;
    if (!editSubject.trim() || !editBody.trim()) {
      toast({ tone: "bad", title: "Add a subject and a message before saving." });
      return;
    }
    setSavingEdit(true);
    try {
      const next = await authedPost<FollowUpsView>("/api/follow-ups", {
        action: "update_message",
        followUpId: selectedRow.nextMessageId,
        messageId: selectedRow.nextMessageId,
        subject: editSubject.trim(),
        body: editBody.trim(),
      });
      setView(next);
      toast({ tone: "ok", title: "Follow-up saved", message: "It will send exactly as written." });
    } catch (err) {
      toast({ tone: "bad", title: "Could not save message", message: errorMessage(err) });
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleSendNowFromDrawer() {
    if (!user || !selectedRow) return;
    if (!editSubject.trim() || !editBody.trim()) {
      toast({ tone: "bad", title: "Add a subject and a message before sending." });
      return;
    }
    setSendingNow(true);
    try {
      if (editBody.trim() !== selectedRow.body.trim() || editSubject.trim() !== selectedRow.subject.trim()) {
        await authedPost<FollowUpsView>("/api/follow-ups", {
          action: "update_message",
          followUpId: selectedRow.nextMessageId,
          messageId: selectedRow.nextMessageId,
          subject: editSubject.trim(),
          body: editBody.trim(),
        });
      }
      const res = await authedPost<{ ok: boolean; error?: string; blockedReason?: string; gmailId?: string }>(
        "/api/follow-ups/send-now",
        { followUpId: selectedRow.nextMessageId, messageId: selectedRow.nextMessageId },
        { attachWorkspace: true },
      );
      if (!res.ok) throw new Error(res.blockedReason || res.error || "Gmail did not confirm the send.");
      toast({ tone: "ok", title: "Follow-up sent", message: "Gmail confirmed delivery." });
      setSelectedLeadId(null);
      await loadView(true);
    } catch (err) {
      toast({ tone: "bad", title: "Send failed", message: errorMessage(err) });
    } finally {
      setSendingNow(false);
    }
  }

  async function handleSendNow(row: AutoFollowUpActiveRow) {
    if (busyAction) return;
    setBusyAction({ id: row.leadId, action: "send" });
    setDueError(null);
    try {
      const res = await authedPost<{ ok: boolean; error?: string; blockedReason?: string }>(
        "/api/follow-ups/send-now",
        { followUpId: row.nextMessageId, messageId: row.nextMessageId },
        { attachWorkspace: true },
      );
      if (!res.ok) throw new Error(res.blockedReason || res.error || "Gmail did not confirm the send.");
      toast({ tone: "ok", title: "Follow-up sent", message: "The next step has been scheduled." });
      await loadView(true);
    } catch (err) {
      const message = errorMessage(err);
      // Row failure only: never wire this to the bulk due-send Retry.
      toast({ tone: "bad", title: "Follow-up not sent", message: `${message} Use Send now on that row to retry only it.` });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveSettings() {
    if (!view) {
      toast({ tone: "bad", title: "Settings have not loaded yet", message: "Refresh and try again so real settings are not overwritten." });
      return;
    }
    const cadenceError = validateCadenceDays(draftSettings.cadenceDays, draftSettings.maxFollowUps);
    if (cadenceError) {
      toast({ tone: "bad", title: "Check the follow-up timing", message: cadenceError });
      return;
    }
    setSavingSettings(true);
    try {
      const res = await authedPut<{ settings: AutoFollowUpSettings; view: FollowUpsView }>(
        "/api/follow-ups/settings",
        draftSettings,
      );
      if (res.view) setView(res.view);
      setDraftSettings(res.settings ?? draftSettings);
      setSettingsOpen(false);
      toast({ tone: "ok", title: "Follow-up settings saved" });
    } catch (err) {
      toast({ tone: "bad", title: "Could not save settings", message: errorMessage(err) });
    } finally {
      setSavingSettings(false);
    }
  }

  const settings = view?.settings ?? draftSettings;
  const automation = view?.automation ?? null;
  const automationLive = !view ? false : automation ? automation.state === "live" : settings.autoFollowUpEnabled;
  const activeRows = view?.active ?? [];
  const completedRows = view?.completed ?? [];
  const stoppedRows = view?.stopped ?? [];
  const failedRows = view?.failed ?? [];
  const dueRows = activeRows.filter((row) => !row.paused && row.scheduledFor && Date.parse(row.scheduledFor) <= clockMs);

  useEffect(() => {
    if (!user?.uid || dueRows.length === 0 || document.visibilityState !== "visible") return;
    if (Date.now() - lastDueFlushAt.current < 90_000) return;
    lastDueFlushAt.current = Date.now();
    let cancelled = false;
    void processDueScheduledSends(user.uid, { limit: 8 })
      .then((result) => {
        if (cancelled) return;
        if (result.blockedReason || result.skippedReason) setDueError(result.blockedReason || result.skippedReason);
        if (result.sentCount > 0) void loadView(true);
      })
      .catch((err) => {
        if (!cancelled) setDueError(errorMessage(err));
      });
    return () => { cancelled = true; };
  }, [dueRows.length, loadView, user?.uid]);

  async function handleSendDueNow() {
    if (!user?.uid || sendingDue) return;
    setSendingDue(true);
    setDueError(null);
    try {
      const result = await processDueScheduledSends(user.uid, { limit: 8 });
      if (result.blockedReason || result.skippedReason) {
        setDueError(result.blockedReason || result.skippedReason);
        toast({ tone: "bad", title: "Due follow-ups were not sent", message: result.blockedReason || result.skippedReason || undefined });
      } else if (result.sentCount > 0) {
        toast({
          tone: "ok",
          title: `Sent ${result.sentCount} due email${result.sentCount === 1 ? "" : "s"}`,
          message: result.dailyCapReached ? "Daily send limit reached; the rest stay queued." : undefined,
        });
      } else {
        toast({ tone: "info", title: "Nothing was sent", message: result.dailyCapReached ? "Daily send limit reached." : "No due email could be sent right now." });
      }
      await loadView(true);
    } catch (err) {
      setDueError(errorMessage(err));
      toast({ tone: "bad", title: "Could not send due follow-ups", message: errorMessage(err) });
    } finally {
      setSendingDue(false);
    }
  }

  return (
    <main className="page followups-page">
      <WorkspaceHeader
        eyebrow="Outreach"
        title="Follow-ups"
        summary="Automatic follow-ups after each sent email. They stop when a prospect replies, bounces or opts out."
        primary={
          dueRows.length > 0 ? (
            <button type="button" className="btn btn-sm btn-primary" disabled={sendingDue} onClick={() => void handleSendDueNow()}>
              <Send size={14} aria-hidden="true" />
              {sendingDue
                ? "Sending…"
                : dueRows.length > 8
                  ? `Send next 8 of ${dueRows.length} due`
                  : `Send ${dueRows.length} due now`}
            </button>
          ) : undefined
        }
        secondary={
          <button
            type="button"
            className="btn btn-sm"
            disabled={!view}
            title={!view ? "Settings are unavailable until follow-ups load" : undefined}
            onClick={() => {
              if (!view) return;
              setDraftSettings(view.settings);
              setSettingsOpen(true);
            }}
          >
            <SlidersHorizontal size={14} aria-hidden="true" />
            Follow-up settings
          </button>
        }
        more={[
          {
            label: loading ? "Refreshing…" : "Refresh",
            onSelect: () => void loadView(false),
            disabled: loading,
          },
        ]}
      />
      {dueError && (
        <Banner tone="warn">
          <div className="row" style={{ justifyContent: "space-between", width: "100%", gap: 10 }}>
            <span>{dueError}</span>
            <button type="button" className="btn btn-sm" disabled={sendingDue} onClick={() => void handleSendDueNow()}>{sendingDue ? "Sending…" : "Retry"}</button>
          </div>
        </Banner>
      )}
      {error && <ErrorBanner onRetry={() => void loadView(false)}>{error}</ErrorBanner>}

      {automation && automation.state !== "live" ? (
        <Banner tone={automation.state === "paused_disabled" ? "warn" : "bad"}>
          <div className="row" style={{ justifyContent: "space-between", width: "100%", gap: 10, flexWrap: "wrap" }}>
            <span>
              <strong>
                {automation.state === "paused_disabled"
                  ? "Automatic follow-ups are turned off."
                  : automation.state === "blocked_gmail_scope"
                    ? "Follow-ups cannot send: Gmail has no send permission."
                    : automation.state === "blocked_gmail_disconnected"
                      ? "Follow-ups cannot send: Google is not connected."
                      : "Follow-up settings could not be loaded."}
              </strong>{" "}
              {automation.reason && automation.reason.includes(" ")
                ? automation.reason
                : automation.state === "paused_disabled"
                  ? "New sent emails won't queue follow-ups until you turn them back on in Follow-up settings."
                  : "Scheduled follow-ups stay queued and nothing goes out until this is fixed."}
            </span>
            {(automation.state === "blocked_gmail_scope" ||
              automation.state === "blocked_gmail_disconnected") && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => {
                  if (automation.reconnectPath && /^\/api\/google\/connect(\?|$)/.test(automation.reconnectPath)) {
                    window.location.href = automation.reconnectPath;
                  } else {
                    void reconnectWorkspace(true);
                  }
                }}
              >
                Reconnect Gmail
              </button>
            )}
          </div>
        </Banner>
      ) : view && !settings.autoFollowUpEnabled ? (
        <Banner tone="warn">
          <strong>Automatic follow-ups are turned off.</strong> New sent emails won&apos;t queue follow-ups until you turn automatic follow-ups back on in Follow-up settings.
        </Banner>
      ) : null}

      <div className="followups-summary">
        <Stat
          label="Scheduled"
          value={!view ? "—" : view.stats.activeCount}
          note={!view ? "Loading…" : `Up to ${settings.maxFollowUps} per email`}
          accent
        />
        <Stat
          label="Finished"
          value={!view ? "—" : view.stats.completedCount}
          note="Sent every step without a reply"
        />
        <Stat
          label="Stopped"
          value={!view ? "—" : view.stats.stoppedCount}
          note="Replied, bounced, opted out, or stopped"
        />
        <div className="followups-pulse">
          <div className="followups-pulse-heading">
            <span className={`followups-status-dot${automationLive ? " is-live" : ""}`} />
            <span>{!view ? (loading ? "Checking follow-up status…" : "Follow-up status unavailable") : automationLive ? "Automatic follow-ups are on" : automation?.state?.startsWith("blocked") ? "Automatic follow-ups cannot send" : "Automatic follow-ups are off"}</span>
          </div>
          <div className="followups-pulse-copy">
            {!view
              ? loading
                ? "Loading your follow-up settings…"
                : "Refresh to load your follow-up settings and schedule."
              : dueRows.length > 0
                ? `${dueRows.length} follow-up${dueRows.length === 1 ? " is" : "s are"} due now.`
                : `Steps send ${settings.cadenceDays.slice(0, settings.maxFollowUps).join(", ")} days after the first email.`}
          </div>
        </div>
      </div>

      <div className="card followups-workspace">
        <div className="followups-workspace-head">
          <UnderlineTabs
            ariaLabel="Follow-up status"
            value={tab}
            onChange={setTab}
            options={[
              { value: "active", label: "Scheduled", count: !view ? null : view.stats.activeCount },
              { value: "completed", label: "Finished", count: !view ? null : view.stats.completedCount },
              { value: "stopped", label: "Stopped", count: !view ? null : view.stats.stoppedCount },
              { value: "failed", label: "Failed", count: !view ? null : view.stats.failedCount },
            ]}
          />
        </div>

        {loading && !view ? (
          <LoadingState label="Loading follow-ups…" lines={3} />
        ) : tab === "active" ? (
          activeRows.length === 0 ? (
            <EmptyState
              title="No follow-ups scheduled"
              actions={
                <Link href="/sent" className="btn btn-sm">
                  View sent emails
                </Link>
              }
            >
              After an email is sent, follow-ups are scheduled here automatically.
            </EmptyState>
          ) : (
            <div className="table-wrap">
              <table className="table followups-table">
                <thead>
                  <tr>
                    <th>Prospect</th>
                    <th>Progress</th>
                    <th>Next send</th>
                    <th>Message</th>
                    <th style={{ textAlign: "right" }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {activeRows.map((row) => {
                    const isBusy = busyAction?.id === row.leadId;
                    const busyKind = isBusy ? busyAction.action : null;
                    const userLocalExact = formatExactDateTime(row.scheduledFor, userTimeZone);
                    const prospectLocalLabel = row.scheduledFor
                      ? prospectScheduleLabel(row.scheduledFor, userTimeZone, row.leadTimeZone, row.location)
                      : null;
                    return (
                      <tr key={row.leadId}>
                        <td>
                          <div style={{ fontWeight: 600, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span>{prospectDisplayName({ business: row.business, contactName: row.contactName, email: row.email })}</span>
                            {row.opened && (
                              <Badge tone="ok">
                                <Eye size={11} style={{ marginRight: 3 }} />
                                Opened{row.openCount > 1 ? ` ${row.openCount}×` : ""}
                              </Badge>
                            )}
                          </div>
                          <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
                            {row.email || "No email"}
                          </div>
                        </td>

                        <td>
                          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                            <span style={{ fontWeight: 600, fontSize: 13 }}>
                              Step {row.nextFollowUpNumber} of {row.maxFollowUps}
                            </span>
                            <span className="num" style={{ fontSize: 12, color: "var(--muted)" }}>
                              {row.followUpsSent} sent so far
                            </span>
                            <StepDots sent={row.followUpsSent} total={row.maxFollowUps} />
                          </div>
                        </td>

                        <td>
                          {row.paused ? (
                            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                              <Badge tone="warn">Paused</Badge>
                              <span style={{ fontSize: 12, color: "var(--muted)" }}>
                                Step {row.nextFollowUpNumber} will not send until resumed
                              </span>
                            </div>
                          ) : (
                            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                              <span className="row" style={{ gap: 6, alignItems: "center" }}>
                                <span style={{ fontWeight: 600, fontSize: 13 }}>{userLocalExact}</span>
                                {nowMs !== null &&
                                row.scheduledFor &&
                                new Date(row.scheduledFor).getTime() < nowMs ? (
                                  <Badge tone="bad">Overdue</Badge>
                                ) : null}
                              </span>
                              {prospectLocalLabel && (
                                <span style={{ fontSize: 12, color: "var(--muted)" }}>
                                  {prospectLocalLabel}
                                </span>
                              )}
                              {row.delayAnchorLabel && (
                                <span style={{ fontSize: 12, color: "var(--muted)" }}>
                                  {row.delayAnchorLabel}
                                </span>
                              )}
                            </div>
                          )}
                        </td>

                        <td>
                          <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 2 }}>
                            {decodeDisplayText(row.subject)}
                          </div>
                          <div
                            style={{
                              fontSize: 12,
                              color: "var(--muted)",
                              whiteSpace: "nowrap",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              maxWidth: "100%",
                            }}
                          >
                            {stripTrackingPixels(row.previewLine)}
                          </div>
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ marginTop: 6 }}
                            onClick={() => openPreviewDrawer(row)}
                          >
                            Preview
                          </button>
                        </td>

                        <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                          <div className="row-actions">
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={isBusy}
                              onClick={() => void handleSendNow(row)}
                            >
                              <Send size={12} aria-hidden="true" />
                              {busyKind === "send" ? "Sending…" : "Send now"}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={isBusy}
                              aria-label="Cancel this follow-up step"
                              onClick={() => void handleAction("cancel", row)}
                            >
                              <X size={12} aria-hidden="true" />
                              {busyKind === "cancel" ? "Cancelling…" : "Cancel step"}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={isBusy}
                              onClick={() => void handleAction("stop", row)}
                              title="Stop all follow-ups for this prospect"
                              aria-label="Stop all follow-ups for this prospect"
                            >
                              <Square size={12} aria-hidden="true" />
                              {busyKind === "stop" ? "Stopping…" : "Stop"}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        ) : tab === "completed" ? (
          completedRows.length === 0 ? (
            <EmptyState title="No finished follow-ups yet">
              Prospects who receive every step without replying will appear here.
            </EmptyState>
          ) : (
            <div className="table-wrap">
              <table className="table followups-table">
                <thead>
                  <tr>
                    <th>Prospect</th>
                    <th>Progress</th>
                    <th>Sent</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {completedRows.map((row: AutoFollowUpCompletedRow) => (
                    <tr key={row.leadId}>
                      <td>
                        <div style={{ fontWeight: 600, display: "flex", alignItems: "center", gap: 6 }}>
                          <span>{prospectDisplayName({ business: row.business, email: row.email })}</span>
                          {row.opened && <Badge tone="ok">Opened</Badge>}
                        </div>
                        <div style={{ fontSize: 12, color: "var(--muted)" }}>{row.email}</div>
                      </td>
                      <td>
                        <span style={{ fontWeight: 600 }}>
                          {row.completedAll
                            ? "All steps sent"
                            : `${row.followUpsSent} of ${row.maxFollowUps} sent`}
                        </span>
                      </td>
                      <td>
                        <div style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 12 }}>
                          {row.sentItems?.length ? (
                            row.sentItems.map((item) => (
                              <span key={item.id}>
                                <strong>Step {item.followupStep}:</strong>{" "}
                                {formatExactDateTime(item.sentAt, userTimeZone)}
                              </span>
                            ))
                          ) : (
                            <span>{formatExactDateTime(row.lastSentAt, userTimeZone)}</span>
                          )}
                        </div>
                      </td>
                      <td>
                        {row.completedAll ? (
                          <Badge tone="ok">
                            <CheckCircle2 size={12} style={{ marginRight: 4 }} />
                            Finished
                          </Badge>
                        ) : (
                          <Badge tone="muted">In progress</Badge>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : tab === "stopped" ? (
          stoppedRows.length === 0 ? (
            <EmptyState title="No stopped follow-ups">
              Prospects who reply, bounce or opt out will appear here.
            </EmptyState>
          ) : (
            <div className="table-wrap">
              <table className="table followups-table">
                <thead>
                  <tr>
                    <th>Prospect</th>
                    <th>Sent</th>
                    <th>Reason</th>
                    <th>Stopped</th>
                  </tr>
                </thead>
                <tbody>
                  {stoppedRows.map((row: AutoFollowUpStoppedRow) => {
                    const meta = formatStopReasonLabel(row.reason);
                    return (
                      <tr key={row.leadId}>
                        <td>
                          <div style={{ fontWeight: 600 }}>{prospectDisplayName({ business: row.business, email: row.email })}</div>
                          <div style={{ fontSize: 12, color: "var(--muted)" }}>{row.email}</div>
                        </td>
                        <td>
                          {row.followUpsSent} / {row.maxFollowUps}
                        </td>
                        <td>
                          <Badge tone={meta.tone}>{meta.label}</Badge>
                        </td>
                        <td>{formatExactDateTime(row.stoppedAt, userTimeZone)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        ) : failedRows.length === 0 ? (
          <EmptyState title="No failed follow-ups">
            If a follow-up fails to send, it will appear here with the reason and a retry option.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="table followups-table">
              <thead>
                <tr>
                  <th>Prospect</th>
                  <th>Step</th>
                  <th>Subject</th>
                  <th>Error</th>
                  <th style={{ textAlign: "right" }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {failedRows.map((row: AutoFollowUpFailedRow) => {
                  const isBusy = busyAction?.id === row.followUpId;
                  return (
                    <tr key={row.followUpId}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{prospectDisplayName({ business: row.business, email: row.email })}</div>
                        <div style={{ fontSize: 12, color: "var(--muted)" }}>{row.email}</div>
                      </td>
                      <td>
                        <Badge tone="bad">Step {row.followupStep} of {row.maxFollowUps}</Badge>
                      </td>
                      <td>
                        <div style={{ fontWeight: 600, fontSize: 13 }}>{decodeDisplayText(row.subject)}</div>
                        <div style={{ fontSize: 12, color: "var(--muted)" }}>
                          {row.sendAttempts} attempt{row.sendAttempts === 1 ? "" : "s"}
                        </div>
                      </td>
                      <td>
                        <div style={{ display: "flex", alignItems: "flex-start", gap: 6, fontSize: 12, color: "var(--bad)" }}>
                          <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
                          <span>{row.lastSendError}</span>
                        </div>
                      </td>
                      <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={isBusy}
                          onClick={() => void handleRetryFailed(row)}
                        >
                          <RotateCcw size={12} />
                          {isBusy ? "Retrying…" : "Retry"}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Preview / Edit Slide-Over Drawer */}
      {selectedRow && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Preview and edit next follow-up"
          className="modal-backdrop"
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 80,
            display: "flex",
            justifyContent: "flex-end",
          }}
          onClick={() => { if (!savingEdit && !sendingNow) setSelectedLeadId(null); }}
        >
          <div
            ref={drawerRef}
            tabIndex={-1}
            className="drawer"
            style={{
              width: "min(560px, 100vw)",
              height: "100%",
              display: "flex",
              flexDirection: "column",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{
                padding: "18px 20px",
                borderBottom: "1px solid var(--line)",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 12,
              }}
            >
              <div>
                <div style={{ fontWeight: 700, fontSize: 16 }}>
                  {prospectDisplayName({ business: selectedRow.business, contactName: selectedRow.contactName, email: selectedRow.email })}
                </div>
                <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
                  Step {selectedRow.nextFollowUpNumber} of {selectedRow.maxFollowUps} ·{" "}
                  {selectedRow.paused
                    ? "Paused"
                    : `Scheduled ${formatExactDateTime(selectedRow.scheduledFor, userTimeZone)}`}
                </div>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-icon"
                aria-label="Close preview"
                disabled={savingEdit || sendingNow}
                onClick={() => setSelectedLeadId(null)}
              >
                <X size={15} />
              </button>
            </div>

            <div style={{ flex: 1, overflowY: "auto", padding: 20, display: "flex", flexDirection: "column", gap: 16 }}>
              <div>
                <label className="label" htmlFor="fu-edit-subject">
                  Subject
                </label>
                <input
                  id="fu-edit-subject"
                  className="input"
                  disabled={savingEdit || sendingNow}
                  value={editSubject}
                  onChange={(e) => setEditSubject(e.target.value)}
                />
              </div>

              <div>
                <label className="label" htmlFor="fu-edit-body">
                  Message
                </label>
                <textarea
                  id="fu-edit-body"
                  className="textarea"
                  rows={8}
                  disabled={savingEdit || sendingNow}
                  value={editBody}
                  onChange={(e) => setEditBody(e.target.value)}
                />
              </div>

              <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={savingEdit || sendingNow || !editSubject.trim() || !editBody.trim()}
                  onClick={() => void handleSaveMessageEdit()}
                >
                  {savingEdit ? "Saving…" : "Save changes"}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={savingEdit || sendingNow || !editSubject.trim() || !editBody.trim()}
                  onClick={() => void handleSendNowFromDrawer()}
                >
                  <Send size={13} />
                  {sendingNow ? "Sending…" : "Send now"}
                </button>
              </div>

              {/* Past thread history */}
              <div style={{ marginTop: 8, borderTop: "1px solid var(--line)", paddingTop: 14 }}>
                <div style={{ fontSize: 12, fontWeight: 700, textTransform: "uppercase", color: "var(--muted)", marginBottom: 10 }}>
                  Earlier in this thread ({selectedRow.threadHistory.length})
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {selectedRow.threadHistory.map((item) => (
                    <div
                      key={item.id}
                      style={{
                        border: "1px solid var(--line)",
                        borderRadius: "var(--radius)",
                        padding: 12,
                        background: "var(--surface-2)",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 6 }}>
                        <strong>
                          {item.kind === "initial" ? "First email" : `Follow-up ${Math.max(1, item.step - 1)}`}
                        </strong>
                        <span style={{ color: "var(--muted)" }}>
                          {formatExactDateTime(item.sentAt, userTimeZone)}
                        </span>
                      </div>
                      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>{item.subject}</div>
                      <div style={{ fontSize: 12, color: "var(--muted)", whiteSpace: "pre-wrap" }}>
                        {stripTrackingPixels(item.body ?? "")}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Sequence Settings Modal */}
      <Modal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        closeDisabled={savingSettings}
        title="Follow-up settings"
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "12px 14px",
              borderRadius: 10,
              border: "1px solid var(--line)",
            }}
          >
            <div>
              <div style={{ fontWeight: 600, fontSize: 14, display: "flex", alignItems: "center", gap: 6 }}>
                <Settings2 size={15} aria-hidden="true" />
                Automatic follow-ups
              </div>
              <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
                Queue and send follow-ups in the same thread after each first email.
              </div>
            </div>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
              <input
                type="checkbox"
                disabled={savingSettings}
                checked={draftSettings.autoFollowUpEnabled}
                onChange={(e) =>
                  setDraftSettings((prev) => ({
                    ...prev,
                    autoFollowUpEnabled: e.target.checked,
                  }))
                }
              />
              <span style={{ fontWeight: 600, fontSize: 13 }}>
                {draftSettings.autoFollowUpEnabled ? "On" : "Off"}
              </span>
            </label>
          </div>

          <div>
            <label className="label" htmlFor="max-followups-select">
              Follow-ups per email
            </label>
            <select
              id="max-followups-select"
              className="select"
              disabled={savingSettings}
              value={draftSettings.maxFollowUps}
              onChange={(e) =>
                setDraftSettings((prev) => ({
                  ...prev,
                  maxFollowUps: Math.max(1, Math.min(5, Number(e.target.value) || 3)),
                }))
              }
            >
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {n} follow-up{n > 1 ? "s" : ""}{n === 5 ? " (default)" : ""}
                </option>
              ))}
            </select>
          </div>

          <div>
            <div className="label">Timing</div>
            <p className="hint" style={{ margin: "0 0 8px" }}>Days after the first email. Each send is moved into the prospect&apos;s morning.</p>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))", gap: 10 }}>
              {Array.from({ length: draftSettings.maxFollowUps }).map((_, idx) => (
                <div key={idx}>
                  <label
                    htmlFor={`fu-cadence-${idx}`}
                    style={{ display: "block", fontSize: 12, color: "var(--muted)", marginBottom: 4 }}
                  >
                    Step {idx + 1} after (days)
                  </label>
                  <input
                    id={`fu-cadence-${idx}`}
                    type="number"
                    min={1}
                    max={30}
                    className="input"
                    disabled={savingSettings}
                    value={Number.isFinite(draftSettings.cadenceDays[idx]) ? draftSettings.cadenceDays[idx] : ""}
                    onChange={(e) => {
                      // Keep the typed value so validation can explain a bad
                      // timing instead of silently clamping it to another day.
                      const val = e.target.value === "" ? Number.NaN : Number(e.target.value);
                      setDraftSettings((prev) => {
                        const nextCadence = [...prev.cadenceDays];
                        while (nextCadence.length < 5) {
                          nextCadence.push(DEFAULT_LOCAL_SETTINGS.cadenceDays[nextCadence.length] ?? 14);
                        }
                        nextCadence[idx] = val;
                        return { ...prev, cadenceDays: nextCadence };
                      });
                    }}
                  />
                </div>
              ))}
            </div>
          </div>

          {validateCadenceDays(draftSettings.cadenceDays, draftSettings.maxFollowUps) && (
            <Banner tone="warn">{validateCadenceDays(draftSettings.cadenceDays, draftSettings.maxFollowUps)}</Banner>
          )}
          <div className="row" style={{ justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
            <button type="button" className="btn" disabled={savingSettings} onClick={() => setSettingsOpen(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={savingSettings || !view || Boolean(validateCadenceDays(draftSettings.cadenceDays, draftSettings.maxFollowUps))}
              onClick={() => void handleSaveSettings()}
            >
              {savingSettings ? "Saving…" : "Save settings"}
            </button>
          </div>
        </div>
      </Modal>
    </main>
  );
}
