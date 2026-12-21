/** Autopilot mission contract shared by the queue, worker, API and UI. */

export type AutopilotGoal =
  | "research_only"
  | "research_and_rewrite"
  | "full_to_approved"
  | "full_to_scheduled";

export type AutopilotMissionStatus =
  | "running"
  | "cooling_down"
  | "paused"
  | "completed"
  | "stopped";

export type AutopilotItemStatus =
  | "queued"
  | "processing"
  | "completed"
  | "held"
  | "failed"
  | "skipped";

export type AutopilotStep =
  | "research"
  | "research_done"
  | "rewrite"
  | "gatekeeper"
  | "auto_repair"
  | "promote";

export interface AutopilotMissionConfig {
  campaignId?: string | null;
  sourceStatus?: string;
  messageIds?: string[];
  /** Extra rewrite attempts after a Gatekeeper failure (default 2). */
  autoRepairAttempts?: number;
}

export interface AutopilotMission {
  id: string;
  owner_id: string;
  title: string;
  goal: AutopilotGoal;
  status: AutopilotMissionStatus;
  config: AutopilotMissionConfig;
  total_items: number;
  completed_items: number;
  auto_repaired_items: number;
  held_items: number;
  failed_items: number;
  /** Derived from item rows on read (no DB column); terminal like failed. */
  skipped_items: number;
  paused_until: string | null;
  last_activity_log: string | null;
  /** Last runtime failure, shown inline (never as a toast storm). */
  last_error: string | null;
  /** Consecutive fatal tick failures; the mission pauses at two. */
  consecutive_failures: number;
  activity_feed: { at: string; text: string; tone?: "ok" | "warn" | "bad" }[];
  started_at: string;
  finished_at: string | null;
  updated_at: string;
}

export interface AutopilotMissionItem {
  id: string;
  mission_id: string;
  owner_id: string;
  lead_id: string | null;
  message_id: string | null;
  status: AutopilotItemStatus;
  current_step: AutopilotStep | null;
  attempts: number;
  repair_attempts: number;
  next_retry_at: string | null;
  processing_started_at: string | null;
  last_error: string | null;
  outcome_summary: string | null;
  updated_at: string;
}

export interface AutopilotTickResult {
  ok: boolean;
  /** Mission ids touched in this tick. */
  missions: string[];
  processed: number;
  completed: number;
  held: number;
  failed: number;
  autoRepaired: number;
  coolingDown: boolean;
  message: string;
  /** Set when the tick crashed fatally and the mission was paused. */
  error?: string;
  paused?: boolean;
  /** True when the migrations have not been applied yet. */
  migrationMissing?: boolean;
  /** Fresh mission row so the browser driver needs no follow-up GET. */
  mission?: AutopilotMission | null;
}
