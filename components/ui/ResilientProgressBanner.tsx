"use client";

import { Loader2, RotateCcw, Square } from "lucide-react";
import { MAX_PROCESS_ATTEMPTS } from "@/lib/resilience/policy";

/**
 * ONE calm inline progress strip for every long-running, non-sending workflow.
 *
 * Normal progress: `Working: 14 / 50 done` + a slim bar + Stop.
 * Auto-retrying:   `Retrying "Grace Fellowship" (Attempt 3 of 8) · Switching
 *                   provider in 5s…` + Stop.
 *
 * A manual Retry button appears only when the process genuinely exhausted all
 * eight automatic attempts — never after a single blip.
 */
export interface ResilientRetryState {
  /** What is being retried, e.g. a prospect name. */
  label?: string;
  attempt: number;
  maxAttempts?: number;
  delayMs?: number;
  reason?: string;
}

export interface ResilientProgressBannerProps {
  /** Short verb, e.g. "Working", "Researching", "Saving". */
  verb?: string;
  done?: number;
  total?: number;
  retrying?: ResilientRetryState | null;
  /** Only set once all 8 attempts are spent. */
  exhausted?: { reason: string } | null;
  onStop?: () => void;
  onRetry?: () => void;
  stopLabel?: string;
}

function stripQuotes(value: string): string {
  return value.replace(/^["“]|["”]$/g, "").trim();
}

export function ResilientProgressBanner({
  verb = "Working",
  done,
  total,
  retrying,
  exhausted,
  onStop,
  onRetry,
  stopLabel = "Stop",
}: ResilientProgressBannerProps) {
  const hasCounts = typeof done === "number" && typeof total === "number";
  const safeTotal = Math.max(0, total ?? 0);
  const safeDone = Math.min(Math.max(0, done ?? 0), safeTotal || Math.max(0, done ?? 0));
  const percent = safeTotal > 0 ? Math.round((safeDone / safeTotal) * 100) : 0;

  const maxAttempts = Math.max(1, retrying?.maxAttempts ?? MAX_PROCESS_ATTEMPTS);
  const seconds = Math.max(1, Math.round((retrying?.delayMs ?? 0) / 1_000));
  const target = retrying?.label ? ` "${stripQuotes(retrying.label)}"` : "";
  const retryLine = retrying
    ? `Retrying${target} (Attempt ${Math.max(1, retrying.attempt)} of ${maxAttempts}) · ${
        seconds > 0 ? `Switching provider in ${seconds}s…` : "Switching provider…"
      }`
    : "";

  const tone = exhausted ? "bad" : retrying ? "warn" : "info";
  const label = exhausted
    ? exhausted.reason
    : retrying
      ? retryLine
      : hasCounts
        ? `${verb}: ${safeDone} / ${safeTotal} done`
        : `${verb}…`;

  return (
    <div className="banner" data-tone={tone} role="status" aria-live="polite">
      <div className="row" style={{ gap: 10, justifyContent: "space-between", width: "100%" }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="row" style={{ gap: 8 }}>
            {exhausted ? (
              <RotateCcw size={14} />
            ) : (
              <Loader2 size={14} className="spin" aria-hidden="true" />
            )}
            <span>{label}</span>
          </div>
          {hasCounts && safeTotal > 0 && (
            <div
              aria-hidden="true"
              style={{
                marginTop: 6,
                height: 4,
                borderRadius: 999,
                background: "var(--line)",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  width: `${Math.min(100, Math.max(percent, 2))}%`,
                  height: "100%",
                  borderRadius: 999,
                  background: "var(--accent)",
                  transition: "width 240ms ease",
                }}
              />
            </div>
          )}
        </div>
        <div className="row" style={{ gap: 8 }}>
          {exhausted && onRetry && (
            <button type="button" className="btn btn-sm" onClick={onRetry}>
              <RotateCcw size={13} /> Retry
            </button>
          )}
          {!exhausted && onStop && (
            <button type="button" className="btn btn-sm" onClick={onStop}>
              <Square size={12} /> {stopLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
