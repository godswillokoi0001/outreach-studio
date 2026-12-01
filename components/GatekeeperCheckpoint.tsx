"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, CheckCircle2, Loader2, Wand2 } from "lucide-react";
import { authedPost, errorMessage } from "@/lib/client";
import { gatekeeperCardLabel } from "@/lib/gatekeeper/label";
import type { GatekeeperInspection } from "@/lib/gatekeeper/types";
import { Badge, Banner, Modal } from "./ui";
import { useToast } from "./Feedback";

export type GatekeeperIntent = "send" | "schedule";

export interface GatekeeperRun {
  ids: string[];
  intent: GatekeeperIntent;
  /** Called with exactly the ids that passed, so the caller can act on them. */
  onProceed: (ids: string[]) => Promise<void> | void;
  /** Repair-only mode (from the Held tab): no send/schedule after a fix. */
  repairOnly?: boolean;
  labelFor?: (id: string) => string;
}

const CHUNK = 4;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface FixResponse {
  ready: string[];
  held: { id: string; reasons: string[] }[];
  failed: { id: string; error: string }[];
}

/**
 * The calm Gatekeeper checkpoint: checks every selected email in small chunks,
 * lets the passing ones continue immediately, and keeps the failing ones aside
 * with plain-English reasons and a one-click, verified fix.
 */
export function GatekeeperCheckpoint({
  run,
  onClose,
  onHeld,
}: {
  run: GatekeeperRun | null;
  onClose: () => void;
  /** Called after a repair so the page can refresh its rows. */
  onHeld?: () => void;
}) {
  const toast = useToast();
  const [checking, setChecking] = useState(false);
  const [done, setDone] = useState(0);
  const [passed, setPassed] = useState<GatekeeperInspection[]>([]);
  const [held, setHeld] = useState<GatekeeperInspection[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancelled = useRef(false);
  const total = run?.ids.length ?? 0;

  const intentLabel = run?.intent === "schedule" ? "Schedule" : "Send";

  const inspect = useCallback(async (ids: string[], intent: GatekeeperIntent) => {
    cancelled.current = false;
    setChecking(true);
    setDone(0);
    setPassed([]);
    setHeld([]);
    setError(null);
    const chunks: string[][] = [];
    for (let index = 0; index < ids.length; index += CHUNK) chunks.push(ids.slice(index, index + CHUNK));
    try {
      for (const chunk of chunks) {
        if (cancelled.current) return;
        const result = await authedPost<{ passed: GatekeeperInspection[]; held: GatekeeperInspection[] }>(
          "/api/gatekeeper/inspect-batch",
          { messageIds: chunk, intent },
        );
        setPassed((prev) => [...prev, ...result.passed]);
        setHeld((prev) => [...prev, ...result.held]);
        setDone((prev) => prev + chunk.length);
        await sleep(150);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    if (!run) return undefined;
    // Deferred one tick: starting the run sets state immediately, which must
    // not happen synchronously inside the effect body.
    const timer = window.setTimeout(() => {
      void inspect(run.ids, run.intent);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      cancelled.current = true;
    };
  }, [run, inspect]);

  if (!run) return null;

  const close = () => {
    cancelled.current = true;
    onClose();
  };

  const proceed = async (ids: string[]) => {
    if (ids.length === 0) return;
    setBusy("proceed");
    try {
      await run.onProceed(ids);
      close();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  /**
   * `/api/gatekeeper/auto-fix` rebuilds a missing suggestion and applies it;
   * `/api/gatekeeper/apply-fix` applies the stored one. Both re-run the whole
   * Gatekeeper, so only genuinely passing emails are ever released.
   */
  const runFix = async (ids: string[], endpoint: "/api/gatekeeper/auto-fix" | "/api/gatekeeper/apply-fix") => {
    if (ids.length === 0) return;
    setBusy(ids.join(","));
    setError(null);
    try {
      const result = await authedPost<FixResponse>(endpoint, { messageIds: ids, intent: run.intent });
      const ready = new Set(result.ready);
      setHeld((prev) =>
        prev
          .filter((entry) => !ready.has(entry.messageId))
          .map((entry) => {
            const stillHeld = result.held.find((item) => item.id === entry.messageId);
            return stillHeld
              ? {
                  ...entry,
                  report: { ...entry.report, reasons: stillHeld.reasons, passed: false },
                }
              : entry;
          }),
      );
      if (result.failed.length > 0) {
        toast.info("Some emails still need you", result.failed.map((item) => item.error).slice(0, 2).join(" "));
      }
      onHeld?.();
      if (result.ready.length === 0) {
        toast.info("Still held", "The fix didn't clear every check. Try Auto-Fix Now once more.");
        return;
      }
      if (run.repairOnly) {
        setHeld((prev) => prev.filter((entry) => !ready.has(entry.messageId)));
        toast.success(
          `Fixed ${result.ready.length} email${result.ready.length === 1 ? "" : "s"}`,
          "It passed every check and stays approved, ready to send.",
        );
        return;
      }
      await proceed(result.ready);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const fixableHeld = held.filter((entry) => entry.report.fixable !== "human_only_blocker");
  const title = run.repairOnly
    ? "Gatekeeper fixes"
    : `${intentLabel === "Send" ? "Sending" : "Scheduling"} ${total} email${total === 1 ? "" : "s"}`;

  return (
    <Modal open onClose={close} title={title} large={held.length > 0}>
      <div className="stack" style={{ gap: 14 }}>
        {error && <Banner tone="bad">{error}</Banner>}

        {checking && (
          <div className="stack" style={{ gap: 8 }} role="status" aria-live="polite">
            <div className="row" style={{ gap: 8, alignItems: "center" }}>
              <Loader2 size={15} className="spin" aria-hidden="true" />
              <span className="tiny strong">
                Gatekeeper is double-checking {done} of {total} emails (names, live site proof, first lines &amp;
                Master Knowledge)…
              </span>
            </div>
            <div
              className="progress-track"
              role="progressbar"
              aria-label="Gatekeeper progress"
              aria-valuemin={0}
              aria-valuemax={total}
              aria-valuenow={done}
              data-determinate="true"
            >
              <span
                style={{
                  width: `${total > 0 ? Math.round((done / total) * 100) : 0}%`,
                  animation: "none",
                  transform: "none",
                }}
              />
            </div>
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn btn-sm btn-ghost" onClick={close}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {!checking && passed.length > 0 && (
          <div
            className="stack"
            style={{
              gap: 8,
              padding: 12,
              borderRadius: 10,
              border: "1px solid rgba(22, 101, 52, 0.25)",
              background: "rgba(22, 101, 52, 0.06)",
            }}
          >
            <div className="row" style={{ gap: 8, alignItems: "center" }}>
              <CheckCircle2 size={16} style={{ color: "var(--ok, #15803d)" }} aria-hidden="true" />
              <span className="strong tiny">
                {passed.length} email{passed.length === 1 ? "" : "s"} passed every check
              </span>
            </div>
            {!run.repairOnly && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={busy !== null}
                onClick={() => void proceed(passed.map((entry) => entry.messageId))}
              >
                {busy === "proceed" ? (
                  <>
                    <Loader2 size={13} className="spin" aria-hidden="true" />
                    {intentLabel === "Send" ? "Sending…" : "Scheduling…"}
                  </>
                ) : (
                  <>
                    <Check size={13} aria-hidden="true" />
                    {intentLabel} {passed.length} passing email{passed.length === 1 ? "" : "s"}
                  </>
                )}
              </button>
            )}
          </div>
        )}

        {!checking && held.length > 0 && (
          <div className="stack" style={{ gap: 10 }}>
            <div className="row" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <Badge tone="warn">✋ {held.length} held aside</Badge>
              <span className="tiny muted">We kept these out so nothing shaky goes out.</span>
            </div>

            {fixableHeld.length > 1 && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={busy !== null}
                onClick={() => void runFix(fixableHeld.map((entry) => entry.messageId), "/api/gatekeeper/auto-fix")}
              >
                <Wand2 size={13} aria-hidden="true" />
                {busy
                  ? "Fixing…"
                  : run.repairOnly
                    ? `Fix All (${fixableHeld.length})`
                    : `Fix All & ${intentLabel} (${fixableHeld.length})`}
              </button>
            )}

            {held.map((entry) => {
              const label = gatekeeperCardLabel({
                company: run.labelFor?.(entry.messageId) ?? null,
                fallback: `Email ${entry.messageId.slice(-6)}`,
              });
              const fixing = busy?.split(",").includes(entry.messageId) ?? false;
              const humanOnly = entry.report.fixable === "human_only_blocker";
              return (
                <div
                  key={entry.messageId}
                  className="stack"
                  style={{
                    gap: 8,
                    padding: 12,
                    borderRadius: 10,
                    border: "1px solid rgba(180, 83, 9, 0.28)",
                    background: "rgba(180, 83, 9, 0.05)",
                  }}
                >
                  <div className="row" style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <span className="strong tiny">{label}</span>
                    <Badge tone="warn">Score {entry.report.score}</Badge>
                  </div>
                  <ul className="tiny" style={{ margin: 0, paddingLeft: 16 }}>
                    {entry.report.reasons.slice(0, 4).map((reason) => (
                      <li key={reason} style={{ marginBottom: 3 }}>
                        {reason}
                      </li>
                    ))}
                  </ul>
                  {entry.report.suggestedBody ? (
                    <details>
                      <summary className="tiny strong" style={{ cursor: "pointer" }}>
                        Preview Fixed Email ▸
                      </summary>
                      <div className="stack tiny" style={{ gap: 6, marginTop: 8 }}>
                        {entry.report.fixSummary && <div className="muted">{entry.report.fixSummary}</div>}
                        <div className="strong">{entry.report.suggestedSubject}</div>
                        <div style={{ whiteSpace: "pre-wrap", maxHeight: 200, overflowY: "auto" }}>
                          {entry.report.suggestedBody}
                        </div>
                      </div>
                    </details>
                  ) : humanOnly ? (
                    <span className="tiny muted">
                      This one needs a valid recipient first — add the address in Leads, then check again.
                    </span>
                  ) : (
                    <span className="tiny muted">
                      This one is copy-fixable. Auto-Fix Now rebuilds it from your research and re-checks it before
                      anything moves.
                    </span>
                  )}
                  <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                    {entry.report.suggestedBody ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={busy !== null}
                        onClick={() => void runFix([entry.messageId], "/api/gatekeeper/apply-fix")}
                      >
                        {fixing ? (
                          <>
                            <Loader2 size={12} className="spin" aria-hidden="true" />
                            Re-checking…
                          </>
                        ) : run.repairOnly ? (
                          "Apply Fix & Allow"
                        ) : (
                          `Apply Fix & ${intentLabel}`
                        )}
                      </button>
                    ) : (
                      !humanOnly && (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy !== null}
                          onClick={() => void runFix([entry.messageId], "/api/gatekeeper/auto-fix")}
                        >
                          {fixing ? (
                            <>
                              <Loader2 size={12} className="spin" aria-hidden="true" />
                              Auto-fixing…
                            </>
                          ) : (
                            <>
                              <Wand2 size={12} aria-hidden="true" />
                              Auto-Fix Now
                            </>
                          )}
                        </button>
                      )
                    )}
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      disabled={busy !== null}
                      onClick={() => setHeld((prev) => prev.filter((item) => item.messageId !== entry.messageId))}
                    >
                      Fix later
                    </button>
                  </div>
                </div>
              );
            })}

            {!checking && passed.length > 0 && (
              <p className="tiny muted" style={{ margin: 0 }}>
                <AlertTriangle size={11} aria-hidden="true" /> Held emails stay in{" "}
                <strong>Email review → Held by Gatekeeper</strong> until you fix them.
              </p>
            )}
          </div>
        )}

        {!checking && passed.length === 0 && held.length === 0 && !error && (
          <p className="tiny muted" style={{ margin: 0 }}>
            Nothing to check.
          </p>
        )}
      </div>
    </Modal>
  );
}
