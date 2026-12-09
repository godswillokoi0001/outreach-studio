"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, ArrowUpRight, CalendarClock, Check, Clock, RotateCcw, Trash2 } from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { Badge, Banner, Card, EmptyState, ErrorBanner, Stat } from "@/components/ui";
import { CountUp } from "@/components/motion/CountUp";
import { ClearActivityModal } from "@/components/ClearActivityModal";
import { errorMessage } from "@/lib/client";
import {
  computeOnboardingCompleteness,
  DEFAULT_ONBOARDING_ANSWERS,
  type OnboardingState,
  type StructuredKnowledgeBase,
} from "@/lib/onboarding";
import { getOnboardingState, getStructuredKnowledgeBase, loadDashboardBundle } from "@/lib/store";
import { processDueScheduledSends } from "@/lib/pipeline-client";
import { label, statusTone } from "@/lib/format";
import { formatInTimeZone } from "@/lib/send-timing";

type DashboardData = Awaited<ReturnType<typeof loadDashboardBundle>>;

/**
 * Consecutive identical log rows (six "reply deleted" in a row) read as one
 * line with a count, not six identical lines.
 */
function collapseActivity(rows: { action: string; created_at: string }[]) {
  const out: { action: string; created_at: string; count: number }[] = [];
  for (const row of rows) {
    const previous = out[out.length - 1];
    if (previous && previous.action === row.action) {
      previous.count += 1;
      continue;
    }
    out.push({ ...row, count: 1 });
  }
  return out.slice(0, 8);
}

/** "reply_deleted" reads as "Reply deleted", not lower case log text. */
function activityLabel(action: string): string {
  const text = action.replace(/_/g, " ").trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

export default function DashboardPage() {
  const { user, workspaceToken, reconnectWorkspace } = useAuth();
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [clearActivityOpen, setClearActivityOpen] = useState(false);
  // Wall clock for "due now" labels; read after paint so render stays pure.
  const [nowMs, setNowMs] = useState<number | null>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setNowMs(Date.now()));
    return () => cancelAnimationFrame(frame);
  }, []);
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

  const lastDueFlushAt = useRef(0);
  useEffect(() => {
    if (loading || !data || data.dueScheduledCount < 1 || document.visibilityState !== "visible") return;
    const now = Date.now();
    if (now - lastDueFlushAt.current < 90_000) return;
    lastDueFlushAt.current = now;
    void processDueScheduledSends(user.uid, { limit: 8 }).then(() => void loadData()).catch((err) => setError(errorMessage(err)));
  }, [data, loading, loadData, user.uid]);

  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const firstName = (user.displayName || user.email || "there").split(/[\s@]/)[0];

  const derived = useMemo(() => {
    if (!data) return null;
    const pending = data.emails.pending;
    const queued = data.leads.byStatus.queued_research ?? 0;
    const replyRate = data.emails.sent
      ? Math.round((data.replies.total / data.emails.sent) * 1000) / 10
      : 0;
    const today = new Date().toISOString().slice(0, 10);
    const openedMessages = new Set(data.opens.map((event) => event.message_id)).size;
    const opensToday = data.opens.filter((event) => event.opened_at.slice(0, 10) === today).length;
    const openRate = data.emails.sent
      ? Math.round((openedMessages / data.emails.sent) * 1000) / 10
      : 0;
    const sendsMap = new Map(data.sends.map((entry) => [entry.day, entry.c]));
    const days = Array.from({ length: 14 }).map((_, index) => {
      const date = new Date();
      date.setDate(date.getDate() - (13 - index));
      const key = date.toISOString().slice(0, 10);
      return { key, short: key.slice(8), count: sendsMap.get(key) ?? 0 };
    });
    const maxSend = Math.max(1, ...days.map((day) => day.count));

    const funnel = [
      { label: "Prospects", value: data.leads.total, final: false },
      { label: "Researched", value: data.leads.researched, final: false },
      { label: "Qualified", value: data.leads.qualified, final: false },
      { label: "Drafted", value: data.emails.generated, final: false },
      { label: "Sent", value: data.emails.sent, final: false },
      { label: "Replied", value: data.replies.total, final: true },
    ];
    const funnelMax = Math.max(1, ...funnel.map((stage) => stage.value));

    const focus = pending
      ? { href: "/review", label: `Review ${pending} email${pending === 1 ? "" : "s"}` }
      : !workspaceToken
        ? null
        : data.knowledgeEmpty
          ? { href: "/knowledge", label: "Add your business knowledge" }
          : data.leads.total === 0
            ? { href: "/sheets", label: "Import your first prospects" }
            : data.followupsDue > 0
              ? { href: "/followups", label: `Prepare ${data.followupsDue} follow-up${data.followupsDue === 1 ? "" : "s"}` }
              : queued > 0
                ? { href: "/research", label: `Research ${queued} prospect${queued === 1 ? "" : "s"}` }
                : { href: "/campaigns", label: "Plan your next campaign" };

    const summary = data.leads.total === 0 && data.campaigns.length === 0
      ? "Your workspace is ready. Add your business knowledge, then bring in your first prospects — we'll take it from there."
      : pending > 0
        ? `${pending} draft${pending === 1 ? " is" : "s are"} waiting for a quick look, and ${data.followupsDue} follow-up${data.followupsDue === 1 ? " is" : "s are"} due.`
        : data.replies.positive > 0
          ? `${data.replies.positive} interested prospect${data.replies.positive === 1 ? "" : "s"} replied — that's the part of this job worth doing.`
          : `${data.leads.qualified} qualified prospect${data.leads.qualified === 1 ? "" : "s"} in play and ${data.emails.sent} email${data.emails.sent === 1 ? "" : "s"} sent. Everything else is moving on its own.`;

    const setup = [
      {
        href: "/knowledge",
        title: "Business knowledge",
        hint: data.knowledgeEmpty ? "Tell Knowrevo who you are" : "In place",
        done: !data.knowledgeEmpty,
      },
      {
        href: "/sheets",
        title: "Prospects",
        hint: data.leads.total ? `${data.leads.total} imported` : "Import a sheet",
        done: data.leads.total > 0,
      },
      {
        href: "/campaigns",
        title: "Campaign",
        hint: data.campaigns.length ? `${data.campaigns.length} created` : "Plan your outreach",
        done: data.campaigns.length > 0,
      },
      {
        href: "/integrations",
        title: "Google connection",
        hint: workspaceToken ? "Gmail + Sheets linked" : "Grant access to send",
        done: Boolean(workspaceToken),
      },
    ];

    const needs = [
      {
        href: "/review",
        title: "Emails to review",
        hint: pending ? "Drafts are waiting for your approval." : "New drafts will appear here.",
        count: pending,
        tone: pending ? "warn" : "muted",
      },
      {
        href: "/conversations",
        title: "Replies",
        hint: data.replies.positive
          ? `${data.replies.positive} interested — answer while it is warm.`
          : "Synced from Gmail and classified.",
        count: data.replies.total,
        tone: data.replies.positive ? "active" : "muted",
      },
      {
        href: "/followups",
        title: "Follow-ups due",
        hint: "Sequences stop automatically when someone replies.",
        count: data.followupsDue,
        tone: data.followupsDue ? "warn" : "muted",
      },
      {
        href: "/research",
        title: "Waiting for research",
        hint: "Each prospect is checked against their real website.",
        count: queued,
        tone: queued ? "active" : "muted",
      },
    ];

    return {
      pending,
      queued,
      replyRate,
      openRate,
      opensToday,
      openedMessages,
      days,
      sentToday: days[days.length - 1]?.count ?? 0,
      maxSend,
      funnel,
      funnelMax,
      focus,
      summary,
      setup,
      setupDone: setup.filter((step) => step.done).length,
      needs,
      freshAccount: data.leads.total === 0 && data.campaigns.length === 0,
      incompleteSetup: setup.some((step) => !step.done),
    };
  }, [data, workspaceToken]);

  const profileCompleteness = useMemo(() => {
    return computeOnboardingCompleteness(
      onboardingState?.answers ?? DEFAULT_ONBOARDING_ANSWERS,
      structuredKb,
    );
  }, [onboardingState, structuredKb]);

  const todayLabel = new Date().toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
  });

  return (
    <main className="page">
      {error && <ErrorBanner onRetry={() => void loadData()}>{error}</ErrorBanner>}

      {loading && !data && (
        <div className="wk" aria-busy="true" aria-label="Loading your workspace">
          <header className="wk-head">
            <div className="wk-head-main" style={{ maxWidth: 620 }}>
              <div className="skeleton" style={{ height: 10, width: 82 }} />
              <div className="skeleton" style={{ height: 30, width: "58%", marginTop: 14 }} />
              <div className="skeleton" style={{ height: 12, width: "94%", marginTop: 14 }} />
              <div className="skeleton" style={{ height: 12, width: "66%", marginTop: 7 }} />
              <div className="row" style={{ marginTop: 20 }}>
                <div className="skeleton" style={{ height: 36, width: 152 }} />
                <div className="skeleton" style={{ height: 36, width: 126 }} />
              </div>
            </div>
          </header>

          <div className="section-head">
            <div className="skeleton" style={{ height: 10, width: 96 }} />
          </div>

          <section className="dash-kpis">
            {[0, 1, 2, 3].map((index) => (
              <div className="dash-kpi" key={index}>
                <div className="skeleton" style={{ height: 10, width: 78 }} />
                <div className="skeleton" style={{ height: 30, width: 86, marginTop: 12 }} />
                <div className="skeleton" style={{ height: 10, width: "72%", marginTop: 12 }} />
              </div>
            ))}
          </section>

          <div className="dash-split">
            {[0, 1].map((index) => (
              <div className="card" key={index}>
                <div className="skeleton" style={{ height: 12, width: 148 }} />
                <div className="skeleton" style={{ height: 10, width: 210, marginTop: 8 }} />
                <div className="stack" style={{ gap: 14, marginTop: 22 }}>
                  {[0, 1, 2, 3].map((row) => (
                    <div className="skeleton" key={row} style={{ height: 34 }} />
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {data && derived && (
        <div className="wk">
          <header className="wk-head rise">
            <div>
              <div className="page-eyebrow">Workspace</div>
              <h1 className="wk-title">
                {greeting}, {firstName}.
              </h1>
              <p className="wk-summary">{derived.summary}</p>

              <div className="wk-actions">
                {!workspaceToken ? (
                  <button className="btn btn-primary" onClick={() => void reconnectWorkspace()} type="button">
                    Connect Google
                    <ArrowRight size={14} />
                  </button>
                ) : derived.focus ? (
                  <Link className="btn btn-primary" href={derived.focus.href}>
                    {derived.focus.label}
                    <ArrowRight size={14} />
                  </Link>
                ) : null}
                <Link className="btn" href="/campaigns">
                  New campaign
                </Link>
              </div>

              {data.nextScheduledAt ? (
                <div
                  className="tiny"
                  style={{ display: "flex", gap: 8, alignItems: "flex-start", marginTop: 12, maxWidth: 640, color: "var(--ink-2)" }}
                >
                  <CalendarClock size={13} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>
                    Next scheduled send: <strong>{formatInTimeZone(data.nextScheduledAt, data.userTimeZone)}</strong>{" "}
                    {nowMs !== null && new Date(data.nextScheduledAt).getTime() <= nowMs
                      ? "· due now — the scheduler sends it on the next tick."
                      : "your time, landing in each prospect's local morning."}
                    {data.dueScheduledCount > 0 && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ marginLeft: 10 }}
                        onClick={() => {
                          lastDueFlushAt.current = Date.now();
                          void processDueScheduledSends(user.uid, { limit: 8 }).then((result) => {
                            if (!result.ok && (result.blockedReason || result.skippedReason)) setError(result.blockedReason || result.skippedReason);
                            void loadData();
                          }).catch((err) => setError(errorMessage(err)));
                        }}
                      >
                        Send Due Now ({data.dueScheduledCount})
                      </button>
                    )}
                  </span>
                </div>
              ) : data.sendWindow.leadCount > 0 ? (
                <div
                  className="tiny"
                  style={{ display: "flex", gap: 8, alignItems: "flex-start", marginTop: 12, maxWidth: 640, color: "var(--ink-2)" }}
                >
                  <Clock size={13} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>
                    <strong>{data.sendWindow.headline}</strong>
                    {data.sendWindow.detail ? ` ${data.sendWindow.detail}` : ""}
                  </span>
                </div>
              ) : null}

              {data.bestTime ? (
                <div className="tiny muted" style={{ marginTop: 6, maxWidth: 640 }}>
                  {data.bestTime.sentence}
                </div>
              ) : null}
            </div>

            <div className="wk-date">
              <strong>{todayLabel}</strong>
              {data.emails.sent} sent · {data.replies.total} replies all time · Profile {profileCompleteness.score}%
            </div>
          </header>

          {derived.incompleteSetup && (
            <section className="card setup-card" aria-labelledby="setup-title">
              <div className="setup-card-head">
                <div>
                  <div className="page-eyebrow">Get started</div>
                  <h2 id="setup-title" className="setup-title">
                    {derived.freshAccount ? "Four steps to your first send" : "Finish your workspace setup"}
                  </h2>
                  <p className="setup-sub">
                    {derived.freshAccount
                      ? "Your workspace is empty and ready. Do these four things once, and every prospect then moves through research, review and sending."
                      : `${derived.setupDone} of 4 complete. Finish the rest so new prospects move through the pipeline on their own.`}
                  </p>
                  {!profileCompleteness.isEssentialsComplete && (
                    <p className="setup-sub setup-warning">
                      {profileCompleteness.missingEssentials.length} essential profile detail
                      {profileCompleteness.missingEssentials.length === 1 ? " is" : "s are"} missing:{" "}
                      {profileCompleteness.missingEssentials.join(", ")}.{" "}
                      <Link href="/onboarding" className="setup-inline-link">
                        Add them
                      </Link>
                    </p>
                  )}
                </div>
                <span className="setup-count num" aria-label={`${derived.setupDone} of 4 steps complete`}>
                  {derived.setupDone}
                  <span>/4</span>
                </span>
              </div>
              <div className="progress-track" data-determinate="true" aria-hidden="true">
                <span style={{ width: `${(derived.setupDone / 4) * 100}%` }} />
              </div>
              <ol className="setup-list">
                {derived.setup.map((step, index) => (
                  <li key={step.href}>
                    <Link className="setup-step" href={step.href} data-done={step.done}>
                      <span className="setup-step-index" aria-hidden="true">
                        {step.done ? <Check size={12} /> : index + 1}
                      </span>
                      <span className="setup-step-copy">
                        <span className="setup-step-title">{step.title}</span>
                        <span className="setup-step-hint">{step.hint}</span>
                      </span>
                      <span className="setup-step-state">{step.done ? "Done" : "Start"}</span>
                      <ArrowRight size={14} className="setup-step-arrow" aria-hidden="true" />
                    </Link>
                  </li>
                ))}
              </ol>
            </section>
          )}

          {data.followupsDue > 0 && (
            <Banner tone="warn">
              <div className="row dash-notice" style={{ justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                <div className="dash-notice-copy">
                  <Link href="/followups" className="dash-notice-title">
                    {data.followupsDue} follow-up{data.followupsDue === 1 ? "" : "s"} due today
                  </Link>
                  <div className="tiny">
                    No reply yet, so these are ready for the next touch. A reply stops the sequence on its own.
                  </div>
                </div>
                <Link href="/followups" className="btn btn-primary btn-sm">
                  Open follow-ups
                  <ArrowRight size={13} />
                </Link>
              </div>
            </Banner>
          )}

          {!derived.freshAccount && (
            <>
          <div className="section-head">
            <span className="section-eyebrow">Performance</span>
            <span className="section-note">All time, unless the card says otherwise</span>
          </div>

          <section className="dash-kpis rise" aria-label="Workspace overview">
            <article className="dash-kpi">
              <div className="dash-kpi-label">
                <span>Emails sent</span>
                <span className="dash-kpi-period">All time</span>
              </div>
              <div className="dash-kpi-value">
                <CountUp value={data.emails.sent} />
              </div>
              <div className="dash-kpi-note">
                {derived.sentToday} today · cap {data.settings.daily_limit ?? 200}/day
              </div>
            </article>
            <article className="dash-kpi">
              <div className="dash-kpi-label">
                <span>Open rate</span>
                <span className="dash-kpi-period">All time</span>
              </div>
              <div className="dash-kpi-value">
                <CountUp
                  value={derived.openRate}
                  suffix="%"
                  decimals={derived.openRate % 1 === 0 ? 0 : 1}
                />
              </div>
              <div className="dash-kpi-note">
                {derived.openedMessages} of {data.emails.sent} emails opened
              </div>
            </article>
            <article className="dash-kpi">
              <div className="dash-kpi-label">
                <span>Replies</span>
                <span className="dash-kpi-period">All time</span>
              </div>
              <div className="dash-kpi-value">
                <CountUp value={data.replies.total} />
              </div>
              <div className="dash-kpi-note">
                {data.replies.positive} positive · {derived.replyRate}% reply rate
              </div>
            </article>
            <article className="dash-kpi">
              <div className="dash-kpi-label">
                <span>Active follow-ups</span>
                <span className="dash-kpi-period">Live</span>
              </div>
              <div className="dash-kpi-value">
                <CountUp value={data.followupsDue} />
              </div>
              <div className="dash-kpi-note">Sequences running automatically</div>
            </article>
          </section>
            </>
          )}

          {!derived.freshAccount && (
            <>
          <div className="section-head">
            <span className="section-eyebrow">Today&rsquo;s work</span>
            <span className="section-note">Queue, sends and pipeline</span>
          </div>

          <div className="dash-split rise rise-1">
            <Card
              title="Today's outreach queue"
              sub="Where your attention moves the number"
              actions={
                <Link className="btn btn-sm btn-ghost" href="/review">
                  Open review
                </Link>
              }
            >
              <div className="wk-rows">
                {derived.needs.map((need) => (
                  <Link key={need.href} className="wk-row" href={need.href}>
                    <div style={{ minWidth: 0 }}>
                      <div className="wk-row-title">
                        <span className="wk-dot" data-tone={need.tone} />
                        {need.title}
                      </div>
                      <div className="wk-row-hint">{need.hint}</div>
                    </div>
                    <div className="wk-row-end">
                      <span className="wk-count" data-zero={need.count ? undefined : "true"}>
                        {need.count || "—"}
                      </span>
                      <ArrowRight size={14} className="wk-arrow" aria-hidden="true" />
                    </div>
                  </Link>
                ))}
              </div>
            </Card>

            <Card
              title="Live activity"
              sub="Opened, replied, researched and sent"
              actions={
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setClearActivityOpen(true)}
                  title="Clear activity log entries"
                >
                  <Trash2 size={12} aria-hidden="true" />
                  Clear
                </button>
              }
            >
              {data.activity.length === 0 ? (
                <EmptyState
                  title="No activity yet"
                  actions={
                    <Link className="btn btn-sm" href="/sheets">
                      Import prospects
                    </Link>
                  }
                >
                  Imports, research, approvals and sends are logged here as you work, so this fills itself in.
                </EmptyState>
              ) : (
                <ul className="wk-feed">
                  {collapseActivity(data.activity).map((item, index) => (
                    <li key={`${item.created_at}-${index}`}>
                      <span className="wk-feed-time">
                        {new Date(item.created_at).toLocaleString(undefined, {
                          day: "2-digit",
                          month: "short",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                      <span className="wk-feed-text">
                        {activityLabel(item.action)}
                        {item.count > 1 ? ` ×${item.count}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>

            </>
          )}

          <Card
            title="Campaigns"
            sub="Live status of your outreach"
            actions={
              <Link className="btn btn-sm btn-ghost" href="/campaigns">
                Manage
              </Link>
            }
          >
            {data.campaigns.length === 0 ? (
              <EmptyState
                title="No campaigns yet"
                actions={
                  <Link className="btn btn-sm" href="/campaigns">
                    Open campaigns
                  </Link>
                }
              >
                A campaign is one group of prospects with one goal. Nothing is running yet, so plan the first one to
                see it here.
              </EmptyState>
            ) : (
              <>
              <div className="mobile-only stack" style={{ gap: 10 }}>
                {data.campaigns.map((campaign) => (
                  <Link
                    key={campaign.id}
                    href="/campaigns"
                    className="m-row"
                    style={{ borderRadius: 10, border: "1px solid var(--line)" }}
                  >
                    <span className="m-row-main">
                      <span className="m-row-line">
                        <span className="m-row-title">{campaign.name}</span>
                        <span className="m-row-side">
                          <Badge tone={statusTone(campaign.status)}>{label(campaign.status)}</Badge>
                        </span>
                      </span>
                      <span className="tiny muted">
                        {campaign.leads} leads · {campaign.sent} sent · {campaign.pending} waiting ·{" "}
                        {campaign.replies} replies
                      </span>
                    </span>
                  </Link>
                ))}
              </div>
              <div className="table-wrap desktop-only">
                <table>
                  <thead>
                    <tr>
                      <th>Campaign</th>
                      <th>Status</th>
                      <th className="num">Leads</th>
                      <th className="num">Sent</th>
                      <th className="num">Waiting</th>
                      <th className="num">Replies</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.campaigns.map((campaign) => (
                      <tr key={campaign.id}>
                        <td className="strong">{campaign.name}</td>
                        <td>
                          <Badge tone={statusTone(campaign.status)}>{label(campaign.status)}</Badge>
                        </td>
                        <td className="num">{campaign.leads}</td>
                        <td className="num">{campaign.sent}</td>
                        <td className="num">{campaign.pending}</td>
                        <td className="num">{campaign.replies}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              </>
            )}
          </Card>

          <div className="wk-split">
            <Card
              title="Sending activity"
              sub="Confirmed Gmail sends, last 14 days"
              actions={
                <Link className="btn btn-sm btn-ghost" href="/analytics">
                  Analytics
                  <ArrowUpRight size={12} />
                </Link>
              }
            >
              {data.sends.length === 0 ? (
                <EmptyState
                  title="Nothing sent yet"
                  actions={
                    <Link className="btn btn-sm" href="/review">
                      Review emails
                    </Link>
                  }
                >
                  Gmail confirms each send. Approve an email first and it appears in this chart.
                </EmptyState>
              ) : (
                <>
                  <div className="wk-chart" aria-hidden="true">
                    {derived.days.map((day) => (
                      <div key={day.key} className="wk-chart-col" title={`${day.key}: ${day.count} sent`}>
                        <div
                          className="wk-chart-bar"
                          style={{ height: `${Math.max(4, (day.count / derived.maxSend) * 72)}px` }}
                        />
                        <span className="wk-chart-day">{day.short}</span>
                      </div>
                    ))}
                  </div>
                  <div className="grid grid-3" style={{ marginTop: 16 }}>
                    <Stat
                      label="Sent"
                      value={data.emails.sent}
                      note={data.emails.failed ? `${data.emails.failed} failed` : "No failures"}
                    />
                    <Stat label="Replies" value={data.replies.total} note={`${data.replies.positive} positive`} />
                    <Stat label="Reply rate" value={`${derived.replyRate}%`} note="All time" accent />
                  </div>
                </>
              )}
            </Card>

            <Card
              title="Pipeline"
              sub="Where everyone stands right now"
              actions={
                <Link className="btn btn-sm btn-ghost" href="/leads">
                  All leads
                </Link>
              }
            >
              <div className="wk-bars">
                {derived.funnel.map((stage) => (
                  <div key={stage.label} className="wk-bar-row">
                    <span className="wk-bar-label">{stage.label}</span>
                    <span className="wk-bar-track">
                      <span
                        className="wk-bar-fill"
                        data-final={stage.final ? "true" : undefined}
                        style={{ width: `${Math.max(2, (stage.value / derived.funnelMax) * 100)}%` }}
                      />
                    </span>
                    <span className="wk-bar-value">{stage.value}</span>
                  </div>
                ))}
              </div>
              <p className="wk-foot-note">
                {data.leads.total
                  ? `${Math.round((data.leads.researched / Math.max(1, data.leads.total)) * 100)}% of prospects have research evidence stored.`
                  : "Import prospects and the pipeline fills itself in."}
              </p>
            </Card>
          </div>

          <ClearActivityModal
            open={clearActivityOpen}
            onClose={() => setClearActivityOpen(false)}
            uid={user.uid}
            onCleared={loadData}
          />
        </div>
      )}

      {!loading && !data && (
        <div className="stack" style={{ marginTop: 18 }}>
          <EmptyState
            title="This screen could not load"
            actions={
              <>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => void loadData()}
                >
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
        </div>
      )}
    </main>
  );
}
