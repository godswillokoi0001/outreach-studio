/** Pure reliability rules for the in-app agent loop. No fake progress: every
 * label derives from a real phase + real elapsed time since last progress. */

export const AGENT_HEARTBEAT_MS = 5_000;
export const AGENT_STUCK_MS = 45_000;
export const AGENT_AI_TURN_TIMEOUT_MS = 75_000; // server maxDuration is 60s
export const AGENT_TOOL_TIMEOUT_MS = 90_000;
export const AGENT_BATCH_CHUNK_TIMEOUT_MS = 75_000;
export const AGENT_SUMMARY_TIMEOUT_MS = 20_000;
export const MISSION_TICK_TIMEOUT_MS = 75_000;

export interface AgentRunCheckpoint {
  prompt: string;
  phase: string;
  startedAt: number;
  lastProgressAt: number;
  stepsDone: number;
}

export function heartbeatLabel(phase: string, lastProgressAt: number, now = Date.now()): string {
  const secs = Math.max(0, Math.floor((now - lastProgressAt) / 1000));
  if (secs < 10) return phase;
  return `${phase} · still working (${secs}s since last step)`;
}

export function isStuck(lastProgressAt: number, now = Date.now(), thresholdMs = AGENT_STUCK_MS): boolean {
  return now - lastProgressAt > thresholdMs;
}

export function stuckLabel(phase: string, lastProgressAt: number, now = Date.now()): string {
  const secs = Math.max(0, Math.floor((now - lastProgressAt) / 1000));
  return `${phase} · no progress for ${secs}s — will time out and retry or stop with the reason. You can press Stop anytime.`;
}

/** A checkpoint older than this with no live run = interrupted by reload/close. */
export function checkpointIsInterrupted(
  checkpoint: AgentRunCheckpoint | null,
  busy: boolean,
  now = Date.now(),
): boolean {
  if (!checkpoint || busy) return false;
  return now - checkpoint.lastProgressAt > 10_000;
}

export function parseCheckpoint(raw: string | null): AgentRunCheckpoint | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<AgentRunCheckpoint>;
    if (typeof value.prompt !== "string" || !value.prompt.trim()) return null;
    return {
      prompt: value.prompt.slice(0, 2000),
      phase: typeof value.phase === "string" ? value.phase : "Working",
      startedAt: Number(value.startedAt) || Date.now(),
      lastProgressAt: Number(value.lastProgressAt) || Date.now(),
      stepsDone: Math.max(0, Number(value.stepsDone) || 0),
    };
  } catch {
    return null;
  }
}

/** Race a promise against a deadline; the loser keeps running server-side but
 * the loop regains control and can retry/stop honestly instead of hanging. */
export async function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(Object.assign(new Error(`${label} took longer than ${Math.round(ms / 1000)}s and timed out.`), { status: 408, retryable: true })),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
