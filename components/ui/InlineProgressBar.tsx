"use client";

import type { ReactNode } from "react";

export interface ProgressCount {
  label: string;
  value: number;
  tone?: "ok" | "warn" | "bad" | "muted";
}

/**
 * One live batch report for every long job: scheduling, fix & re-run, batch
 * research and rewrite. Dismissible, pausable and stoppable, and never left
 * behind on unrelated screens.
 */
export function InlineProgressBar({
  title,
  detail,
  done,
  total,
  counts,
  paused,
  busy,
  onPause,
  onStop,
  onDismiss,
  children,
}: {
  title: ReactNode;
  detail?: ReactNode;
  done: number;
  total: number;
  counts?: ProgressCount[];
  paused?: boolean;
  busy?: boolean;
  onPause?: () => void;
  onStop?: () => void;
  onDismiss?: () => void;
  /** Collapsible per-item receipt. */
  children?: ReactNode;
}) {
  const safeTotal = Math.max(total, 0);
  const safeDone = Math.max(0, Math.min(done, safeTotal || done));
  const percent = safeTotal > 0 ? Math.round((safeDone / safeTotal) * 100) : 0;

  return (
    <div className="inline-progress" role="status" aria-live="polite">
      <div className="inline-progress-head">
        <div style={{ minWidth: 0 }}>
          <div className="inline-progress-title">{title}</div>
          {detail ? <div className="tiny" style={{ marginTop: 2 }}>{detail}</div> : null}
        </div>
        <div className="inline-progress-controls">
          {onPause ? (
            <button type="button" className="btn btn-sm" onClick={onPause} disabled={busy}>
              {paused ? "Resume" : "Pause"}
            </button>
          ) : null}
          {onStop ? (
            <button type="button" className="btn btn-sm btn-ghost" onClick={onStop} disabled={busy && !paused}>
              Stop
            </button>
          ) : null}
          {onDismiss ? (
            <button type="button" className="btn btn-sm btn-ghost btn-icon" onClick={onDismiss} aria-label="Dismiss progress">
              Dismiss
            </button>
          ) : null}
        </div>
      </div>

      <div
        className="progress-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={safeTotal || undefined}
        aria-valuenow={safeTotal ? safeDone : undefined}
        data-determinate={safeTotal > 0 ? "true" : "false"}
      >
        <span
          style={
            safeTotal > 0
              ? { width: `${percent}%`, animation: "none", transform: "none" }
              : undefined
          }
        />
      </div>

      <div className="inline-progress-foot">
        <span className="tiny num">
          {safeTotal > 0 ? `${safeDone} of ${safeTotal}` : `${safeDone} done`}
          {paused ? " · paused" : ""}
        </span>
        {counts && counts.length > 0 ? (
          <span className="inline-progress-counts">
            {counts.map((count) => (
              <span key={count.label} className="inline-progress-count" data-tone={count.tone}>
                <span className="dot" aria-hidden="true" />
                {count.label} <strong className="num">{count.value}</strong>
              </span>
            ))}
          </span>
        ) : null}
      </div>

      {children}
    </div>
  );
}
