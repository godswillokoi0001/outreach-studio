"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { EmptyState, ErrorBanner } from "@/components/ui";
import { BrandLoader } from "@/components/BrandLoader";
import { ClearActivityModal } from "@/components/ClearActivityModal";
import { DashboardView, type DashboardBundle } from "@/components/workspace/DashboardView";
import { errorMessage } from "@/lib/client";
import {
  computeOnboardingCompleteness,
  DEFAULT_ONBOARDING_ANSWERS,
  type OnboardingState,
  type StructuredKnowledgeBase,
} from "@/lib/onboarding";
import { getOnboardingState, getStructuredKnowledgeBase, loadDashboardBundle } from "@/lib/store";
import { processDueScheduledSends } from "@/lib/pipeline-client";

export default function DashboardPage() {
  const { user, workspaceToken, reconnectWorkspace } = useAuth();
  const [data, setData] = useState<DashboardBundle | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [clearActivityOpen, setClearActivityOpen] = useState(false);
  const [onboardingState, setOnboardingState] = useState<OnboardingState | null>(null);
  const [structuredKb, setStructuredKb] = useState<StructuredKnowledgeBase | null>(null);

  const loadData = useCallback(async () => {
    try {
      const [bundle, onb, kb] = await Promise.all([
        loadDashboardBundle(user.uid),
        getOnboardingState(user.uid, user),
        getStructuredKnowledgeBase(user.uid),
      ]);
      setData(bundle);
      setOnboardingState(onb);
      setStructuredKb(kb);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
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

  // A due scheduled email flushes once per visible session, never in a loop.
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

  const profileScore = useMemo(
    () =>
      computeOnboardingCompleteness(onboardingState?.answers ?? DEFAULT_ONBOARDING_ANSWERS, structuredKb).score,
    [onboardingState, structuredKb],
  );

  const connectGoogle = useCallback(() => {
    void reconnectWorkspace();
  }, [reconnectWorkspace]);

  const sendDueNow = useCallback(() => {
    lastDueFlushAt.current = Date.now();
    void processDueScheduledSends(user.uid, { limit: 8 })
      .then((result) => {
        if (!result.ok && (result.blockedReason || result.skippedReason)) {
          setError(result.blockedReason || result.skippedReason || null);
        }
        return loadData();
      })
      .catch((err) => setError(errorMessage(err)));
  }, [loadData, user.uid]);

  if (loading && !data) {
    return (
      <main className="page">
        <BrandLoader fullScreen />
      </main>
    );
  }

  if (error && !data) {
    return (
      <main className="page">
        <ErrorBanner onRetry={() => void loadData()}>{error}</ErrorBanner>
        <EmptyState
          title="This screen could not load"
          actions={
            <>
              <button type="button" className="btn btn-sm btn-primary" onClick={() => void loadData()}>
                <RotateCcw size={13} aria-hidden="true" />
                Try again
              </button>
              <button type="button" className="btn btn-sm" onClick={() => window.location.reload()}>
                Reload the page
              </button>
            </>
          }
        >
          The workspace data did not arrive. Nothing was changed, so retrying is safe.
        </EmptyState>
      </main>
    );
  }

  if (!data) return null;

  return (
    <>
      {error && (
        <div style={{ padding: "16px 28px 0" }}>
          <ErrorBanner onRetry={() => void loadData()}>{error}</ErrorBanner>
        </div>
      )}
      <DashboardView
        data={data}
        displayName={user.displayName || user.email || "there"}
        workspaceConnected={Boolean(workspaceToken)}
        profileScore={profileScore}
        onConnectGoogle={connectGoogle}
        onSendDue={sendDueNow}
        onClearActivity={() => setClearActivityOpen(true)}
      />
      <ClearActivityModal
        open={clearActivityOpen}
        onClose={() => setClearActivityOpen(false)}
        uid={user.uid}
        onCleared={loadData}
      />
      {!workspaceToken && data.leads.total === 0 ? (
        <div className="page" style={{ paddingTop: 0 }}>
          <p className="tiny">
            New here? <Link href="/onboarding">Finish your profile</Link> so research and writing start from the
            right context.
          </p>
        </div>
      ) : null}
    </>
  );
}
