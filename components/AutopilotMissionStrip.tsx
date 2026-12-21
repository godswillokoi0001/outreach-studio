"use client";

import { Activity, CheckCircle2, Pause, Play, ShieldAlert, Square, X } from "lucide-react";
import type { AutopilotMission } from "@/lib/autopilot/types";
import {
  autopilotGoalLabel,
  autopilotPollingMode,
  describeMissionProgress,
  describeMissionStatus,
  describeMissionSupport,
  missionIsActive,
} from "@/lib/autopilot/plan";

/**
 * Repeated per-lead hiccup lines collapse into one honest summary line.
 * When the status line above already reports the hiccup, the feed drops its
 * hiccup bullets entirely — one line total, never banner + near-duplicate.
 */
function collapseFeed(
  feed: { text: string; tone?: "ok" | "warn" | "bad"; at: string }[],
  statusLine: string,
) {
  const unique = [...new Map(feed.map((e) => [e.text, e])).values()];
  if (/hiccup|hit a problem/i.test(statusLine)) {
    return unique.filter((e) => !/hiccup|hit a problem/i.test(e.text));
  }
  const hiccups = unique.filter((e) => /hiccup|hit a problem/i.test(e.text));
  if (hiccups.length < 2) return unique;
  const rest = unique.filter((e) => !/hiccup|hit a problem/i.test(e.text));
  return [
    { text: `${hiccups.length} prospects hit a hiccup — retrying automatically.`, tone: "warn" as const, at: hiccups[0].at },
    ...rest,
  ];
}

/**
 * Calm autopilot strip: one line of truth, progress, and a pause/stop control.
 * It never takes over the page — the emails stay the subject.
 *
 * A pause caused by a crash is explained once, right here, with Retry and Stop.
 * Nothing in this bar opens a toast or spins when the mission is not running.
 */
export function AutopilotMissionStrip({
  mission,
  busy,
  error,
  onControl,
  onDismiss,
}: {
  mission: AutopilotMission;
  busy: boolean;
  /** Runtime failure to explain inline (from the last tick). */
  error?: string | null;
  onControl: (action: "pause" | "resume" | "stop") => void;
  onDismiss?: () => void;
}) {
  const active = missionIsActive(mission.status);
  const mode = autopilotPollingMode(mission.status);
  const finished = mission.status === "stopped" || mission.status === "completed";
  const percent =
    mission.total_items > 0
      ? Math.min(100, Math.round(((mission.completed_items + mission.held_items + mission.failed_items) / mission.total_items) * 100))
      : 0;
  const tone = finished
    ? "muted"
    : mission.status === "paused"
      ? "muted"
      : mission.status === "completed"
        ? "ok"
        : mission.status === "cooling_down"
          ? "warn"
          : "run";
  const Icon =
    mission.status === "completed"
      ? CheckCircle2
      : mission.status === "cooling_down"
        ? ShieldAlert
        : mission.status === "paused" || mission.status === "stopped"
          ? Pause
          : Activity;
  const failure = (error || mission.last_error || "").trim();

  return (
    <section
      className={`autopilot-strip autopilot-strip-${tone}`}
      aria-live="polite"
      data-status={mission.status}
      data-polling={mode}
    >
      <div className="autopilot-strip-top">
        <div className="autopilot-strip-title">
          <span className="autopilot-strip-icon" aria-hidden="true">
            <Icon size={15} />
          </span>
          <div>
            <p className="autopilot-strip-name">{mission.title}</p>
            <p className="autopilot-strip-sub">
              {autopilotGoalLabel(mission.goal)} · {describeMissionProgress(mission)}
            </p>
          </div>
        </div>
        <div className="autopilot-strip-actions">
          {mission.status === "running" && (
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => onControl("pause")}>
              <Pause size={12} aria-hidden="true" /> Pause
            </button>
          )}
          {mission.status === "paused" && (
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => onControl("resume")}>
              <Play size={12} aria-hidden="true" /> Retry
            </button>
          )}
          {active && (
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => onControl("stop")}>
              <Square size={11} aria-hidden="true" /> Stop
            </button>
          )}
          {finished && onDismiss && (
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={onDismiss}>
              <X size={12} aria-hidden="true" /> Dismiss
            </button>
          )}
        </div>
      </div>

      <p className="autopilot-strip-status">{describeMissionStatus(mission)}</p>
      <p className="autopilot-strip-support" style={{ fontSize: 11, opacity: 0.65, overflowWrap: "anywhere" }}>
        {describeMissionSupport(mission)}
      </p>

      {failure && mission.status === "paused" && (
        <div className="autopilot-strip-error" role="alert">
          <p>{failure}</p>
          <div className="autopilot-strip-actions">
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onControl("resume")}>
              <Play size={12} aria-hidden="true" /> Retry
            </button>
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => onControl("stop")}>
              <Square size={11} aria-hidden="true" /> Stop
            </button>
          </div>
        </div>
      )}

      {mission.total_items > 0 && (
        <div
          className="autopilot-progress"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-label="Mission progress"
        >
          <span className="autopilot-progress-fill" style={{ width: `${percent}%` }} />
        </div>
      )}

      {mission.activity_feed.length > 0 && (
        <ul className="autopilot-feed">
          {collapseFeed(mission.activity_feed, describeMissionStatus(mission)).slice(0, 3).map((entry, index) => (
            <li key={`${entry.at}-${index}`} className={`autopilot-feed-${entry.tone ?? "ok"}`}>
              {entry.text}
            </li>
          ))}
        </ul>
      )}

      {mission.held_items > 0 && active && (
        <p className="autopilot-strip-foot">
          {mission.held_items} email{mission.held_items === 1 ? "" : "s"} held by the Gatekeeper — find them in the
          Held tab. The mission keeps going.
        </p>
      )}
    </section>
  );
}
