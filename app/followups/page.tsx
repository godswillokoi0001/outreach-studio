"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Eye,
  RotateCcw,
  Send,
  Settings2,
  SlidersHorizontal,
  Square,
  X,
} from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { Badge, Banner, Empty, ErrorBanner, LoadingState, Modal, Stat } from "@/components/ui";
import { WorkspaceHeader } from "@/components/ui/WorkspaceHeader";
import { useDialogFocus } from "@/components/ui/useDialogFocus";
import { toast } from "@/components/Feedback";
import { authedGet, authedPost, authedPut, errorMessage } from "@/lib/client";
import { stripTrackingPixels } from "@/lib/email-format";
import { processDueScheduledSends } from "@/lib/pipeline-client";
import { scheduleLabel } from "@/lib/scheduler-plan";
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
};

const DEFAULT_LOCAL_SETTINGS: AutoFollowUpSettings = {
  autoFollowUpEnabled: true,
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
      return { label: "Opted Out", tone: "warn" };
    case "Do not contact":
      return { label: "Do Not Contact", tone: "warn" };
    default:
      return { label: reason === "Cancelled" ? "Cancelled" : "Stopped Manually", tone: "muted" };
  }
}

function StepDots({ sent, total }: { sent: number; total: number }) {
  return (
    <span
      className="inline-flex items-center gap-1"
      title={`${sent} of ${total} automatic follow-ups sent`}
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
              background: isDone
                ? "var(--ok, #16a34a)"
                : isNext
                  ? "var(--brand, #2563eb)"
                  : "var(--border, #d4d4d8)",
              boxShadow: isNext ? "0 0 0 2px rgba(37, 99, 235, 0.2)" : undefined,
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
    const timer = window.setInterval(tick, 60_000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, []);
  const [busyLeadId, setBusyLeadId] = useState<string | null>(null);

  // Settings popover / modal state
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draftSettings, setDraftSettings] = useState<AutoFollowUpSettings>(DEFAULT_LOCAL_SETTINGS);
  const [savingSettings, setSavingSettings] = useState(false);

  // Preview / Edit slide-over drawer state
  const [selectedLeadId, setSelectedLeadId] = useState<string | null>(null);
  const [editSubject, setEditSubject] = useState("");
  const [editBody, setEditBody] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [sendingNow, setSendingNow] = useState(false);
  const [clockMs, setClockMs] = useState(() => Date.now());
  const [dueError, setDueError] = useState<string | null>(null);
  const lastDueFlushAt = useRef(0);

  const userTimeZone = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
      return "UTC";
    }
  }, []);

  const loadView = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    setError(null);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    try {
      const data = await authedGet<FollowUpsView & { ok?: boolean }>("/api/follow-ups", { signal: controller.signal });
      setView(data);
      setDraftSettings(data.settings ?? DEFAULT_LOCAL_SETTINGS);
    } catch (err) {
      setError(err instanceof DOMException && err.name === "AbortError" ? "Follow-up schedule timed out. Please retry." : errorMessage(err));
    } finally {
      window.clearTimeout(timeout);
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!user?.uid) return;
    let active = true;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    authedGet<FollowUpsView & { ok?: boolean }>("/api/follow-ups", { signal: controller.signal })
      .then((data) => {
        if (!active) return;
        setView(data);
        setDraftSettings(data.settings ?? DEFAULT_LOCAL_SETTINGS);
        setError(null);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof DOMException && err.name === "AbortError" ? "Follow-up schedule timed out. Please retry." : errorMessage(err));
      })
      .finally(() => {
        window.clearTimeout(timeout);
        if (active) setLoading(false);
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
    setEditSubject(row.subject);
    setEditBody(stripTrackingPixels(row.body));
  }

  async function handleAction(
    action: "cancel" | "stop",
    row: AutoFollowUpActiveRow,
  ) {
    const label = row.business || row.email || "this prospect";
    if (action === "stop" && !window.confirm(`Stop automatic follow-ups permanently for ${label}?`)) {
      return;
    }
    if (action === "cancel" && !window.confirm(`Cancel Follow-Up Step ${row.nextFollowUpNumber} of ${row.maxFollowUps} for ${label}?`)) {
      return;
    }
    setBusyLeadId(row.leadId);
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
        title: action === "cancel" ? "Follow-up cancelled." : "Automatic follow-ups stopped for this prospect.",
      });
    } catch (err) {
      toast({ tone: "bad", title: "Could not update follow-up", message: errorMessage(err) });
    } finally {
      setBusyLeadId(null);
    }
  }

  async function handleRetryFailed(row: AutoFollowUpFailedRow) {
    setBusyLeadId(row.followUpId);
    try {
      const next = await authedPost<FollowUpsView>("/api/follow-ups", {
        action: "retry",
        followUpId: row.followUpId,
      });
      setView(next);
      toast({ tone: "ok", title: "Follow-up re-queued", message: "Moved back to Scheduled Follow-Ups." });
    } catch (err) {
      toast({ tone: "bad", title: "Could not retry follow-up", message: errorMessage(err) });
    } finally {
      setBusyLeadId(null);
    }
  }

  async function handleSaveMessageEdit() {
    if (!selectedRow || !editBody.trim()) {
      toast({ tone: "bad", title: "Message body cannot be empty." });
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
      toast({ tone: "ok", title: "Follow-up saved cleanly (will send verbatim)." });
    } catch (err) {
      toast({ tone: "bad", title: "Could not save message", message: errorMessage(err) });
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleSendNowFromDrawer() {
    if (!user || !selectedRow) return;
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
    setBusyLeadId(row.leadId);
    setDueError(null);
    try {
      const res = await authedPost<{ ok: boolean; error?: string; blockedReason?: string }>(
        "/api/follow-ups/send-now",
        { followUpId: row.nextMessageId, messageId: row.nextMessageId },
        { attachWorkspace: true },
      );
      if (!res.ok) throw new Error(res.blockedReason || res.error || "Gmail did not confirm the send.");
      toast({ tone: "ok", title: "Follow-up sent", message: "The next follow-up was queued automatically." });
      await loadView(true);
    } catch (err) {
      const message = errorMessage(err);
      setDueError(message);
      toast({ tone: "bad", title: "Send failed", message });
    } finally {
      setBusyLeadId(null);
    }
  }

  async function handleSaveSettings() {
    setSavingSettings(true);
    try {
      const res = await authedPut<{ settings: AutoFollowUpSettings; view: FollowUpsView }>(
        "/api/follow-ups/settings",
        draftSettings,
      );
      if (res.view) setView(res.view);
      setDraftSettings(res.settings ?? draftSettings);
      setSettingsOpen(false);
      toast({ tone: "ok", title: "Automatic follow-up settings saved." });
    } catch (err) {
      toast({ tone: "bad", title: "Could not save settings", message: errorMessage(err) });
    } finally {
      setSavingSettings(false);
    }
  }

  const settings = view?.settings ?? draftSettings;
  const automation = view?.automation ?? null;
  const automationLive = automation ? automation.state === "live" : settings.autoFollowUpEnabled;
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
    if (!user?.uid) return;
    setDueError(null);
    try {
      const result = await processDueScheduledSends(user.uid, { limit: 8 });
      if (result.blockedReason || result.skippedReason) setDueError(result.blockedReason || result.skippedReason);
      await loadView(true);
    } catch (err) {
      setDueError(errorMessage(err));
    }
  }

  return (
    <main className="page followups-page">
      <WorkspaceHeader
        eyebrow="Outreach"
        title="Follow-ups"
        summary="Follow-ups run automatically after every sent email, unless a prospect replies, bounces, or reaches the limit."
        primary={
          dueRows.length > 0 ? (
            <button type="button" className="btn btn-sm btn-primary" onClick={() => void handleSendDueNow()}>
              <Send size={14} aria-hidden="true" />
              Send due now ({dueRows.length})
            </button>
          ) : undefined
        }
        secondary={
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setDraftSettings(settings);
              setSettingsOpen(true);
            }}
          >
            <SlidersHorizontal size={14} aria-hidden="true" />
            Sequence settings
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
            <button type="button" className="btn btn-sm" onClick={() => void handleSendDueNow()}>Retry Due Now</button>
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
                  ? "New sent emails won't queue follow-ups until you turn them back on in Sequence settings."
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
      ) : !settings.autoFollowUpEnabled ? (
        <Banner tone="warn">
          <strong>Automatic follow-ups are turned off.</strong> New sent emails won&apos;t queue follow-ups until you turn automatic follow-ups back on in Sequence settings.
        </Banner>
      ) : null}

      <div className="followups-summary">
        <Stat
          label="Scheduled"
          value={view?.stats.activeCount ?? 0}
          note={`Up to ${settings.maxFollowUps} automatic follow-ups per email`}
          accent
        />
        <Stat
          label="Finished all steps"
          value={view?.stats.completedCount ?? 0}
          note={`Reached ${settings.maxFollowUps} / ${settings.maxFollowUps} and stopped automatically`}
        />
        <Stat
          label="Stopped"
          value={view?.stats.stoppedCount ?? 0}
          note="Replied, bounced, opted out, or stopped"
        />
        <div className="followups-pulse">
          <div className="followups-pulse-heading">
            <span className={`followups-status-dot${automationLive ? " is-live" : ""}`} />
            <span>{automationLive ? "Automation is live" : automation?.state?.startsWith("blocked") ? "Automation is blocked" : "Automation is paused"}</span>
          </div>
          <div className="followups-pulse-copy">
            {dueRows.length > 0
              ? `${dueRows.length} follow-up${dueRows.length === 1 ? " is" : "s are"} ready to send now.`
              : `Next messages follow a ${settings.cadenceDays.slice(0, settings.maxFollowUps).join(" · ")} day cadence.`}
          </div>
          <div className="followups-pulse-meta">
            <span>{activeRows.length} active sequence{activeRows.length === 1 ? "" : "s"}</span>
            <span>{settings.maxFollowUps} max follow-ups</span>
          </div>
        </div>
      </div>

      {/* Tabs + schedule legend */}
      <div className="card followups-workspace">
        <div className="followups-workspace-head">
          <div className="segmented" role="tablist" aria-label="Follow-up status">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "active"}
              className={tab === "active" ? "btn btn-sm segmented-on" : "btn btn-sm"}
              onClick={() => setTab("active")}
            >
              Scheduled ({view?.stats.activeCount ?? 0})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "completed"}
              className={tab === "completed" ? "btn btn-sm segmented-on" : "btn btn-sm"}
              onClick={() => setTab("completed")}
            >
              Sent / finished ({view?.stats.completedCount ?? 0})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "stopped"}
              className={tab === "stopped" ? "btn btn-sm segmented-on" : "btn btn-sm"}
              onClick={() => setTab("stopped")}
            >
              Stopped ({view?.stats.stoppedCount ?? 0})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "failed"}
              className={tab === "failed" ? "btn btn-sm segmented-on" : "btn btn-sm"}
              onClick={() => setTab("failed")}
            >
              Failed ({view?.stats.failedCount ?? 0})
            </button>
          </div>

          <div className="followups-cadence-chip">
            <Clock size={13} />
            <span>
              Timing: {settings.cadenceDays.slice(0, settings.maxFollowUps).map((d, i) => `step ${i + 1} after ${d} day${d === 1 ? "" : "s"}`).join(" · ")}
            </span>
          </div>
        </div>

        {loading && !view ? (
          <LoadingState label="Loading automatic follow-up schedule…" lines={3} />
        ) : tab === "active" ? (
          activeRows.length === 0 ? (
            <Empty title="No active automatic follow-ups">
              <p style={{ marginTop: 6, color: "var(--muted)", fontSize: 13 }}>
                Once an initial email is sent, Follow-Up 1 through {settings.maxFollowUps} are scheduled automatically here with exact dates and previews.
              </p>
              <Link href="/sent" className="btn btn-sm" style={{ marginTop: 10 }}>
                Open Sent Emails
              </Link>
            </Empty>
          ) : (
            <div className="table-wrap">
              <table className="table" style={{ width: "100%" }}>
                <thead>
                  <tr>
                    <th>Prospect</th>
                    <th>Progress</th>
                    <th>Next Auto-Send Date &amp; Time</th>
                    <th>Next follow-up message</th>
                    <th style={{ textAlign: "right" }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {activeRows.map((row) => {
                    const isBusy = busyLeadId === row.leadId;
                    const userLocalExact = formatExactDateTime(row.scheduledFor, userTimeZone);
                    const prospectLocalLabel = row.scheduledFor
                      ? scheduleLabel(row.scheduledFor, userTimeZone, row.leadTimeZone, row.location)
                      : null;
                    return (
                      <tr key={row.leadId}>
                        <td style={{ minWidth: 200 }}>
                          <div style={{ fontWeight: 600, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span>{row.business || row.contactName || row.email || "Prospect"}</span>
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

                        <td style={{ minWidth: 150 }}>
                          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                            <span style={{ fontWeight: 600, fontSize: 13 }}>
                              Step {row.nextFollowUpNumber} of {row.maxFollowUps}
                            </span>
                            <span style={{ fontSize: 12, color: "var(--muted)" }}>
                              {row.followUpsSent} of {row.maxFollowUps} sent
                            </span>
                            <StepDots sent={row.followUpsSent} total={row.maxFollowUps} />
                          </div>
                        </td>

                        <td style={{ minWidth: 220 }}>
                          {row.paused ? (
                            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                              <Badge tone="warn">Paused by user</Badge>
                              <span style={{ fontSize: 12, color: "var(--muted)" }}>
                                Follow-Up #{row.nextFollowUpNumber} won&apos;t send until resumed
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
                                  {prospectLocalLabel} · Sends automatically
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

                        <td style={{ maxWidth: 320 }}>
                          <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 2 }}>
                            {row.subject}
                          </div>
                          <div
                            style={{
                              fontSize: 12,
                              color: "var(--muted)",
                              whiteSpace: "nowrap",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              maxWidth: 300,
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
                            Preview / Edit
                          </button>
                        </td>

                        <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                          <div className="row" style={{ justifyContent: "flex-end", gap: 6 }}>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={isBusy}
                              onClick={() => void handleSendNow(row)}
                            >
                              <Send size={12} />
                              Send Now
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={isBusy}
                              onClick={() => void handleAction("cancel", row)}
                            >
                              <X size={12} />
                              Cancel
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={isBusy}
                              onClick={() => void handleAction("stop", row)}
                              title="Stop all future follow-ups for this prospect"
                            >
                              <Square size={12} />
                              Stop Prospect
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
            <Empty title="No sent or completed follow-ups yet">
              <p style={{ marginTop: 6, color: "var(--muted)", fontSize: 13 }}>
                Follow-ups sent from your queue and prospects reaching all {settings.maxFollowUps} of {settings.maxFollowUps} steps appear here.
              </p>
            </Empty>
          ) : (
            <div className="table-wrap">
              <table className="table" style={{ width: "100%" }}>
                <thead>
                  <tr>
                    <th>Prospect</th>
                    <th>Progress</th>
                    <th>Sent Follow-Up Timestamps</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {completedRows.map((row: AutoFollowUpCompletedRow) => (
                    <tr key={row.leadId}>
                      <td>
                        <div style={{ fontWeight: 600, display: "flex", alignItems: "center", gap: 6 }}>
                          <span>{row.business || row.email || "Prospect"}</span>
                          {row.opened && <Badge tone="ok">Opened</Badge>}
                        </div>
                        <div style={{ fontSize: 12, color: "var(--muted)" }}>{row.email}</div>
                      </td>
                      <td>
                        <span style={{ fontWeight: 600 }}>
                          {row.completedAll
                            ? `${row.maxFollowUps} of ${row.maxFollowUps} completed`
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
                            {row.maxFollowUps} of {row.maxFollowUps} completed
                          </Badge>
                        ) : (
                          <Badge tone="muted">In Progress</Badge>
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
            <Empty title="No stopped sequences">
              <p style={{ marginTop: 6, color: "var(--muted)", fontSize: 13 }}>
                Prospects who reply, bounce, opt out, or are cancelled appear here.
              </p>
            </Empty>
          ) : (
            <div className="table-wrap">
              <table className="table" style={{ width: "100%" }}>
                <thead>
                  <tr>
                    <th>Prospect</th>
                    <th>Follow-Ups Sent</th>
                    <th>Stop Reason</th>
                    <th>Stopped At</th>
                  </tr>
                </thead>
                <tbody>
                  {stoppedRows.map((row: AutoFollowUpStoppedRow) => {
                    const meta = formatStopReasonLabel(row.reason);
                    return (
                      <tr key={row.leadId}>
                        <td>
                          <div style={{ fontWeight: 600 }}>{row.business || row.email || "Prospect"}</div>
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
          <Empty title="No failed follow-ups">
            <p style={{ marginTop: 6, color: "var(--muted)", fontSize: 13 }}>
              Any follow-up that fails to send appears here with its exact error and a Retry button.
            </p>
          </Empty>
        ) : (
          <div className="table-wrap">
            <table className="table" style={{ width: "100%" }}>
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
                  const isBusy = busyLeadId === row.followUpId;
                  return (
                    <tr key={row.followUpId}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{row.business || row.email || "Prospect"}</div>
                        <div style={{ fontSize: 12, color: "var(--muted)" }}>{row.email}</div>
                      </td>
                      <td>
                        <Badge tone="bad">Step {row.followupStep} of {row.maxFollowUps}</Badge>
                      </td>
                      <td style={{ maxWidth: 260 }}>
                        <div style={{ fontWeight: 600, fontSize: 13 }}>{row.subject}</div>
                        <div style={{ fontSize: 12, color: "var(--muted)" }}>
                          Attempts: {row.sendAttempts}
                        </div>
                      </td>
                      <td style={{ maxWidth: 340 }}>
                        <div style={{ display: "flex", alignItems: "flex-start", gap: 6, fontSize: 12, color: "var(--bad, #b91c1c)" }}>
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
                          Retry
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
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 80,
            background: "rgba(15, 23, 42, 0.45)",
            display: "flex",
            justifyContent: "flex-end",
          }}
          onClick={() => { if (!savingEdit && !sendingNow) setSelectedLeadId(null); }}
        >
          <div
            ref={drawerRef}
            tabIndex={-1}
            style={{
              width: "min(560px, 100vw)",
              height: "100%",
              background: "var(--card, #ffffff)",
              borderLeft: "1px solid var(--border)",
              display: "flex",
              flexDirection: "column",
              boxShadow: "-12px 0 32px rgba(0, 0, 0, 0.14)",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{
                padding: "18px 20px",
                borderBottom: "1px solid var(--border)",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 12,
              }}
            >
              <div>
                <div style={{ fontWeight: 700, fontSize: 16 }}>
                  {selectedRow.business || selectedRow.contactName || selectedRow.email}
                </div>
                <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
                  Follow-Up #{selectedRow.nextFollowUpNumber} of {selectedRow.maxFollowUps} ·{" "}
                  {selectedRow.paused
                    ? "Paused"
                    : `Scheduled ${formatExactDateTime(selectedRow.scheduledFor, userTimeZone)}`}
                </div>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                aria-label="Close preview"
                onClick={() => setSelectedLeadId(null)}
              >
                <X size={15} />
              </button>
            </div>

            <div style={{ flex: 1, overflowY: "auto", padding: 20, display: "flex", flexDirection: "column", gap: 16 }}>
              <div>
                <label className="label" htmlFor="fu-edit-subject">
                  Subject (same thread)
                </label>
                <input
                  id="fu-edit-subject"
                  className="input"
                  value={editSubject}
                  onChange={(e) => setEditSubject(e.target.value)}
                />
              </div>

              <div>
                <label className="label" htmlFor="fu-edit-body">
                  Next follow-up message
                </label>
                <textarea
                  id="fu-edit-body"
                  className="textarea"
                  rows={8}
                  value={editBody}
                  onChange={(e) => setEditBody(e.target.value)}
                />
              </div>

              <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={savingEdit || sendingNow}
                  onClick={() => void handleSaveMessageEdit()}
                >
                  {savingEdit ? "Saving…" : "Save Edit"}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={savingEdit || sendingNow}
                  onClick={() => void handleSendNowFromDrawer()}
                >
                  <Send size={13} />
                  {sendingNow ? "Sending…" : "Send Now"}
                </button>
              </div>

              {/* Past thread history */}
              <div style={{ marginTop: 8, borderTop: "1px solid var(--border)", paddingTop: 14 }}>
                <div style={{ fontSize: 12, fontWeight: 700, textTransform: "uppercase", color: "var(--muted)", marginBottom: 10 }}>
                  Already Sent in This Thread ({selectedRow.threadHistory.length})
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {selectedRow.threadHistory.map((item) => (
                    <div
                      key={item.id}
                      style={{
                        border: "1px solid var(--border)",
                        borderRadius: 10,
                        padding: 12,
                        background: "var(--bg-soft, rgba(148, 163, 184, 0.08))",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 6 }}>
                        <strong>
                          {item.kind === "initial" ? "Initial Email" : `Follow-Up #${Math.max(1, item.step - 1)}`}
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
        title="Automatic follow-up settings"
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "12px 14px",
              borderRadius: 10,
              border: "1px solid var(--border)",
            }}
          >
            <div>
              <div style={{ fontWeight: 600, fontSize: 14, display: "flex", alignItems: "center", gap: 6 }}>
                <Settings2 size={15} />
                Auto Follow-Ups
              </div>
              <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
                Automatically queue and send same-thread follow-ups after every initial send.
              </div>
            </div>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={draftSettings.autoFollowUpEnabled}
                onChange={(e) =>
                  setDraftSettings((prev) => ({
                    ...prev,
                    autoFollowUpEnabled: e.target.checked,
                  }))
                }
              />
              <span style={{ fontWeight: 600, fontSize: 13 }}>
                {draftSettings.autoFollowUpEnabled ? "ON" : "OFF"}
              </span>
            </label>
          </div>

          <div>
            <label className="label" htmlFor="max-followups-select">
              Most follow-ups per email (1–5)
            </label>
            <select
              id="max-followups-select"
              className="input"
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
                  {n} automatic follow-up{n > 1 ? "s" : ""}{n === 5 ? " (Default)" : ""}
                </option>
              ))}
            </select>
          </div>

          <div>
            <div className="label">Days after the first email, per step</div>
            <p className="hint" style={{ margin: "0 0 8px" }}>Each step is then moved into the prospect&apos;s best sending hours.</p>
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
                    value={draftSettings.cadenceDays[idx] ?? DEFAULT_LOCAL_SETTINGS.cadenceDays[idx] ?? 14}
                    onChange={(e) => {
                      const val = Math.max(1, Math.min(30, Number(e.target.value) || 1));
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

          <div className="row" style={{ justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
            <button type="button" className="btn" onClick={() => setSettingsOpen(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={savingSettings}
              onClick={() => void handleSaveSettings()}
            >
              {savingSettings ? "Saving…" : "Save Settings"}
            </button>
          </div>
        </div>
      </Modal>
    </main>
  );
}
