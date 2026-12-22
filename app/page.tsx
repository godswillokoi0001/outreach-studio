"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { EmptyState, ErrorBanner } from "@/components/ui";
import { ClearActivityModal } from "@/components/ClearActivityModal";
import { useToast } from "@/components/Feedback";
import { DashboardView } from "@/components/dashboard/DashboardView";
import { errorMessage } from "@/lib/client";
import {
  computeOnboardingCompleteness,
  DEFAULT_ONBOARDING_ANSWERS,
  type OnboardingState,
  type StructuredKnowledgeBase,
} from "@/lib/onboarding";
import { getOnboardingState, getStructuredKnowledgeBase, loadDashboardBundle } from "@/lib/store";
import { processDueScheduledSends } from "@/lib/pipeline-client";
import { createLatestRequestGuard } from "@/lib/latest-request";

type DashboardData = Awaited<ReturnType<typeof loadDashboardBundle>>;

export default function DashboardPage() {
  const { user, workspaceToken, workspaceCanSend, reconnectWorkspace } = useAuth();
  const toast = useToast();
  const [sendingDue, setSendingDue] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [clearActivityOpen, setClearActivityOpen] = useState(false);
  const [onboardingState, setOnboardingState] = useState<OnboardingState | null>(null);
  const [structuredKb, setStructuredKb] = useState<StructuredKnowledgeBase | null>(null);
  const loadGuard = useRef(createLatestRequestGuard());

  const loadData = useCallback(async () => {
    const token = loadGuard.current.begin();
    setReloading(true);
    setError(null);
    try {
      const [bundle, onb, kb] = await Promise.all([
        loadDashboardBundle(user.uid),
        getOnboardingState(user.uid, user),
        getStructuredKnowledgeBase(user.uid),
      ]);
      if (!loadGuard.current.isCurrent(token)) return;
      setData(bundle);
      setOnboardingState(onb);
      setStructuredKb(kb);
    } catch (err) {
      if (loadGuard.current.isCurrent(token)) setError(errorMessage(err));
    } finally {
      if (loadGuard.current.isCurrent(token)) setReloading(false);
    }
  }, [user]);

  useEffect(() => {
    let active = true;
    Promise.all([
      loadDashboardBundle(user.uid),
      getOnboardingState(user.uid, user),
      getStructuredKnowledgeBase(user.uid),
    ]).then(
      ([bundle, onb, kb]) => {
        if (!active) return;
        setData(bundle);
        setOnboardingState(onb);
        setStructuredKb(kb);
        setLoading(false);
      },
      (err) => {
        if (!active) return;
        setError(errorMessage(err));
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [user]);

  // Approved emails that are already due go out on the next scheduler tick.
  // One flush per 90 seconds, and never while the tab is hidden.
  const lastDueFlushAt = useRef(0);
  useEffect(() => {
    if (loading || !data || data.dueScheduledCount < 1 || document.visibilityState !== "visible") return;
    const now = Date.now();
    if (now - lastDueFlushAt.current < 90_000) return;
    lastDueFlushAt.current = now;
    void processDueScheduledSends(user.uid, { limit: 8 })
      .then(() => void loadData())
      .catch((err) => setError(errorMessage(err)));
  }, [data, loading, loadData, user.uid]);

  const sendDueNow = useCallback(() => {
    if (sendingDue) return;
    setSendingDue(true);
    lastDueFlushAt.current = Date.now();
    void processDueScheduledSends(user.uid, { limit: 8 })
      .then((result) => {
        if (result.blockedReason || result.skippedReason) {
          setError(result.blockedReason || result.skippedReason);
          toast.error("Due emails were not sent", result.blockedReason || result.skippedReason || undefined);
        } else if (result.sentCount > 0) {
          toast.success(
            `Sent ${result.sentCount} due email${result.sentCount === 1 ? "" : "s"}`,
            result.dailyCapReached ? "Daily send limit reached; the rest stay queued." : undefined,
          );
        } else {
          toast.info("Nothing was sent", result.dailyCapReached ? "Daily send limit reached." : "No due email could be sent right now.");
        }
        void loadData();
      })
      .catch((err) => {
        setError(errorMessage(err));
        toast.error("Could not send due emails", errorMessage(err));
      })
      .finally(() => setSendingDue(false));
  }, [loadData, sendingDue, toast, user.uid]);

  const connectGoogle = useCallback(() => {
    if (connecting) return;
    setConnecting(true);
    // reconnectWorkspace resolves false both when redirecting to Google and
    // when it cannot, so only a thrown error is reported here.
    void reconnectWorkspace()
      .catch((err) => toast.error("Could not open Google sign-in", errorMessage(err)))
      .finally(() => setConnecting(false));
  }, [connecting, reconnectWorkspace, toast]);

  const profile = useMemo(
    () => computeOnboardingCompleteness(onboardingState?.answers ?? DEFAULT_ONBOARDING_ANSWERS, structuredKb),
    [onboardingState, structuredKb],
  );

  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const firstName = (user.displayName || user.email || "there").split(/[\s@]/)[0];
  const todayLabel = new Date().toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
  });

  return (
    <main className="page">
      {error && <ErrorBanner onRetry={() => void loadData()} retrying={reloading}>{error}</ErrorBanner>}

      {loading && !data && (
        <div className="db" aria-busy="true" aria-label="Loading your workspace">
          <header className="db-hero">
            <div className="db-hero-main">
              <div className="skeleton" style={{ height: 10, width: 140 }} />
              <div className="skeleton" style={{ height: 32, width: "56%", marginTop: 14 }} />
              <div className="skeleton" style={{ height: 12, width: "92%", marginTop: 16 }} />
              <div className="skeleton" style={{ height: 12, width: "64%", marginTop: 7 }} />
              <div className="row" style={{ marginTop: 22 }}>
                <div className="skeleton" style={{ height: 36, width: 152 }} />
                <div className="skeleton" style={{ height: 36, width: 126 }} />
              </div>
            </div>
            <div className="db-hero-meta">
              <div className="skeleton" style={{ height: 12, width: 90 }} />
              <div className="skeleton" style={{ height: 12, width: "100%" }} />
              <div className="skeleton" style={{ height: 12, width: "72%" }} />
            </div>
          </header>

          <div className="db-attention">
            <div className="db-attn-list">
              {[0, 1, 2].map((index) => (
                <div className="db-attn" key={index}>
                  <div className="skeleton" style={{ height: 22, width: 30 }} />
                  <div style={{ flex: 1 }}>
                    <div className="skeleton" style={{ height: 11, width: "62%" }} />
                    <div className="skeleton" style={{ height: 10, width: "86%", marginTop: 6 }} />
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="db-grid">
            <div className="db-main">
              <section className="db-panel">
                <div className="skeleton" style={{ height: 12, width: 120 }} />
                <div className="skeleton" style={{ height: 46, width: 140, marginTop: 18 }} />
                <div className="skeleton" style={{ height: 148, marginTop: 22 }} />
              </section>
              <section className="db-panel">
                <div className="skeleton" style={{ height: 12, width: 100 }} />
                <div className="stack" style={{ gap: 12, marginTop: 18 }}>
                  {[0, 1, 2].map((row) => (
                    <div className="skeleton" key={row} style={{ height: 30 }} />
                  ))}
                </div>
              </section>
            </div>
            <aside className="db-rail">
              {[0, 1].map((index) => (
                <div className="db-panel" key={index}>
                  <div className="skeleton" style={{ height: 12, width: 96 }} />
                  <div className="stack" style={{ gap: 12, marginTop: 16 }}>
                    {[0, 1, 2, 3].map((row) => (
                      <div className="skeleton" key={row} style={{ height: 14 }} />
                    ))}
                  </div>
                </div>
              ))}
            </aside>
          </div>
        </div>
      )}

      {data && (
        <>
          <DashboardView
            data={data}
            workspaceToken={workspaceToken}
            googleCanSend={workspaceCanSend}
            profile={profile}
            greeting={greeting}
            firstName={firstName}
            todayLabel={todayLabel}
            onConnectGoogle={connectGoogle}
            connecting={connecting}
            onSendDue={sendDueNow}
            sendingDue={sendingDue}
            onClearActivity={() => setClearActivityOpen(true)}
          />
          <ClearActivityModal
            open={clearActivityOpen}
            onClose={() => setClearActivityOpen(false)}
            uid={user.uid}
            onCleared={loadData}
          />
        </>
      )}

      {!loading && !data && (
        <div className="stack" style={{ marginTop: 18 }}>
          <EmptyState
            title="Dashboard could not load"
            actions={
              <>
                <button type="button" className="btn btn-sm btn-primary" disabled={reloading} onClick={() => void loadData()}>
                  <RotateCcw size={13} aria-hidden="true" />
                  {reloading ? "Retrying…" : "Try again"}
                </button>
                <button type="button" className="btn btn-sm" onClick={() => window.location.reload()}>
                  Reload page
                </button>
              </>
            }
          >
            Your data did not load. Nothing was changed, so it is safe to try again.
          </EmptyState>
        </div>
      )}
    </main>
  );
}
