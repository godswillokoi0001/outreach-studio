"use client";

import { Activity, CheckCircle2, Pause, Play, ShieldAlert, Square } from "lucide-react";
import type { AutopilotMission } from "@/lib/autopilot/types";
import {
  autopilotGoalLabel,
  describeMissionProgress,
  describeMissionStatus,
  missionIsActive,
} from "@/lib/autopilot/plan";

/**
 * Calm autopilot strip: one line of truth, progress, and a pause/stop control.
 * It never takes over the page — the emails stay the subject.
 */
export function AutopilotMissionStrip({
  mission,
  busy,
  onControl,
}: {
  mission: AutopilotMission;
  busy: boolean;
  onControl: (action: "pause" | "resume" | "stop") => void;
}) {
  const active = missionIsActive(mission.status);
  const percent =
    mission.total_items > 0
      ? Math.min(100, Math.round(((mission.completed_items + mission.held_items + mission.failed_items) / mission.total_items) * 100))
      : 0;
  const tone =
    mission.status === "completed"
      ? "ok"
      : mission.status === "cooling_down"
        ? "warn"
        : mission.status === "stopped" || mission.status === "paused"
          ? "muted"
          : "run";
  const Icon =
    mission.status === "completed"
      ? CheckCircle2
      : mission.status === "cooling_down"
        ? ShieldAlert
        : Activity;

  return (
    <section className={`autopilot-strip autopilot-strip-${tone}`} aria-live="polite">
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
              <Play size={12} aria-hidden="true" /> Resume
            </button>
          )}
          {active && (
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => onControl("stop")}>
              <Square size={11} aria-hidden="true" /> Stop
            </button>
          )}
        </div>
      </div>

      <p className="autopilot-strip-status">{describeMissionStatus(mission)}</p>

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
          {mission.activity_feed.slice(0, 3).map((entry, index) => (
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
