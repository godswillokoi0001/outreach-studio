"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, CheckCircle2, Loader2, Wrench } from "lucide-react";
import { authedPost, errorMessage } from "@/lib/client";
import { runBatchUntilDone, runWithAutoRetry } from "@/lib/resilience/client-runner";
import { isRetryableProcessError } from "@/lib/resilience/policy";
import { gatekeeperCardLabel } from "@/lib/gatekeeper/label";
import type { GatekeeperInspection } from "@/lib/gatekeeper/types";
import { Badge, Banner, Modal } from "./ui";
import { useToast } from "./Feedback";

export type GatekeeperIntent = "send" | "schedule" | "approve";

export interface GatekeeperRunSummary {
  checked: number;
  passed: number;
  held: number;
  blocked: number;
}

export interface GatekeeperRun {
  ids: string[];
  intent: GatekeeperIntent;
  /** Called with exactly the ids that passed, so the caller can act on them. */
  /** May return how many were actually approved (approve intent), for honest counts. */
  onProceed: (ids: string[], summary: GatekeeperRunSummary) => Promise<number | void> | number | void;
  /** Repair-only mode (from the Held tab): no send/schedule after a fix. */
  repairOnly?: boolean;
  labelFor?: (id: string) => string;
}

const CHUNK = 1;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface FixResponse {
  ready: string[];
  held: { id: string; reasons: string[]; attempts?: number; maxAttempts?: number }[];
  failed: { id: string; error: string }[];
}

/** Auto-fix is bounded at 3 attempts per email, client and server alike. */
const MAX_FIX_ATTEMPTS = 3;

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
  const [blocked, setBlocked] = useState<GatekeeperInspection[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Calm live status while a chunk is being retried automatically. */
  const [retry, setRetry] = useState<
    { attempt: number; maxAttempts: number; delayMs: number; status: string; chunkLabel: string } | null
  >(null);
  /** True once the passing half has actually been released (sent/scheduled). */
  const [advanced, setAdvanced] = useState(false);
  const [approvedCount, setApprovedCount] = useState<number | null>(null);
  const cancelled = useRef(false);
  const cancelController = useRef<AbortController | null>(null);
  const [fixProgress, setFixProgress] = useState<
    { done: number; total: number; attempt: number } | null
  >(null);
  const runRef = useRef<GatekeeperRun | null>(null);
  const closeRef = useRef<() => void>(() => {});
  const total = run?.ids.length ?? 0;

  useEffect(() => {
    runRef.current = run;
    closeRef.current = onClose;
  }, [run, onClose]);

  const intentLabel = run?.intent === "schedule" ? "Schedule" : run?.intent === "approve" ? "Approve" : "Send";

  const inspect = useCallback(async (ids: string[], intent: GatekeeperIntent) => {
    cancelled.current = false;
    cancelController.current = new AbortController();
    setChecking(true);
    setDone(0);
    setPassed([]);
    setHeld([]);
    setBlocked([]);
    setError(null);
    setAdvanced(false);
    setApprovedCount(null);
    const chunks: string[][] = [];
    for (let index = 0; index < ids.length; index += CHUNK) chunks.push(ids.slice(index, index + CHUNK));
    const passedAll: GatekeeperInspection[] = [];
    const heldAll: GatekeeperInspection[] = [];
    const blockedAll: GatekeeperInspection[] = [];
    try {
      for (const chunk of chunks) {
        if (cancelled.current) return;
        // A provider/scrape timeout on one chunk retries automatically (shared
        // 8-attempt budget); Stop ends it at once and passing emails keep moving.
        const result = await runWithAutoRetry({
          label: "Gatekeeper inspection",
          // Bounded: 3 attempts with a window that fits the server's 60s
          // budget. The old 8 x 30s pattern aborted requests the server was
          // still working on and retried them over and over.
          maxAttempts: MAX_FIX_ATTEMPTS,
          attemptTimeoutMs: 55_000,
          signal: cancelController.current?.signal,
          isRetryable: (err) => !cancelled.current && isRetryableProcessError(err),
          onRetry: (event) => setRetry({ ...event, chunkLabel: `${chunk.length} email${chunk.length === 1 ? "" : "s"}` }),
          execute: ({ signal }) =>
            authedPost<{ passed: GatekeeperInspection[]; held: GatekeeperInspection[]; blocked?: GatekeeperInspection[] }>(
              "/api/gatekeeper/inspect-batch",
              { messageIds: chunk, intent },
              { signal, retryTransient: false, timeoutMs: 60_000 },
            ),
        });
        setRetry(null);
        passedAll.push(...result.passed);
        heldAll.push(...result.held);
        // Blocked emails are counted and shown separately, never dropped.
        blockedAll.push(...(result.blocked ?? []));
        setPassed([...passedAll]);
        setHeld([...heldAll]);
        setBlocked([...blockedAll]);
        setDone((prev) => prev + chunk.length);
        await sleep(150);
      }

      // Split-batch law: passing emails are scheduled NOW. A sibling being held
      // never leaves them sitting unscheduled waiting for a second click.
      // Sending still waits for an explicit click on purpose.
      const current = runRef.current;
      if (cancelled.current || !current || current.repairOnly) return;
      if (current.intent !== "schedule" && current.intent !== "approve") return;
      setBusy("proceed");
      try {
        // Approve runs proceed even with zero passes so the caller can report
        // honest checked/held/blocked counts; scheduling keeps its old law.
        if (current.intent === "schedule" && passedAll.length === 0) return;
        const approved = await current.onProceed(passedAll.map((entry) => entry.messageId), {
          checked: passedAll.length + heldAll.length + blockedAll.length,
          passed: passedAll.length,
          held: heldAll.length,
          blocked: blockedAll.length,
        });
        if (cancelled.current) return;
        if (typeof approved === "number") setApprovedCount(approved);
        setAdvanced(true);
        if (heldAll.length === 0 && blockedAll.length === 0) closeRef.current();
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(null);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setRetry(null);
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    if (!run) return undefined;
    if (run.ids.length === 0) {
      // Empty guard: never open a checkpoint with nothing to check.
      const timer = window.setTimeout(() => closeRef.current(), 0);
      return () => window.clearTimeout(timer);
    }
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

  const proceeding = busy === "proceed";
  const close = () => {
    // While the passing emails are being sent/scheduled/approved, closing
    // must not cancel or hide that outcome.
    if (proceeding) return;
    cancelled.current = true;
    cancelController.current?.abort();
    onClose();
  };

  /** Stop fixing without closing: in-flight request aborts, queue halts. */
  const cancelFix = () => {
    cancelled.current = true;
    cancelController.current?.abort();
  };

  const proceed = async (ids: string[], closeWhenDone = true, summaryOverride?: GatekeeperRunSummary) => {
    if (ids.length === 0 || busy !== null) return;
    setBusy("proceed");
    try {
      const approved = await run.onProceed(
        ids,
        summaryOverride ?? {
          checked: passed.length + held.length + blocked.length,
          passed: passed.length,
          held: held.length,
          blocked: blocked.length,
        },
      );
      if (typeof approved === "number") setApprovedCount(approved);
      setAdvanced(true);
      if (closeWhenDone) close();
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
    if (ids.length === 0 || busy !== null) return;
    setBusy(ids.join(","));
    setError(null);
    cancelled.current = false;
    cancelController.current = new AbortController();
    setFixProgress({ done: 0, total: ids.length, attempt: 1 });
    try {
      const result: FixResponse = { ready: [], held: [], failed: [] };
      const stopRef = {
        get current() {
          return cancelled.current;
        },
        set current(v: boolean) {
          cancelled.current = v;
        },
      };
      await runBatchUntilDone({
        items: ids,
        stopRef,
        // Bounded at the same 3 attempts the server enforces; a held
        // outcome is terminal, never requeued by the client.
        maxAttemptsPerItem: MAX_FIX_ATTEMPTS,
        attemptTimeoutMs: 55_000,
        staggerMs: 200,
        onProgress: (progress) =>
          setFixProgress((prev) => ({
            done: progress.done + progress.failed + progress.held,
            total: progress.total,
            attempt: prev?.attempt ?? 1,
          })),
        processItem: async ({ item: id, signal, attempt }) => {
          setFixProgress((prev) => ({
            done: prev?.done ?? 0,
            total: ids.length,
            attempt,
          }));
          const cancelSignal = cancelController.current?.signal;
          const combined =
            cancelSignal && typeof AbortSignal.any === "function"
              ? AbortSignal.any([signal, cancelSignal])
              : signal;
          const single = await authedPost<FixResponse>(
            endpoint,
            { messageIds: [id], intent: run.intent },
            { retryTransient: false, signal: combined, timeoutMs: 60_000 },
          );
          result.ready.push(...(single.ready ?? []));
          result.held.push(...(single.held ?? []));
          result.failed.push(...(single.failed ?? []));
          return { state: "completed" };
        },
        onItemDone: (outcome) => {
          if (outcome.state === "failed_after_8_attempts" || outcome.state === "held_human_blocker") {
            result.failed.push({
              id: outcome.item,
              error: outcome.reason ?? "Auto-fix could not finish for this email.",
            });
          }
        },
      });
      setRetry(null);
      const settled = new Set([...result.ready, ...result.failed.map((item) => item.id)]);
      const stillHeldAfter = held.filter((entry) => !settled.has(entry.messageId));
      setHeld(
        stillHeldAfter.map((entry) => {
          const stillHeld = result.held.find((item) => item.id === entry.messageId);
          return stillHeld
            ? {
                ...entry,
                report: {
                  ...entry.report,
                  reasons: stillHeld.reasons,
                  passed: false,
                  autoFixAttempts: stillHeld.attempts ?? entry.report.autoFixAttempts,
                  fixable:
                    (stillHeld.attempts ?? 0) >= MAX_FIX_ATTEMPTS
                      ? ("human_only_blocker" as const)
                      : entry.report.fixable,
                },
              }
            : entry;
        }),
      );
      if (result.failed.length > 0) {
        toast.info(
          "Some still need your help",
          result.failed
            .map((item) => item.error)
            .slice(0, 2)
            .join(" "),
        );
      }
      onHeld?.();
      if (result.ready.length === 0) {
        // No blind retry: the server ran its own verified repair loop, so this
        // is a real human blocker, shown as-is.
        const blocker = result.held[0]?.reasons[0];
        toast.info(
          "Couldn't fix this yet",
          blocker ?? "This one needs an edit from you before it can pass.",
        );
        return;
      }
      if (run.repairOnly) {
        setHeld(stillHeldAfter);
        toast.success(
          `Fixed ${result.ready.length} email${result.ready.length === 1 ? "" : "s"}`,
          "It passed every check and is ready to schedule or send.",
        );
        return;
      }
      await proceed(result.ready, stillHeldAfter.length === 0 && blocked.length === 0, {
        checked: total,
        passed: passed.length + result.ready.length,
        held: stillHeldAfter.length,
        blocked: blocked.length,
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setRetry(null);
      setBusy(null);
      setFixProgress(null);
    }
  };

  const fixableHeld = held.filter(
    (entry) =>
      entry.report.fixable !== "human_only_blocker" &&
      (entry.report.autoFixAttempts ?? 0) < MAX_FIX_ATTEMPTS,
  );
  const title = run.repairOnly
    ? "Fix held emails"
    : run.intent === "approve"
      ? `Checking ${total} email${total === 1 ? "" : "s"} before approval`
      : `Checking ${total} email${total === 1 ? "" : "s"} before ${intentLabel === "Send" ? "sending" : "scheduling"}`;

  const advancedCount =
    run.intent === "approve" && approvedCount !== null ? approvedCount : passed.length;
  const advancedVerb =
    run.intent === "send" ? "sent" : run.intent === "approve" ? "approved" : "scheduled";
  const fixBusyLabel =
    run.intent === "send"
      ? "Fixing & sending…"
      : run.intent === "approve"
        ? "Fixing & approving…"
        : run.repairOnly
          ? "Fixing…"
          : "Fixing & scheduling…";

  return (
    <Modal open onClose={close} title={title} large={held.length > 0 || blocked.length > 0} closeDisabled={proceeding}>
      <div className="stack" style={{ gap: 14 }}>
        {error && <Banner tone="bad">{error}</Banner>}

        {checking && (
          <div className="stack" style={{ gap: 10 }} role="status" aria-live="polite">
            <div className="row" style={{ gap: 8, alignItems: "center" }}>
              <Loader2 size={15} className="spin" aria-hidden="true" />
              <span className="strong" style={{ fontSize: 13.5 }}>
                {retry
                  ? `That check hit a snag — trying again (attempt ${retry.attempt + 1} of ${retry.maxAttempts})`
                  : total === 1
                    ? "Checking this email…"
                    : `Checking email ${Math.min(done + 1, total)} of ${total}…`}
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
            <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span className="tiny muted">
                Names, contact details and claims are checked against the research.
                {done > 0
                  ? ` So far: ${passed.length} passed · ${held.length} held · ${blocked.length} blocked.`
                  : ""}
              </span>
              <button type="button" className="btn btn-sm btn-ghost" onClick={close}>
                Stop checking
              </button>
            </div>
          </div>
        )}

        {!checking && advanced && (
          <div role="status" aria-live="polite">
            <Banner tone="ok">
              <span className="row" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <CheckCircle2 size={16} style={{ color: "var(--ok)" }} aria-hidden="true" />
                <span>
                  <strong>
                    {advancedCount} email{advancedCount === 1 ? "" : "s"} {advancedVerb}.
                  </strong>
                  {held.length > 0 ? ` ${held.length} held back for fixes.` : ""}
                  {blocked.length > 0 ? ` ${blocked.length} blocked.` : ""}
                  {held.length === 0 && blocked.length === 0 ? " Nothing was held back." : ""}
                </span>
              </span>
            </Banner>
          </div>
        )}

        {!checking && !advanced && passed.length > 0 && (
          <Banner tone="ok">
            <div className="stack" style={{ gap: 10 }}>
              <div className="row" style={{ gap: 8, alignItems: "center" }}>
                <CheckCircle2 size={16} style={{ color: "var(--ok)" }} aria-hidden="true" />
                <span className="strong" style={{ fontSize: 13.5 }}>
                  {passed.length} email{passed.length === 1 ? "" : "s"} passed every check
                </span>
              </div>
              {run.repairOnly ? (
                <span className="tiny muted">
                  {passed.length === 1 ? "It is" : "They are"} ready to schedule or send from
                  Email Review.
                </span>
              ) : (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  style={{ alignSelf: "flex-start" }}
                  disabled={busy !== null}
                  onClick={() =>
                    void proceed(
                      passed.map((entry) => entry.messageId),
                      held.length === 0 && blocked.length === 0,
                    )
                  }
                >
                  {busy === "proceed" ? (
                    <>
                      <Loader2 size={13} className="spin" aria-hidden="true" />
                      {intentLabel === "Send" ? "Sending…" : intentLabel === "Approve" ? "Approving…" : "Scheduling…"}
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
          </Banner>
        )}

        {!checking && (held.length > 0 || blocked.length > 0) && (
          <div className="stack" style={{ gap: 10 }}>
            <div className="stack" style={{ gap: 4 }}>
              <div className="row" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <span className="strong" style={{ fontSize: 14 }}>
                  Held back
                </span>
                {held.length > 0 && <Badge tone="warn">{held.length} needs fixes</Badge>}
                {blocked.length > 0 && <Badge tone="bad">{blocked.length} blocked</Badge>}
              </div>
              <span className="tiny muted">
                {run.repairOnly
                  ? "These still need work. Fix them here, or leave them under Held in Email Review."
                  : `These did not pass, so they were not ${advancedVerb}. Fix them here, or leave them under Held in Email Review.`}
              </span>
            </div>

            {fixableHeld.length > 1 && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                style={{ alignSelf: "flex-start" }}
                disabled={busy !== null}
                onClick={() => void runFix(fixableHeld.map((entry) => entry.messageId), "/api/gatekeeper/auto-fix")}
              >
                <Wrench size={13} aria-hidden="true" />
                {busy
                  ? fixBusyLabel
                  : run.repairOnly
                    ? `Fix all ${fixableHeld.length}`
                    : `Fix all & ${intentLabel.toLowerCase()} (${fixableHeld.length})`}
              </button>
            )}
            {busy !== null && fixProgress && (
              <div className="row" style={{ gap: 10, alignItems: "center", flexWrap: "wrap" }} role="status" aria-live="polite">
                <Loader2 size={14} className="spin" aria-hidden="true" />
                <span className="tiny muted">
                  Fixing email {Math.min(fixProgress.done + 1, fixProgress.total)} of {fixProgress.total}
                  {" — "}attempt {fixProgress.attempt}/{MAX_FIX_ATTEMPTS}. Emails that still
                  can&apos;t pass after {MAX_FIX_ATTEMPTS} attempts stop and need a person.
                </span>
                <button type="button" className="btn btn-sm btn-ghost" onClick={cancelFix}>
                  Cancel fixing
                </button>
              </div>
            )}

            {[...held, ...blocked].map((entry) => {
              const label = gatekeeperCardLabel({
                company: run.labelFor?.(entry.messageId) ?? null,
                fallback: `Email ${entry.messageId.slice(-6)}`,
              });
              const fixing = busy?.split(",").includes(entry.messageId) ?? false;
              const humanOnly = entry.report.fixable === "human_only_blocker";
              const isBlocked = entry.status === "blocked";
              const reasons = entry.report.reasons ?? [];
              return (
                <div
                  key={entry.messageId}
                  className="stack"
                  style={{
                    gap: 8,
                    padding: "12px 14px",
                    borderRadius: "var(--radius)",
                    border: "1px solid var(--line)",
                    borderLeft: `3px solid ${isBlocked ? "var(--bad)" : "var(--warn)"}`,
                    background: "var(--surface)",
                    fontSize: 13,
                    lineHeight: 1.55,
                  }}
                >
                  <div className="row" style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                    <span className="strong" style={{ fontSize: 13.5 }}>{label}</span>
                    <span className="row" style={{ gap: 6, alignItems: "center" }}>
                      {(entry.report.autoFixAttempts ?? 0) > 0 && (
                        <span className="tiny muted num">
                          Auto-fix attempt {Math.min(entry.report.autoFixAttempts ?? 0, MAX_FIX_ATTEMPTS)}/{MAX_FIX_ATTEMPTS}
                        </span>
                      )}
                      {isBlocked ? <Badge tone="bad">Blocked</Badge> : <Badge tone="warn">Needs fixes</Badge>}
                    </span>
                  </div>
                  {reasons.length > 0 && (
                    <ul style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 3 }}>
                      {reasons.slice(0, 4).map((reason) => (
                        <li key={reason}>{reason}</li>
                      ))}
                    </ul>
                  )}
                  {reasons.length > 4 && (
                    <details>
                      <summary className="tiny strong" style={{ cursor: "pointer" }}>
                        {reasons.length - 4} more reason{reasons.length === 5 ? "" : "s"}
                      </summary>
                      <ul className="tiny" style={{ margin: "6px 0 0", paddingLeft: 18, display: "grid", gap: 3 }}>
                        {reasons.slice(4).map((reason) => (
                          <li key={reason}>{reason}</li>
                        ))}
                      </ul>
                    </details>
                  )}
                  {entry.report.suggestedBody ? (
                    <details>
                      <summary className="tiny strong" style={{ cursor: "pointer" }}>
                        See the suggested fix
                      </summary>
                      <div
                        className="stack tiny"
                        style={{
                          gap: 6,
                          marginTop: 8,
                          padding: 12,
                          borderRadius: "var(--radius-sm)",
                          border: "1px solid var(--line-soft)",
                          background: "var(--surface-2)",
                          lineHeight: 1.6,
                        }}
                      >
                        {entry.report.fixSummary && <div className="muted">{entry.report.fixSummary}</div>}
                        <div className="strong">{entry.report.suggestedSubject}</div>
                        <div style={{ whiteSpace: "pre-wrap", maxHeight: 200, overflowY: "auto" }}>
                          {entry.report.suggestedBody}
                        </div>
                      </div>
                    </details>
                  ) : isBlocked ? (
                    <span className="tiny muted">
                      Blocked emails cannot be approved or sent. If the contact looks wrong, fix
                      it in Leads and check again.
                    </span>
                  ) : humanOnly ? (
                    <span className="tiny muted">
                      {(entry.report.autoFixAttempts ?? 0) >= MAX_FIX_ATTEMPTS
                        ? `Auto-fix ran ${MAX_FIX_ATTEMPTS} times and this still can't pass, so it won't be retried. Edit the copy or fix the contact in Leads, then check again, or delete it.`
                        : "This needs a valid recipient first. Add the address in Leads, then check again."}
                    </span>
                  ) : (
                    <span className="tiny muted">
                      This can be fixed for you: the draft is repaired from the research and
                      checked again before anything moves.
                    </span>
                  )}
                  {!isBlocked && (
                  <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                    {entry.report.suggestedBody ? (
                      <button
                        type="button"
                        className={fixableHeld.length > 1 ? "btn btn-sm" : "btn btn-sm btn-primary"}
                        disabled={busy !== null}
                        onClick={() => void runFix([entry.messageId], "/api/gatekeeper/apply-fix")}
                      >
                        {fixing ? (
                          <>
                            <Loader2 size={12} className="spin" aria-hidden="true" />
                            {fixBusyLabel}
                          </>
                        ) : run.repairOnly ? (
                          "Apply fix"
                        ) : (
                          `Apply fix & ${intentLabel.toLowerCase()}`
                        )}
                      </button>
                    ) : (
                      !humanOnly && (
                        <button
                          type="button"
                          className={fixableHeld.length > 1 ? "btn btn-sm" : "btn btn-sm btn-primary"}
                          disabled={busy !== null}
                          onClick={() => void runFix([entry.messageId], "/api/gatekeeper/auto-fix")}
                        >
                          {fixing ? (
                            <>
                              <Loader2 size={12} className="spin" aria-hidden="true" />
                              {fixBusyLabel}
                            </>
                          ) : (
                            <>
                              <Wrench size={12} aria-hidden="true" />
                              Fix it for me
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
                      Leave for later
                    </button>
                  </div>
                  )}
                </div>
              );
            })}

            <div className="row" style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <p className="tiny muted" style={{ margin: 0 }}>
                <AlertTriangle size={11} aria-hidden="true" /> Anything left here stays under{" "}
                <strong>Held</strong> in Email Review.
              </p>
              <button
                type="button"
                className={fixableHeld.length > 1 ? "btn btn-sm" : "btn btn-sm btn-primary"}
                disabled={proceeding}
                onClick={close}
              >
                {proceeding ? "Working…" : busy !== null ? "Cancel and close" : "Done"}
              </button>
            </div>
          </div>
        )}

        {!checking && passed.length === 0 && held.length === 0 && blocked.length === 0 && !error && (
          <div className="stack" style={{ gap: 10, alignItems: "flex-start" }}>
            <p className="tiny muted" style={{ margin: 0 }}>
              All done — nothing left to check.
            </p>
            <button type="button" className="btn btn-sm btn-primary" disabled={proceeding} onClick={close}>
              Done
            </button>
          </div>
        )}
      </div>
    </Modal>
  );
}
