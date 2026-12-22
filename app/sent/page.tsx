"use client";

import Link from "next/link";

import { prospectDisplayName } from "@/lib/review-queue";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarClock, Loader2, RotateCcw, Send, Trash2 } from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { Badge, Card, EmptyState, ErrorBanner, LoadingState, Modal, Pager } from "@/components/ui";
import { FixAndRerunReport } from "@/components/ui/FixAndRerunReport";
import { MobileFeedRow } from "@/components/ui/MobileFeedRow";
import { UnderlineTabs } from "@/components/ui/UnderlineTabs";
import { WorkspaceHeader } from "@/components/ui/WorkspaceHeader";
import { useConfirm, useToast } from "@/components/Feedback";
import { authedPost, errorMessage } from "@/lib/client";
import { isVerifiedSent, sortNewestFirst } from "@/lib/send-counts";
import { isFailureUnfixable, readFailureDiagnosisFromMessage } from "@/lib/send-failure";
import { runFixAndRerunFailed, type FixAndRerunLiveState } from "@/lib/fix-and-rerun-client";
import {
  cancelScheduledMessages,
  scheduleApprovedMessages,
  sendMessageNow,
} from "@/lib/pipeline-client";
import { runWithAutoRetry } from "@/lib/resilience/client-runner";
import { startGoogleConnection } from "@/lib/workspace";
import {
  clearOpenEvents,
  deleteMessages,
  listLeads,
  listMessages,
  listOpenEvents,
  updateLeadFields,
  updateMessageStatus,
} from "@/lib/store";
import { formatEmailHtml } from "@/lib/email-format";
import { fmtDate, label, statusTone } from "@/lib/format";
import type { EmailOpen, Lead, Message } from "@/lib/types";

interface SentRow extends Message {
  business: string | null;
  lead_email: string | null;
}

const PAGE_SIZE = 20;

const OPEN_TIP = "Opening the email in Gmail can record an open. View it here instead.";

export default function SentPage() {
  const { user, reconnectWorkspace } = useAuth();
  const confirmDialog = useConfirm();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [fixProgress, setFixProgress] = useState<string | null>(null);
  const [fixLiveState, setFixLiveState] = useState<FixAndRerunLiveState | null>(null);
  const fixStopRef = useRef(false);
  const [tab, setTab] = useState("sent");
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<SentRow | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [opens, setOpens] = useState<EmailOpen[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const [m, l, o] = await Promise.all([
        listMessages(user.uid, { force: true }),
        listLeads(user.uid),
        listOpenEvents(user.uid),
      ]);
      setMessages(m);
      setLeads(l);
      setOpens(o);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [user.uid]);

  useEffect(() => {
    const onRefresh = () => void reload();
    window.addEventListener("os:data-refreshed", onRefresh);
    return () => window.removeEventListener("os:data-refreshed", onRefresh);
  }, [reload]);

  useEffect(() => {
    let active = true;
    Promise.all([listMessages(user.uid), listLeads(user.uid), listOpenEvents(user.uid)]).then(
      ([m, l, o]) => {
        if (!active) return;
        setMessages(m);
        setLeads(l);
        setOpens(o);
        setError(null);
        setLoading(false);
      },
      (err) => {
        if (!active) return;
        setError(errorMessage(err));
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [user.uid]);

  const rows: SentRow[] = useMemo(() => {
    const leadMap = new Map(leads.map((l) => [l.id, l]));
    // Only a Gmail-confirmed send counts as "sent". Failed, bounced, cancelled,
    // and in-flight rows stay visible under their respective tabs.
    return sortNewestFirst(messages
      .filter(
        (m) =>
          isVerifiedSent(m) ||
          m.status === "failed" ||
          m.status === "bounced" ||
          m.status === "cancelled" ||
          m.status === "sending",
      )
      .map((m) => {
        const lead = leadMap.get(m.lead_id);
        return {
          ...m,
          business: prospectDisplayName({ business: lead?.business, contactName: lead?.contact_name, email: m.to_email ?? lead?.email, website: lead?.website }),
          lead_email: m.to_email ?? lead?.email ?? null,
        };
      })
      );
  }, [messages, leads]);

  // Reconcile Gmail's bounce notices once per visit, then reload the truth.
  useEffect(() => {
    let active = true;
    authedPost("/api/emails/sync-bounces", {}, { silent: true, attachWorkspace: true })
      .then(() => {
        if (active) void reload();
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [user.uid, reload]);

  // Opens arrive after the email is read, so keep the list fresh instead of
  // showing "Not yet" until the page is reloaded by hand.
  useEffect(() => {
    let active = true;
    let lastRefreshAt = 0;
    const refresh = () => {
      if (document.hidden) return;
      if (Date.now() - lastRefreshAt < 5_000) return;
      lastRefreshAt = Date.now();
      listOpenEvents(user.uid)
        .then((next) => {
          if (active) setOpens(next);
        })
        .catch(() => undefined);
    };
    // One read a minute, never while the tab is in the background: every tick
    // is a real table scan on Supabase.
    const timer = window.setInterval(refresh, 120_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [user.uid]);

  /** Take a sent email out of the sent list and put it back in review. */
  const revertToReview = async (message: SentRow) => {
    if (!(message.status === "sent" && message.gmail_id)) {
      toast.info("Only a confirmed sent email can go back to review", "Failed, bounced or cancelled emails keep their history here; fix or reschedule them instead.");
      return;
    }
    const ok = await confirmDialog({
      title: "Send this email back to review?",
      message:
        "It leaves the sent list and returns to the review queue, where you can edit it or approve it again. The recipient already received the original message.",
      confirmLabel: "Back to review",
      cancelLabel: "Keep as sent",
      tone: "info",
    });
    if (!ok) return;
    setBusy(message.id);
    try {
      await updateMessageStatus(user.uid, message.id, "pending_approval", {
        sent_at: null,
        gmail_id: null,
        thread_id: null,
        error: null,
        approved_at: null,
      });
      if (message.lead_id) {
        await updateLeadFields(user.uid, message.lead_id, { status: "email_generated" });
      }
      setOpen(null);
      await reload();
      toast.success("Moved back to review", "The email is waiting in Email Review.");
    } catch (err) {
      toast.error("Could not move the email", errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  /** Clear accidental/self opens for a single message and dismiss its open alert. */
  const resetMessageOpen = async (message: SentRow) => {
    setBusy(`reset-open:${message.id}`);
    try {
      await authedPost("/api/emails/reset-open", { messageId: message.id });
      await reload();
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("os:data-refreshed"));
      }
      toast.success("Open reset", "Open status cleared for this email.");
    } catch (err) {
      toast.error("Could not reset open", errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  /** Delete every recorded open so the Opened column and signals start fresh. */
  const clearOpens = async () => {
    const ok = await confirmDialog({
      title: "Clear the open history?",
      message:
        `${opens.length} recorded open${opens.length === 1 ? "" : "s"} are deleted. The sent emails stay, and new opens are still tracked from now on. This cannot be undone.`,
      confirmLabel: "Clear history",
      tone: "bad",
    });
    if (!ok) return;
    setBusy("clears-opens");
    try {
      const removed = await clearOpenEvents(user.uid);
      await reload();
      toast.success(
        "Open history cleared",
        `${removed} open${removed === 1 ? "" : "s"} removed. New opens are still recorded.`,
      );
    } catch (err) {
      toast.error("Could not clear the open history", errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const reconnectGoogle = async () => {
    if (busy !== null) return;
    setBusy("reconnect");
    setError(null);
    try {
      const redirecting = await startGoogleConnection();
      if (!redirecting) {
        const ok = await reconnectWorkspace(true);
        if (!ok) {
          toast.error(
            "Could not open Google sign-in",
            "Open Integrations and reconnect Gmail there.",
          );
        }
      }
    } catch (err) {
      toast.error("Could not open Google sign-in", errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const openStats = useMemo(() => {
    const map = new Map<string, { count: number; last: string }>();
    for (const event of opens) {
      const current = map.get(event.message_id);
      if (!current) {
        map.set(event.message_id, { count: 1, last: event.opened_at });
      } else {
        current.count += 1;
        if (event.opened_at > current.last) current.last = event.opened_at;
      }
    }
    for (const message of messages) {
      const msgLast = message.last_opened_at || message.opened_at;
      const msgCount = Math.max(0, Number(message.open_count ?? 0) || (msgLast ? 1 : 0));
      if (!msgLast && msgCount === 0) continue;
      const current = map.get(message.id);
      if (!current) {
        map.set(message.id, {
          count: Math.max(1, msgCount),
          last: msgLast || message.updated_at,
        });
      } else {
        current.count = Math.max(current.count, msgCount);
        if (msgLast && msgLast > current.last) current.last = msgLast;
      }
    }
    return map;
  }, [opens, messages]);

  const counts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const r of rows) {
      const bucket = r.status === "bounced" ? "failed" : r.status;
      map[bucket] = (map[bucket] ?? 0) + 1;
    }
    return map;
  }, [rows]);

  const failedIds = useMemo(
    () => rows.filter((r) => r.status === "failed" || r.status === "bounced").map((r) => r.id),
    [rows],
  );
  const unfixableIds = useMemo(
    () =>
      rows
        .filter((r) => {
          if (r.status !== "failed" && r.status !== "bounced") return false;
          return isFailureUnfixable(r, r.lead_email);
        })
        .map((r) => r.id),
    [rows],
  );
  const fixableFailedIds = useMemo(() => {
    const unfixableSet = new Set(unfixableIds);
    return failedIds.filter((id) => !unfixableSet.has(id));
  }, [failedIds, unfixableIds]);
  const cancelledIds = useMemo(
    () => rows.filter((r) => r.status === "cancelled").map((r) => r.id),
    [rows],
  );

  const moveCancelledToApproved = async (ids: string[]) => {
    if (ids.length === 0) return;
    setBusy(ids.length === 1 ? `recover:${ids[0]}` : "recover_all_cancelled");
    setError(null);
    try {
      const res = await cancelScheduledMessages(user.uid, { messageIds: ids });
      await reload();
      if (res.updatedIds.length === 0) {
        toast.error("Nothing was moved", "Those emails are no longer cancelled, so they were left as they are.");
      } else if (res.updatedIds.length < ids.length) {
        toast.info(
          `Moved ${res.updatedIds.length} of ${ids.length} back to Approved`,
          "The rest were no longer cancelled and were left as they are.",
        );
      } else {
        toast.success(
          res.updatedIds.length === 1
            ? "Moved back to Approved."
            : `Moved ${res.updatedIds.length} cancelled emails back to Approved.`,
          "You can send or schedule them from Email Review.",
        );
      }
      if (open && ids.includes(open.id)) setOpen(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const sendCancelledNow = async (id: string) => {
    setBusy(`send:${id}`);
    setError(null);
    try {
      const recovered = await cancelScheduledMessages(user.uid, { messageIds: [id] });
      if (!recovered.updatedIds.includes(id)) {
        await reload();
        toast.error("Nothing was sent", "That email is no longer cancelled, so it was left as it is.");
        return;
      }
      const res = await sendMessageNow(user.uid, id);
      await reload();
      toast.success("Sent now", res.info);
      if (open && open.id === id) setOpen(null);
    } catch (err) {
      await reload().catch(() => undefined);
      setError(`${errorMessage(err)} The list has been refreshed to show its current state.`);
    } finally {
      setBusy(null);
    }
  };

  const rescheduleCancelled = async (id: string) => {
    setBusy(`schedule:${id}`);
    setError(null);
    try {
      const recovered = await cancelScheduledMessages(user.uid, { messageIds: [id] });
      if (!recovered.updatedIds.includes(id)) {
        await reload();
        toast.error("Nothing was scheduled", "That email is no longer cancelled, so it was left as it is.");
        return;
      }
      const res = await runWithAutoRetry({
        label: "Reschedule canceled email",
        execute: () => scheduleApprovedMessages(user.uid, { ids: [id] }),
      });
      await reload();
      if (res.scheduled > 0) {
        toast.success("Scheduled", res.info);
      } else {
        toast.info("Moved to Approved", res.info);
      }
      if (open && open.id === id) setOpen(null);
    } catch (err) {
      await reload().catch(() => undefined);
      setError(`${errorMessage(err)} The list has been refreshed to show its current state.`);
    } finally {
      setBusy(null);
    }
  };

  const fixAndRerun = async (ids: string[]) => {
    if (ids.length === 0) return;
    if (ids.length > 1) {
      const ok = await confirmDialog({
        title: `Fix and resend ${ids.length} failed emails?`,
        message: "Each address is re-verified and wording repaired before resending. Anything that still cannot pass Gatekeeper stays held and is not sent.",
        confirmLabel: `Fix and resend ${ids.length}`,
        tone: "info",
      });
      if (!ok) return;
    }
    fixStopRef.current = false;
    const businessById: Record<string, string> = {};
    for (const row of rows) {
      businessById[row.id] = row.business ?? "Untitled prospect";
    }
    setBusy(ids.length === 1 ? `fix:${ids[0]}` : "fix_all_failed");
    setError(null);
    setFixProgress(
      ids.length === 1
        ? `Fixing ${businessById[ids[0]] ?? "email"}: verifying address & scheduling…`
        : `Fixing 1 of ${ids.length}: finding valid email & scheduling…`,
    );
    try {
      const outcome = await runFixAndRerunFailed({
        messageIds: ids,
        businessById,
        stopRef: fixStopRef,
        onProgress: (msg) => setFixProgress(msg),
        onLiveState: (state) => setFixLiveState(state),
      });
      await reload();
      if (outcome.sentNowIds.length > 0 || outcome.scheduledIds.length > 0) {
        toast.success("Fix and resend finished", outcome.summary);
      } else {
        toast.info("Fix and resend checked", outcome.summary);
      }
      if (open && ids.includes(open.id)) setOpen(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setFixProgress(null);
      setBusy(null);
    }
  };

  const deleteUnfixableFailed = async (
    ids: string[],
    options?: { isBatchUnfixable?: boolean; deleteUncontactableLead?: boolean; skipConfirm?: boolean },
  ) => {
    if (ids.length === 0) return;
    if (!options?.skipConfirm) {
      const leadNote = options?.deleteUncontactableLead
        ? " The prospect record will also be deleted if it cannot be contacted."
        : "";
      const ok = await confirmDialog({
        title:
          ids.length === 1
            ? "Delete this failed email?"
            : `Delete ${ids.length} failed emails${options?.isBatchUnfixable ? " that can't be fixed" : ""}?`,
        message: `${ids.length === 1 ? "It" : "They"} will be removed permanently and will not reappear.${leadNote}`,
        confirmLabel: "Delete",
        tone: "bad",
      });
      if (!ok) return;
    }
    setBusy(ids.length === 1 ? `delete:${ids[0]}` : "delete_unfixable");
    setError(null);
    try {
      const removed = await deleteMessages(user.uid, ids, {
        deleteUncontactableLead: Boolean(options?.deleteUncontactableLead),
      });
      await reload();
      if (open && ids.includes(open.id)) setOpen(null);
      toast.success(removed === 1 ? "Failed email deleted" : `${removed} failed emails deleted`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const filtered = useMemo(
    () =>
      rows.filter((r) =>
        tab === "failed" ? r.status === "failed" || r.status === "bounced" : r.status === tab,
      ),
    [rows, tab],
  );
  const maxPage = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, maxPage);
  // safePage clamps rendering and the pager when the list shrinks.
  const paged = useMemo(
    () => filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filtered, safePage],
  );
  const openDiag =
    open && (open.status === "failed" || open.status === "bounced")
      ? readFailureDiagnosisFromMessage(open, open.lead_email)
      : null;
  const openUnfixable = Boolean(
    open && openDiag && (openDiag.cantBeFixed || isFailureUnfixable(open, open.lead_email)),
  );

  return (
    <main className="page">
      <WorkspaceHeader
        eyebrow="Outreach"
        title="Sent emails"
        summary="Emails Gmail confirmed as sent, plus any that failed or were cancelled."
        more={loading || opens.length === 0 ? [] : [
          {
            label: `Clear open history (${opens.length})`,
            onSelect: () => void clearOpens(),
            disabled: busy !== null || opens.length === 0,
            tone: "danger" as const,
            section: "Danger zone",
          },
        ]}
      />

      <div className="stack">
        {error && <ErrorBanner onRetry={() => void reload()}>{error}</ErrorBanner>}
        <UnderlineTabs
          ariaLabel="Sent email filters"
          value={tab}
          onChange={(next) => {
            setTab(next);
            setPage(1);
          }}
          options={[
            { value: "sent", label: "Sent", count: loading ? null : counts.sent ?? 0 },
            { value: "failed", label: "Failed", count: loading ? null : counts.failed ?? 0 },
            { value: "cancelled", label: "Cancelled", count: loading ? null : counts.cancelled ?? 0 },
            { value: "sending", label: "Sending", count: loading ? null : counts.sending ?? 0 },
          ] as { value: typeof tab; label: string; count?: number }[]}
        />

        <p className="ledger-note">
          Opens are recorded when the tracking image loads, so an open is a signal, not proof the email was read.
        </p>

        <Card tight>
          {tab === "cancelled" && cancelledIds.length > 0 && (
            <div
              className="row"
              style={{
                justifyContent: "space-between",
                alignItems: "center",
                gap: 10,
                flexWrap: "wrap",
                padding: "12px 16px",
                borderBottom: "1px solid var(--line)",
                background: "var(--surface-2)",
              }}
            >
              <div className="stack" style={{ gap: 2 }}>
                <span className="strong" style={{ fontSize: 13 }}>
                  {cancelledIds.length} cancelled email{cancelledIds.length === 1 ? "" : "s"}
                </span>
                <span className="tiny muted">
                  Move them back to Approved to send now or schedule again.
                </span>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={busy !== null}
                onClick={() => void moveCancelledToApproved(cancelledIds)}
              >
                {busy === "recover_all_cancelled"
                  ? "Moving…"
                  : `Move all to Approved (${cancelledIds.length})`}
              </button>
            </div>
          )}
          {tab === "failed" && (failedIds.length > 0 || fixProgress || fixLiveState) && (
            <div style={{ padding: "12px 16px", borderBottom: "1px solid var(--line)", background: "var(--surface-2)" }}>
              <div
                className="row"
                style={{
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 10,
                  flexWrap: "wrap",
                  marginBottom: fixLiveState ? 10 : 0,
                }}
              >
                <div className="stack" style={{ gap: 2 }}>
                  <span className="strong" style={{ fontSize: 13 }}>
                    {fixProgress ??
                      (fixableFailedIds.length > 0
                        ? `${fixableFailedIds.length} failed email${fixableFailedIds.length === 1 ? "" : "s"} can be fixed${
                            unfixableIds.length > 0 ? ` · ${unfixableIds.length} can't be fixed` : ""
                          }`
                        : `${unfixableIds.length} failed email${unfixableIds.length === 1 ? "" : "s"} can't be fixed`)}
                  </span>
                  <span className="tiny muted">
                    Fixing repairs the wording, subject and address, then resends. Emails that can&apos;t be fixed can be deleted.
                  </span>
                </div>
                <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                  {unfixableIds.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={busy !== null}
                      onClick={() =>
                        void deleteUnfixableFailed(unfixableIds, {
                          isBatchUnfixable: true,
                          deleteUncontactableLead: true,
                        })
                      }
                    >
                      <Trash2 size={12} aria-hidden="true" />
                      {busy === "delete_unfixable"
                        ? "Deleting…"
                        : `Delete (${unfixableIds.length})`}
                    </button>
                  )}
                  {fixableFailedIds.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={busy !== null}
                      onClick={() => void fixAndRerun(fixableFailedIds)}
                    >
                      {busy === "fix_all_failed" ? (
                        <>
                          <Loader2 size={12} className="spin" aria-hidden="true" />
                          Fixing…
                        </>
                      ) : (
                        `Fix and resend (${fixableFailedIds.length})`
                      )}
                    </button>
                  )}
                </div>
              </div>
              <FixAndRerunReport
                state={fixLiveState}
                busy={busy !== null}
                onStop={() => {
                  fixStopRef.current = true;
                }}
                onDismiss={() => setFixLiveState(null)}
                onDeleteMessage={(id) =>
                  void deleteUnfixableFailed([id], {
                    deleteUncontactableLead: true,
                  })
                }
              />
            </div>
          )}
          {loading && messages.length === 0 ? (
            <LoadingState label="Loading sent email…" lines={3} />
          ) : paged.length === 0 ? (
            <EmptyState
              title={
                tab === "failed"
                  ? "No failed emails"
                  : tab === "cancelled"
                    ? "No cancelled emails"
                    : tab === "sending"
                      ? "Nothing is sending right now"
                      : "Nothing sent yet"
              }
              actions={
                tab === "sent" ? (
                  <Link className="btn btn-sm btn-primary" href="/review">
                    Open Email Review
                  </Link>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      setTab("sent");
                      setPage(1);
                    }}
                  >
                    Show sent emails
                  </button>
                )
              }
            >
              {tab === "failed"
                ? "If Gmail refuses an email, it will appear here with the reason."
                : tab === "cancelled"
                  ? "Emails you cancel before they go out appear here, ready to move back to Approved."
                  : tab === "sending"
                    ? "Approved emails appear here while Gmail is sending them, then move to Sent."
                    : "Only emails Gmail confirms appear here. Approved emails still need to be scheduled or sent."}
            </EmptyState>
          ) : (
            <>
            <div className="m-feed mobile-only">
              {paged.map((message) => {
                const isFailed = message.status === "failed" || message.status === "bounced";
                const diag = isFailed ? readFailureDiagnosisFromMessage(message, message.lead_email) : null;
                const isUnfixable = Boolean(
                  diag && (diag.cantBeFixed || isFailureUnfixable(message, message.lead_email)),
                );
                return (
                  <div key={message.id} className="stack" style={{ gap: 6 }}>
                    <MobileFeedRow
                      title={message.business ?? "Unknown prospect"}
                      subtitle={diag ? diag.cantBeFixedReason || diag.failureReason : message.subject ?? "No subject"}
                      meta={diag ? diag.recommendedAction : fmtDate(message.sent_at)}
                      status={
                        openStats.get(message.id)
                          ? `Opened ${openStats.get(message.id)!.count}×`
                          : isUnfixable
                            ? "Can't be fixed"
                            : label(message.status)
                      }
                      statusTone={openStats.get(message.id) ? "ok" : isFailed ? "bad" : "info"}
                      onClick={() => setOpen(message)}
                    />
                    {openStats.get(message.id) && (
                      <div className="mobile-row-actions">
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          title={OPEN_TIP}
                          disabled={busy !== null}
                          onClick={() => void resetMessageOpen(message)}
                        >
                          {busy === `reset-open:${message.id}` ? "Resetting…" : "Reset open"}
                        </button>
                      </div>
                    )}
                    {message.status === "cancelled" && (
                      <div className="mobile-row-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy !== null}
                          onClick={() => void moveCancelledToApproved([message.id])}
                        >
                          {busy === `recover:${message.id}` ? "Moving…" : "Move to approved"}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy !== null || !message.lead_email}
                          onClick={() => void sendCancelledNow(message.id)}
                        >
                          Send now
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy !== null || !message.lead_email}
                          onClick={() => void rescheduleCancelled(message.id)}
                        >
                          Reschedule
                        </button>
                      </div>
                    )}
                    {diag && (
                      <div className="mobile-row-actions">
                        {isUnfixable ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={busy !== null}
                              onClick={() =>
                                void deleteUnfixableFailed([message.id], {
                                  deleteUncontactableLead: true,
                                })
                              }
                            >
                              <Trash2 size={12} aria-hidden="true" />
                              Delete
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost btn-icon"
                              title="Try fixing again"
                              aria-label={`Retry fix for ${message.business ?? "prospect"}`}
                              disabled={busy !== null}
                              onClick={() => void fixAndRerun([message.id])}
                            >
                              <RotateCcw size={12} aria-hidden="true" />
                            </button>
                          </>
                        ) : diag.failureCategory === "gmail_auth" ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={busy !== null}
                              onClick={() => void reconnectGoogle()}
                            >
                              {busy === "reconnect" ? "Opening Google…" : "Reconnect Google"}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger btn-icon"
                              title="Delete this failed email"
                              aria-label="Delete this failed email"
                              disabled={busy !== null}
                              onClick={() => void deleteUnfixableFailed([message.id], {})}
                            >
                              <Trash2 size={12} aria-hidden="true" />
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={busy !== null}
                              onClick={() => void fixAndRerun([message.id])}
                            >
                              {busy === `fix:${message.id}` ? "Fixing…" : "Fix and resend"}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger btn-icon"
                              title="Delete this failed email"
                              aria-label="Delete this failed email"
                              disabled={busy !== null}
                              onClick={() => void deleteUnfixableFailed([message.id], {})}
                            >
                              <Trash2 size={12} aria-hidden="true" />
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="table-wrap desktop-only">
              <table className="table">
                <thead>
                  <tr>
                    <th>Prospect</th>
                    <th>Subject</th>
                    <th>Type</th>
                    <th>Status</th>
                    <th title={OPEN_TIP}>
                      Opened
                    </th>
                    <th>Sent</th>
                  </tr>
                </thead>
                <tbody>
                  {paged.map((message) => {
                    const isFailed = message.status === "failed" || message.status === "bounced";
                    const diag = isFailed ? readFailureDiagnosisFromMessage(message, message.lead_email) : null;
                    const rowUnfixable = Boolean(
                      diag && (diag.cantBeFixed || isFailureUnfixable(message, message.lead_email)),
                    );
                    return (
                    <tr key={message.id} className="clickable" onClick={() => setOpen(message)}>
                      <td>
                        <div className="strong">{message.business ?? "—"}</div>
                        <div className="tiny sent-email" title={message.lead_email ?? undefined}>{message.lead_email ?? ""}</div>
                      </td>
                      <td style={{ maxWidth: 340 }}><div className="truncate" title={message.subject ?? undefined}>{message.subject ?? "—"}</div></td>
                      <td className="tiny">
                        {message.kind === "followup"
                          ? "Follow-up"
                          : message.kind === "reply"
                            ? "Your reply"
                            : "Initial"}
                      </td>
                      <td onClick={(e) => (isFailed || message.status === "cancelled") && e.stopPropagation()}>
                        <div className="row" style={{ gap: 4, flexWrap: "wrap" }}>
                          {rowUnfixable ? (
                            <Badge tone="bad">Can&apos;t be fixed</Badge>
                          ) : (
                            <Badge tone={statusTone(message.status)}>{label(message.status)}</Badge>
                          )}
                        </div>
                        {message.status === "cancelled" && (
                          <div className="row-actions-start" style={{ marginTop: 8 }}>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={busy !== null}
                              onClick={() => void moveCancelledToApproved([message.id])}
                            >
                              {busy === `recover:${message.id}` ? "Moving…" : "Move to approved"}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              title="Send now"
                              disabled={busy !== null || !message.lead_email}
                              onClick={() => void sendCancelledNow(message.id)}
                            >
                              <Send size={12} aria-hidden="true" />
                              Send now
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              title="Reschedule"
                              disabled={busy !== null || !message.lead_email}
                              onClick={() => void rescheduleCancelled(message.id)}
                            >
                              <CalendarClock size={12} aria-hidden="true" />
                              Reschedule
                            </button>
                          </div>
                        )}
                        {diag ? (
                          <div className="stack" style={{ gap: 4, marginTop: 4 }}>
                            <div className="tiny" style={{ color: "var(--bad)", fontWeight: 600 }}>
                              {diag.cantBeFixedReason || diag.failureReason}
                            </div>
                            <div className="tiny muted">{diag.recommendedAction}</div>
                            <div className="row-actions-start">
                              {rowUnfixable ? (
                                <>
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-danger"
                                    disabled={busy !== null}
                                    onClick={() =>
                                      void deleteUnfixableFailed([message.id], {
                                        deleteUncontactableLead: true,
                                      })
                                    }
                                  >
                                    <Trash2 size={12} aria-hidden="true" />
                                    {busy === `delete:${message.id}` ? "Deleting…" : "Delete"}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-ghost btn-icon"
                                    title="Try fixing again"
                                    aria-label={`Retry fix for ${message.business ?? "prospect"}`}
                                    disabled={busy !== null}
                                    onClick={() => void fixAndRerun([message.id])}
                                  >
                                    <RotateCcw size={12} aria-hidden="true" />
                                  </button>
                                </>
                              ) : diag.failureCategory === "gmail_auth" ? (
                                <>
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-primary"
                                    disabled={busy !== null}
                                    onClick={() => void reconnectGoogle()}
                                  >
                                    Reconnect Google
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-danger btn-icon"
                                    title="Delete this failed email"
                                    aria-label="Delete this failed email"
                                    disabled={busy !== null}
                                    onClick={() => void deleteUnfixableFailed([message.id], {})}
                                  >
                                    <Trash2 size={12} aria-hidden="true" />
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-primary"
                                    disabled={busy !== null}
                                    onClick={() => void fixAndRerun([message.id])}
                                  >
                                    {busy === `fix:${message.id}` ? "Fixing…" : "Fix and resend"}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-danger btn-icon"
                                    title="Delete this failed email"
                                    aria-label="Delete this failed email"
                                    disabled={busy !== null}
                                    onClick={() => void deleteUnfixableFailed([message.id], {})}
                                  >
                                    <Trash2 size={12} aria-hidden="true" />
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        ) : (
                          message.error && <div className="tiny">{message.error.slice(0, 90)}</div>
                        )}
                      </td>
                      <td>
                        {openStats.get(message.id) ? (
                          <div className="row-actions-start">
                            <span title={OPEN_TIP}>
                              <Badge tone="ok">

                                {new Date(openStats.get(message.id)!.last).toLocaleTimeString([], {
                                  hour: "numeric",
                                  minute: "2-digit",
                                })}
                              </Badge>
                            </span>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              title={OPEN_TIP}
                              disabled={busy !== null}
                              onClick={(e) => {
                                e.stopPropagation();
                                void resetMessageOpen(message);
                              }}
                            >
                              {busy === `reset-open:${message.id}` ? "…" : "Reset open"}
                            </button>
                          </div>
                        ) : message.status === "sent" ? (
                          <span className="tiny">Not opened</span>
                        ) : (
                          <span className="tiny">—</span>
                        )}
                      </td>
                      <td className="tiny nowrap">{fmtDate(message.sent_at)}</td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            </>
          )}
          <div style={{ padding: "0 16px 14px" }}>
            <Pager page={safePage} pageSize={PAGE_SIZE} total={filtered.length} onPage={setPage} />
          </div>
        </Card>
      </div>

      <Modal open={Boolean(open)} onClose={() => setOpen(null)} title={open?.subject ?? "Email"} large>
        {open && (
          <>
            <div className="row" style={{ marginBottom: 12 }}>
              <Badge tone={statusTone(open.status)}>{label(open.status)}</Badge>
              <span className="tiny">
                To {open.lead_email ?? "—"} · {fmtDate(open.sent_at)}
              </span>
            </div>
            <div
              style={{
                padding: "14px 16px",
                border: "1px solid var(--line)",
                borderRadius: 10,
                background: "var(--surface)",
                fontSize: 15,
                lineHeight: 1.65,
              }}
              // The renderer escapes the body first; only p/br/strong/em/ul/li/a are emitted.
              dangerouslySetInnerHTML={{ __html: formatEmailHtml(open.body ?? "") }}
            />
            {(open.status === "failed" || open.status === "bounced") && (() => {
              const diag = readFailureDiagnosisFromMessage(open, open.lead_email);
              return (
                <div
                  className="stack tiny"
                  style={{
                    gap: 6,
                    padding: 10,
                    marginTop: 12,
                    borderRadius: 8,
                    border: "1px solid color-mix(in srgb, var(--bad) 28%, var(--line))",
                    background: "var(--bad-soft)",
                  }}
                >
                  <span className="strong" style={{ color: "var(--bad)" }}>
                    {diag.failureReason}
                  </span>
                  <span className="muted">{diag.recommendedAction}</span>
                </div>
              );
            })()}
            {(open.status === "sent" || open.status === "failed" || open.status === "bounced" || open.status === "cancelled") && (
              <div className="row" style={{ marginTop: 12, gap: 8, flexWrap: "wrap" }}>
                {open.status === "cancelled" && (
                  <>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={busy !== null}
                      onClick={() => void moveCancelledToApproved([open.id])}
                    >
                      {busy === `recover:${open.id}` ? "Moving…" : "Move to approved"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy !== null || !open.lead_email}
                      onClick={() => void sendCancelledNow(open.id)}
                    >
                      <Send size={12} aria-hidden="true" />
                      Send now
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy !== null || !open.lead_email}
                      onClick={() => void rescheduleCancelled(open.id)}
                    >
                      <CalendarClock size={12} aria-hidden="true" />
                      Reschedule
                    </button>
                  </>
                )}
                {openDiag ? (
                  openUnfixable ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        disabled={busy !== null}
                        onClick={() =>
                          void deleteUnfixableFailed([open.id], {
                            deleteUncontactableLead: true,
                          })
                        }
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        Delete
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        disabled={busy !== null}
                        onClick={() => void fixAndRerun([open.id])}
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        Try fixing again
                      </button>
                    </>
                  ) : openDiag.failureCategory === "gmail_auth" ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={busy !== null}
                        onClick={() => void reconnectGoogle()}
                      >
                        {busy === "reconnect" ? "Opening Google…" : "Reconnect Google"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        disabled={busy !== null}
                        onClick={() => void deleteUnfixableFailed([open.id], {})}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        Delete
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={busy !== null}
                        onClick={() => void fixAndRerun([open.id])}
                      >
                        {busy === `fix:${open.id}` ? "Fixing…" : "Fix and resend"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        disabled={busy !== null}
                        onClick={() => void deleteUnfixableFailed([open.id], {})}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        Delete
                      </button>
                    </>
                  )
                ) : null}
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void revertToReview(open)}
                  disabled={busy === open.id}
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  {busy === open.id ? "Moving…" : "Send back to review"}
                </button>
              </div>
            )}
            <div className="divider" />
            <div className="open-summary" data-open={openStats.get(open.id) ? "true" : "false"}>
              <span className="open-summary-dot" />
              {openStats.get(open.id) ? (
                <div className="row" style={{ flex: 1, justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                  <span>
                    <strong>
                      Opened {openStats.get(open.id)!.count} time
                      {openStats.get(open.id)!.count === 1 ? "" : "s"}
                    </strong>{" "}
                    · last {fmtDate(openStats.get(open.id)!.last)}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    title={OPEN_TIP}
                    disabled={busy !== null}
                    onClick={() => void resetMessageOpen(open)}
                  >
                    {busy === `reset-open:${open.id}` ? "Resetting…" : "Reset open"}
                  </button>
                </div>
              ) : (
                <span>
                  <strong>No open recorded</strong> — it may not have been read yet, or the recipient&apos;s mail
                  app blocks images.
                </span>
              )}
            </div>
            <div className="divider" />
            <dl className="kv">
              <dt>Message ID</dt>
              <dd className="mono">{open.gmail_id ?? "—"}</dd>
              <dt>Thread ID</dt>
              <dd className="mono">{open.thread_id ?? "—"}</dd>
              {open.error && (
                <>
                  <dt>Error</dt>
                  <dd>{open.error}</dd>
                </>
              )}
            </dl>
          </>
        )}
      </Modal>
    </main>
  );
}
