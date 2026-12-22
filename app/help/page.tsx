"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowRight, Check, Copy, Mail, Search } from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { Banner, Card, EmptyState, ErrorBanner, LoadingState } from "@/components/ui";
import { WorkspaceHeader } from "@/components/ui/WorkspaceHeader";
import { useToast } from "@/components/Feedback";
import { errorMessage } from "@/lib/client";
import { copyTextToClipboard } from "@/lib/clipboard";
import { buildGettingStartedChecklist, type GettingStartedStep } from "@/lib/getting-started";
import { searchHelpTopics, SUPPORT_EMAIL } from "@/lib/help-content";
import {
  computeOnboardingCompleteness,
  DEFAULT_ONBOARDING_ANSWERS,
} from "@/lib/onboarding";
import { getOnboardingState, getStructuredKnowledgeBase, loadDashboardBundle } from "@/lib/store";

export default function HelpPage() {
  const { user, workspaceToken, workspaceCanSend } = useAuth();
  const toast = useToast();
  const [query, setQuery] = useState("");
  const [steps, setSteps] = useState<GettingStartedStep[] | null>(null);
  const [checklistError, setChecklistError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [copied, setCopied] = useState(false);

  const fetchChecklist = useCallback(async (): Promise<GettingStartedStep[]> => {
    const [bundle, onboarding, kb] = await Promise.all([
      loadDashboardBundle(user.uid),
      getOnboardingState(user.uid, user),
      getStructuredKnowledgeBase(user.uid),
    ]);
    const profile = computeOnboardingCompleteness(
      onboarding?.answers ?? DEFAULT_ONBOARDING_ANSWERS,
      kb,
    );
    return buildGettingStartedChecklist({
      knowledgeReady: !bundle.knowledgeEmpty && profile.isEssentialsComplete,
      missingProfileDetails: profile.missingEssentials,
      googleConnected: Boolean(workspaceToken),
      googleCanSend: workspaceCanSend,
      leadsTotal: bundle.leads.total,
      campaignsTotal: bundle.campaignTotals?.total ?? bundle.campaigns.length,
      draftsTotal: bundle.emails.generated,
      sentTotal: bundle.emails.sent,
    }).steps;
  }, [user, workspaceToken, workspaceCanSend]);

  const loadChecklist = useCallback(async () => {
    setReloading(true);
    setChecklistError(null);
    try {
      setSteps(await fetchChecklist());
    } catch (err) {
      // The checklist is only shown when it was read from real state; a
      // failed load says so instead of guessing which steps are done.
      setSteps(null);
      setChecklistError(errorMessage(err));
    } finally {
      setReloading(false);
    }
  }, [fetchChecklist]);

  useEffect(() => {
    let active = true;
    fetchChecklist().then(
      (next) => {
        if (active) setSteps(next);
      },
      (err) => {
        if (!active) return;
        setSteps(null);
        setChecklistError(errorMessage(err));
      },
    );
    return () => {
      active = false;
    };
  }, [fetchChecklist]);

  const topics = useMemo(() => searchHelpTopics(query), [query]);
  const doneCount = steps?.filter((step) => step.done).length ?? 0;

  const copySupportEmail = async () => {
    const ok = await copyTextToClipboard(SUPPORT_EMAIL);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
      toast.success("Support email copied", SUPPORT_EMAIL);
    } else {
      toast.error("Copy failed", `Select and copy it manually: ${SUPPORT_EMAIL}`);
    }
  };

  return (
    <main className="page">
      <WorkspaceHeader
        eyebrow="Setup"
        title="Help"
        summary="How Knowrevo works, where you are in setup, and how to reach a human when something is wrong."
        primary={
          <a className="btn btn-primary" href={`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent("Knowrevo support")}`}>
            <Mail size={14} aria-hidden="true" />
            Email support
          </a>
        }
      />

      <div className="stack">
        <Card
          title="Getting started"
          sub={
            steps
              ? `${doneCount} of ${steps.length} complete — read from your workspace, not a saved flag.`
              : "Your setup progress, read from your workspace."
          }
        >
          {checklistError ? (
            <ErrorBanner onRetry={() => void loadChecklist()} retrying={reloading}>
              Your setup progress could not be loaded, so nothing here is guessed: {checklistError}
            </ErrorBanner>
          ) : !steps ? (
            <LoadingState label="Loading your setup progress…" lines={3} />
          ) : (
            <ol className="db-setup-list">
              {steps.map((step, index) => (
                <li key={step.id}>
                  <Link className="db-setup-step" href={step.href} data-done={step.done}>
                    <span className="db-setup-index" aria-hidden="true">
                      {step.done ? <Check size={12} /> : index + 1}
                    </span>
                    <span className="db-setup-copy">
                      <span className="db-setup-title">{step.title}</span>
                      <span className="db-setup-hint">{step.hint}</span>
                    </span>
                    <span className="db-setup-state">{step.done ? "Done" : "Start"}</span>
                  </Link>
                </li>
              ))}
            </ol>
          )}
        </Card>

        <div className="row" style={{ gap: 8, alignItems: "center" }}>
          <Search size={15} aria-hidden="true" />
          <input
            className="input"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search help — try “held”, “cannot send”, or “follow-ups”"
            aria-label="Search help topics"
          />
        </div>

        {topics.length === 0 ? (
          <EmptyState
            title="No help topic matches that search"
            actions={
              <button type="button" className="btn btn-sm" onClick={() => setQuery("")}>
                Show all topics
              </button>
            }
          >
            Try fewer words, or email support below with what you were trying to do.
          </EmptyState>
        ) : (
          topics.map((topic) => (
            <Card key={topic.id} id={`help-${topic.id}`} title={topic.title} sub={topic.summary}>
              <div className="stack" style={{ gap: 8 }}>
                {topic.details.map((line) => (
                  <p key={line} style={{ margin: 0, fontSize: 13.5, lineHeight: 1.55 }}>
                    {line}
                  </p>
                ))}
                {topic.href && topic.hrefLabel && (
                  <div>
                    <Link className="btn btn-sm" href={topic.href}>
                      {topic.hrefLabel}
                      <ArrowRight size={13} aria-hidden="true" />
                    </Link>
                  </div>
                )}
              </div>
            </Card>
          ))
        )}

        <Card title="Still stuck? Contact support" sub="A human reads this inbox.">
          <div className="stack" style={{ gap: 10 }}>
            <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.55 }}>
              Email{" "}
              <a href={`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent("Knowrevo support")}`}>
                {SUPPORT_EMAIL}
              </a>{" "}
              with what you were doing, what you expected, and the exact error message if there was
              one. Never send passwords, API keys, or authenticator codes — support will never ask
              for them.
            </p>
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <a
                className="btn btn-sm btn-primary"
                href={`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent("Knowrevo support")}`}
              >
                <Mail size={13} aria-hidden="true" />
                Email {SUPPORT_EMAIL}
              </a>
              <button type="button" className="btn btn-sm" onClick={() => void copySupportEmail()}>
                {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                {copied ? "Copied" : "Copy support email"}
              </button>
              <Link className="btn btn-sm btn-ghost" href="/onboarding">
                Re-run onboarding
              </Link>
            </div>
            <Banner tone="info">
              Reporting a sending problem? Include the time shown in Sent emails and the
              prospect&apos;s email domain so the send can be traced. Delivered emails are never
              resent while a problem is investigated.
            </Banner>
          </div>
        </Card>
      </div>
    </main>
  );
}
