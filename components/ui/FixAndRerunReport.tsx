"use client";

import { useState } from "react";
import { CheckCircle2, ChevronDown, ChevronUp, Loader2, Square, Trash2, X } from "lucide-react";
import { Badge } from "@/components/ui";
import type { FixAndRerunLiveState } from "@/lib/fix-and-rerun-client";
import type { FixAndRerunItemReceipt } from "@/lib/fix-and-rerun-server";
import type { ScheduleApprovedLiveState } from "@/lib/schedule-approved-client";
import { formatInTimeZone } from "@/lib/send-timing";

function outcomeBadge(receipt: FixAndRerunItemReceipt): {
  label: string;
  tone: "ok" | "info" | "warn" | "bad";
} {
  if (receipt.outcome === "sent_now") {
    return { label: "Sent Now", tone: "ok" };
  }
  if (receipt.outcome === "scheduled") {
    const slot =
      receipt.scheduledFor && receipt.timeZone
        ? formatInTimeZone(new Date(receipt.scheduledFor), receipt.timeZone)
        : receipt.scheduledFor
          ? formatInTimeZone(new Date(receipt.scheduledFor), "UTC")
          : "Next prime window";
    return { label: `Scheduled · ${slot}`, tone: "info" };
  }
  if (receipt.outcome === "approved") {
    return { label: "Fixed & Approved", tone: "ok" };
  }
  if (receipt.outcome === "cant_be_fixed" || receipt.cantBeFixed) {
    return { label: "Can't Be Fixed", tone: "bad" };
  }
  return { label: "Needs Attention", tone: "warn" };
}

function isScheduleState(
  state: FixAndRerunLiveState | ScheduleApprovedLiveState,
): state is ScheduleApprovedLiveState {
  return "heldCount" in state;
}

export function FixAndRerunReport({
  state,
  variant = "fix",
  onStop,
  onDismiss,
  onDeleteMessage,
  busy = false,
}: {
  state: FixAndRerunLiveState | ScheduleApprovedLiveState | null;
  variant?: "fix" | "schedule";
  onStop?: () => void;
  onDismiss?: () => void;
  onDeleteMessage?: (id: string) => void;
  busy?: boolean;
}) {
  const [expanded, setExpanded] = useState(true);

  if (!state) return null;

  const pct =
    state.total > 0 ? Math.min(100, Math.round((state.settled / state.total) * 100)) : 0;
  const activeStep = Math.min(state.total, state.settled + 1);
  const running = !state.done;
  const scheduleMode = variant === "schedule" || isScheduleState(state);

  const headerText = running
    ? `${scheduleMode ? "Fixing & scheduling" : "Fixing"} ${activeStep} of ${state.total}${
        state.currentBusiness ? ` · ${state.currentBusiness}` : ""
      }…`
    : state.stopped
      ? `Stopped after ${state.settled} of ${state.total} email${state.total === 1 ? "" : "s"}`
      : scheduleMode
        ? `Scheduled ${state.scheduledCount} of ${state.total} email${state.total === 1 ? "" : "s"}`
        : `Finished fixing ${state.settled} of ${state.total} failed email${
            state.total === 1 ? "" : "s"
          }`;

  return (
    <div
      className="stack"
      style={{
        gap: 10,
        padding: "12px 14px",
        marginBottom: 12,
        borderRadius: 10,
        border: "1px solid var(--line)",
        background: "var(--surface-2)",
      }}
      role="region"
      aria-label={scheduleMode ? "Auto-fix & schedule progress" : "Fix & Re-run live progress and repair report"}
    >
      <div
        className="row"
        style={{ justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}
      >
        <div className="row" style={{ gap: 8, alignItems: "center", minWidth: 0, flex: 1 }}>
          {running ? (
            <Loader2 size={14} className="spin" aria-hidden="true" />
          ) : (
            <CheckCircle2 size={14} style={{ color: "var(--ok, #0e7c6b)" }} aria-hidden="true" />
          )}
          <span className="strong" style={{ fontSize: 13 }}>
            {headerText}
          </span>
        </div>

        <div className="row" style={{ gap: 6, flexShrink: 0 }}>
          {state.receipts.length > 0 && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? (
                <>
                  <ChevronUp size={12} aria-hidden="true" />
                  Hide receipt ({state.receipts.length})
                </>
              ) : (
                <>
                  <ChevronDown size={12} aria-hidden="true" />
                  Show receipt ({state.receipts.length})
                </>
              )}
            </button>
          )}
          {running && onStop && (
            <button type="button" className="btn btn-sm btn-danger" onClick={onStop}>
              <Square size={11} aria-hidden="true" />
              Stop
            </button>
          )}
          {state.done && onDismiss && (
            <button
              type="button"
              className="btn btn-sm btn-ghost btn-icon"
              aria-label="Dismiss progress summary"
              onClick={onDismiss}
            >
              <X size={13} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <div
        className="progress-track"
        role="progressbar"
        aria-label="Batch progress"
        aria-valuemin={0}
        aria-valuemax={state.total}
        aria-valuenow={state.settled}
        data-determinate="true"
      >
        <span style={{ width: `${pct}%`, animation: "none", transform: "none" }} />
      </div>

      <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
        {!scheduleMode && !isScheduleState(state) && (
          <Badge tone="ok">Fixed &amp; Sent ({state.sentNowCount})</Badge>
        )}
        <Badge tone="info">
          {scheduleMode ? `Scheduled (${state.scheduledCount})` : `Fixed & Scheduled (${state.scheduledCount})`}
        </Badge>
        {!isScheduleState(state) && state.approvedCount > 0 && (
          <Badge tone="ok">Fixed &amp; Approved ({state.approvedCount})</Badge>
        )}
        <Badge tone="warn">
          Retrying ({state.retryingCount})
          {state.retryingCount > 0 && state.retryAttempt
            ? ` · Attempt ${state.retryAttempt}/8`
            : ""}
        </Badge>
        {isScheduleState(state) && state.heldCount > state.cantBeFixedCount && (
          <Badge tone="warn">Held ({state.heldCount - state.cantBeFixedCount})</Badge>
        )}
        <Badge tone="bad">Can&apos;t Be Fixed ({state.cantBeFixedCount})</Badge>
      </div>

      {expanded && state.receipts.length > 0 && (
        <div
          className="stack"
          style={{
            gap: 8,
            maxHeight: 280,
            overflowY: "auto",
            paddingRight: 2,
            marginTop: 2,
          }}
        >
          {state.receipts.map((receipt) => {
            const badge = outcomeBadge(receipt);
            return (
              <div
                key={receipt.id}
                className="stack"
                style={{
                  gap: 6,
                  padding: "10px 12px",
                  borderRadius: 8,
                  border: "1px solid var(--line)",
                  background: "var(--surface)",
                }}
              >
                <div
                  className="row"
                  style={{
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                    flexWrap: "wrap",
                  }}
                >
                  <div className="row" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <span className="strong" style={{ fontSize: 12.5 }}>
                      {receipt.business}
                    </span>
                    {receipt.recipientEmail && (
                      <span className="tiny muted">{receipt.recipientEmail}</span>
                    )}
                  </div>
                  <div className="row" style={{ gap: 6, alignItems: "center" }}>
                    <Badge tone={badge.tone}>{badge.label}</Badge>
                    {(receipt.cantBeFixed ||
                      receipt.outcome === "cant_be_fixed" ||
                      receipt.outcome === "still_failed") &&
                      onDeleteMessage && (
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          disabled={busy}
                          onClick={() => onDeleteMessage(receipt.id)}
                          title="Permanently delete this email"
                        >
                          <Trash2 size={11} aria-hidden="true" />
                          Delete
                        </button>
                      )}
                  </div>
                </div>

                {receipt.fixesApplied.length > 0 && (
                  <ul
                    className="tiny"
                    style={{
                      margin: 0,
                      paddingLeft: 18,
                      color: "var(--ink-2)",
                      display: "grid",
                      gap: 2,
                    }}
                  >
                    {receipt.fixesApplied.map((step, i) => (
                      <li key={i}>{step}</li>
                    ))}
                  </ul>
                )}

                {receipt.reason && (
                  <div className="tiny" style={{ color: "var(--bad, #b91c1c)", fontWeight: 500 }}>
                    {receipt.reason}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
