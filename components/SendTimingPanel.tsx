"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useDialogFocus } from "./ui/useDialogFocus";
import { CalendarClock, Clock, Loader2 } from "lucide-react";
import {
  evaluateSendTiming,
  formatInTimeZone,
  isValidTimeZone,
  type TimingEvaluation,
} from "@/lib/send-timing";
import { decideSendCta, describeBatchSplit, splitMessagesByTiming } from "@/lib/scheduler-plan";
import type { Campaign, Lead, Message } from "@/lib/types";

const DEFAULT_STATUSES: Message["status"][] = ["approved", "scheduled"];

/** The browser's own timezone, read once on the client and stable across renders. */
const subscribeNoop = () => () => {};

export function useUserTimeZone(): string {
  const zone = useSyncExternalStore(
    subscribeNoop,
    () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    () => "UTC",
  );
  return isValidTimeZone(zone) ? zone : "UTC";
}

/** Re-renders the clock once a minute so the window note stays truthful. */
function useNow(intervalMs = 60_000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export interface TimingInput {
  messages: Message[];
  leads: Lead[];
  campaigns: Campaign[];
  campaignId?: string;
  /** Count a message as in-window: approved and scheduled both count. */
  statuses?: Message["status"][];
}

/** Evaluate the send window for the emails currently in view. */
export function useSendTiming({
  messages,
  leads,
  campaigns,
  campaignId,
  statuses = DEFAULT_STATUSES,
}: TimingInput): TimingEvaluation {
  const userZone = useUserTimeZone();
  const now = useNow();

  return useMemo(() => {
    const leadMap = new Map(leads.map((lead) => [lead.id, lead]));
    const campaignMap = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
    const allowed = new Set<Message["status"]>(statuses);
    const targetLeadIds = new Set(
      messages
        .filter((message) => allowed.has(message.status))
        .filter((message) => !campaignId || message.campaign_id === campaignId)
        .map((message) => message.lead_id),
    );
    const batch = Array.from(targetLeadIds)
      .map((leadId) => leadMap.get(leadId))
      .filter((lead): lead is Lead => Boolean(lead))
      .map((lead) => ({
        ...lead,
        campaign: lead.campaign_id ? campaignMap.get(lead.campaign_id) ?? null : null,
      }));
    return evaluateSendTiming(batch, userZone, now);
  }, [messages, leads, campaigns, campaignId, statuses, userZone, now]);
}

/** Timing for a set of prospects (used where no message batch exists yet). */
export function useLeadTiming(leads: Lead[], campaigns: Campaign[]): TimingEvaluation {
  const userZone = useUserTimeZone();
  const now = useNow();
  return useMemo(() => {
    const campaignMap = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
    const batch = leads.map((lead) => ({
      ...lead,
      campaign: lead.campaign_id ? campaignMap.get(lead.campaign_id) ?? null : null,
    }));
    return evaluateSendTiming(batch, userZone, now);
  }, [leads, campaigns, userZone, now]);
}

function toneFor(status: TimingEvaluation["status"]): { color: string; label: string } {
  if (status === "optimal") return { color: "var(--ok, #15803d)", label: "Great time" };
  if (status === "avoid") return { color: "var(--warn, #b45309)", label: "Not ideal" };
  return { color: "var(--ink-2)", label: "Okay window" };
}

/**
 * One calm line about the current send window. Never blocks the user: it only
 * explains what the clocks say.
 */
export function SendWindowStrip({
  messages,
  leads,
  campaigns,
  campaignId,
  compact = false,
  scheduled = [],
}: TimingInput & { compact?: boolean; scheduled?: Message[] }) {
  const timing = useSendTiming({ messages, leads, campaigns, campaignId });
  const userZone = useUserTimeZone();
  const now = useNow();

  const nextScheduled = useMemo(() => {
    const upcoming = scheduled
      .filter((message) => message.scheduled_for)
      .map((message) => message.scheduled_for as string)
      .filter((iso) => new Date(iso).getTime() > now.getTime())
      .sort();
    return upcoming[0] ?? null;
  }, [scheduled, now]);

  if (!timing.leadCount && !nextScheduled) return null;

  const tone = toneFor(timing.status);

  if (nextScheduled) {
    return (
      <div className="send-window-strip" role="note" style={{ padding: compact ? "0 0 10px" : "10px 0" }}>
        <div className="row" style={{ gap: 8, alignItems: "flex-start" }}>
          <CalendarClock size={14} aria-hidden="true" style={{ color: "var(--teal-deep)", flexShrink: 0, marginTop: 2 }} />
          <div style={{ minWidth: 0 }}>
            <div className="tiny strong">
              Next scheduled send: {formatInTimeZone(nextScheduled, userZone)} your time
            </div>
            <div className="tiny muted">
              {scheduled.length === 1 ? "1 email is" : `${scheduled.length} emails are`} queued for their local
              prime window. You can cancel any of them from the list.
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="send-window-strip" role="note" style={{ padding: compact ? "0 0 10px" : "10px 0" }}>
      <div className="row" style={{ gap: 8, alignItems: "flex-start" }}>
        <Clock size={14} aria-hidden="true" style={{ color: tone.color, flexShrink: 0, marginTop: 2 }} />
        <div style={{ minWidth: 0 }}>
          <div className="tiny strong">
            {timing.headline}
          </div>
          {timing.detail && !compact ? <div className="tiny muted">{timing.detail}</div> : null}
        </div>
      </div>
    </div>
  );
}

export interface SendSplit {
  /** Messages to send right now; null means the whole approved batch. */
  sendIds: string[] | null;
  /** Messages to queue for a better window instead. */
  scheduleIds: string[];
  /** True when the action is "schedule everything" (the off-window case). */
  scheduleAll: boolean;
}

/**
 * The send confirmation. The primary choice follows the clock and the batch:
 * send when the window is good, schedule when it is not, and split a mixed
 * batch instead of forcing a bad send on half the prospects.
 */
export function SendConfirmModal({
  open,
  count,
  timing,
  messages,
  busy,
  onPrimary,
  onForceSend,
  onClose,
}: {
  open: boolean;
  count: number;
  timing: TimingEvaluation;
  messages: Message[];
  busy: boolean;
  onPrimary: (split: SendSplit) => void;
  onForceSend: () => void;
  onClose: () => void;
}) {
  const split = useMemo(() => splitMessagesByTiming(messages, timing), [messages, timing]);
  const cta = useMemo(
    () =>
      decideSendCta({
        ready: split.readyIds.length,
        offWindow: split.offWindowIds.length,
        unknown: split.unknownIds.length,
      }),
    [split],
  );

  const panelRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus({ open, onClose, panelRef, closeDisabled: busy });

  if (!open) return null;

  const place =
    timing.perLead.find((item) => item.placeLabel && item.status === "avoid")?.placeLabel ?? null;
  const splitSentence = describeBatchSplit({
    ready: split.readyIds.length,
    offWindow: split.offWindowIds.length,
    unknown: split.unknownIds.length,
    place,
  });

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={() => {
        if (!busy) onClose();
      }}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(12, 20, 24, 0.42)",
        zIndex: 70,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label="Send these emails"
        onClick={(event) => event.stopPropagation()}
        style={{
          background: "var(--surface)",
          borderRadius: 14,
          border: "1px solid var(--line)",
          padding: "18px 20px",
          width: "min(520px, 100%)",
          boxShadow: "0 24px 60px rgba(0,0,0,0.18)",
        }}
      >
        <h2 style={{ margin: "0 0 4px", fontSize: 17 }}>
          {cta.mode === "avoid"
            ? "Heads up — this is outside their best hours"
            : cta.mode === "mixed"
              ? `Send ${cta.total} email${cta.total === 1 ? "" : "s"}?`
              : `Send ${count} email${count === 1 ? "" : "s"}?`}
        </h2>
        <p className="tiny muted" style={{ margin: "0 0 10px" }}>
          {cta.mode === "avoid"
            ? `Sending now lands outside their best hours${
                place ? ` (like a Sunday morning in ${place})` : " (like a Sunday morning)"
              }. Send anyway, or schedule it for their local morning.`
            : cta.mode === "mixed"
              ? `${splitSentence} Send the ones that are ready and queue the rest, or force the whole batch.`
              : "These go to real prospects from your connected Gmail account."}
        </p>

        <div
          style={{
            padding: "10px 12px",
            borderRadius: 10,
            background: "var(--surface-2, rgba(0,0,0,0.03))",
            border: "1px solid var(--line-soft, var(--line))",
            marginBottom: 14,
          }}
        >
          <div className="tiny strong" style={{ marginBottom: 2 }}>
            {timing.headline}
          </div>
          {timing.detail ? <div className="tiny muted">{timing.detail}</div> : null}
        </div>

        <div className="row" style={{ gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>

          {cta.mode === "mixed" ? (
            <>
              <button
                type="button"
                className="btn"
                style={{ borderColor: "var(--warn, #b45309)", color: "var(--warn, #b45309)" }}
                onClick={onForceSend}
                disabled={busy}
              >
                {busy ? <Loader2 size={13} className="spin" aria-hidden="true" /> : null}
                {cta.secondaryLabel}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || cta.total === 0}
                onClick={() =>
                  onPrimary({
                    sendIds: [...split.readyIds, ...split.unknownIds],
                    scheduleIds: split.offWindowIds,
                    scheduleAll: false,
                  })
                }
              >
                {busy ? <Loader2 size={13} className="spin" aria-hidden="true" /> : null}
                {cta.primaryLabel}
              </button>
            </>
          ) : cta.mode === "avoid" ? (
            <>
              <button
                type="button"
                className="btn"
                style={{ borderColor: "var(--warn, #b45309)", color: "var(--warn, #b45309)" }}
                onClick={onForceSend}
                disabled={busy}
              >
                {busy ? <Loader2 size={13} className="spin" aria-hidden="true" /> : null}
                {cta.secondaryLabel}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || count === 0}
                onClick={() => onPrimary({ sendIds: null, scheduleIds: [], scheduleAll: true })}
              >
                {busy ? <Loader2 size={13} className="spin" aria-hidden="true" /> : <CalendarClock size={13} aria-hidden="true" />}
                {cta.primaryLabel}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn"
                disabled={busy || count === 0}
                onClick={() => onPrimary({ sendIds: null, scheduleIds: [], scheduleAll: true })}
              >
                {busy ? <Loader2 size={13} className="spin" aria-hidden="true" /> : <CalendarClock size={13} aria-hidden="true" />}
                {cta.secondaryLabel}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || count === 0}
                onClick={() =>
                  onPrimary({ sendIds: null, scheduleIds: [], scheduleAll: false })
                }
              >
                {busy ? <Loader2 size={13} className="spin" aria-hidden="true" /> : null}
                {cta.primaryLabel}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
