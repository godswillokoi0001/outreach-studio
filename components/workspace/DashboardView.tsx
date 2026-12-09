"use client";

import Link from "next/link";
import { useMemo } from "react";
import {
  ArrowRight,
  BarChart3,
  BookOpen,
  CalendarClock,
  Check,
  CheckSquare,
  Clock,
  FileSpreadsheet,
  Flag,
  MessageSquare,
  Plug,
  Search,
  Settings,
  Trash2,
  TrendingUp,
  Users,
} from "lucide-react";
import { EmptyState } from "@/components/ui";
import { CountUp } from "@/components/motion/CountUp";
import { label, statusTone } from "@/lib/format";
import { formatInTimeZone } from "@/lib/send-timing";
import type * as StoreModule from "@/lib/store";

export type DashboardBundle = Awaited<ReturnType<typeof StoreModule.loadDashboardBundle>>;

function relativeDay(iso: string): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return iso;
  const mins = Math.max(0, Math.round((Date.now() - then) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/**
 * The Overview screen: what the operation is doing right now, what needs a
 * decision, and what happens next. One hero, one attention row, one metric
 * ribbon, then performance and pipeline — not a wall of cards.
 */
export function DashboardView({
  data,
  displayName,
  workspaceConnected,
  profileScore,
  onConnectGoogle,
  onSendDue,
  onClearActivity,
}: {
  data: DashboardBundle;
  displayName: string;
  workspaceConnected: boolean;
  profileScore: number;
  onConnectGoogle: () => void;
  onSendDue: () => void;
  onClearActivity: () => void;
}) {
  const derived = useMemo(() => {
    const pending = data.emails.pending;
    const queued = data.leads.byStatus.queued_research ?? 0;
    const sent = data.emails.sent;
    const openedMessages = new Set(data.opens.map((event) => event.message_id)).size;
    const replyRate = sent ? Math.round((data.replies.total / sent) * 1000) / 10 : 0;
    const openRate = sent ? Math.round((openedMessages / sent) * 1000) / 10 : 0;
    const today = new Date().toISOString().slice(0, 10);
    const sendsMap = new Map(data.sends.map((entry) => [entry.day, entry.c]));
    const days = Array.from({ length: 14 }).map((_, index) => {
      const date = new Date();
      date.setDate(date.getDate() - (13 - index));
      const key = date.toISOString().slice(0, 10);
      return { key, short: key.slice(8), count: sendsMap.get(key) ?? 0 };
    });
    const maxSend = Math.max(1, ...days.map((day) => day.count));
    const sentToday = days[days.length - 1]?.count ?? 0;
    const dailyLimit = data.settings.daily_limit || 200;

    const funnel = [
      { label: "Prospects", value: data.leads.total, final: false },
      { label: "Researched", value: data.leads.researched, final: false },
      { label: "Qualified", value: data.leads.qualified, final: false },
      { label: "Drafted", value: data.emails.generated, final: false },
      { label: "Sent", value: sent, final: false },
      { label: "Replied", value: data.replies.total, final: true },
    ];
    const funnelMax = Math.max(1, ...funnel.map((stage) => stage.value));

    const focus = pending
      ? { href: "/review", label: `Review ${pending} email${pending === 1 ? "" : "s"}` }
      : data.knowledgeEmpty
        ? { href: "/knowledge", label: "Add your business knowledge" }
        : data.leads.total === 0
          ? { href: "/leads", label: "Bring in your first prospects" }
          : data.followupsDue > 0
            ? { href: "/follow-ups", label: `Prepare ${data.followupsDue} follow-up${data.followupsDue === 1 ? "" : "s"}` }
            : queued > 0
              ? { href: "/research", label: `Research ${queued} prospect${queued === 1 ? "" : "s"}` }
              : { href: "/campaigns", label: "Plan your next campaign" };

    const freshAccount = data.leads.total === 0 && data.campaigns.length === 0;
    const summary = freshAccount
      ? "Your workspace is ready. Add what you sell, bring in prospects, and Knowrevo researches, writes and tracks the outreach."
      : pending > 0
        ? `${pending} draft${pending === 1 ? " is" : "s are"} waiting for approval, and ${data.followupsDue} follow-up${data.followupsDue === 1 ? " is" : "s are"} due today.`
        : data.replies.positive > 0
          ? `${data.replies.positive} interested prospect${data.replies.positive === 1 ? "" : "s"} replied. Answer while the thread is warm.`
          : `${data.leads.qualified} qualified prospect${data.leads.qualified === 1 ? "" : "s"} in play and ${sent} email${sent === 1 ? "" : "s"} sent. Nothing is blocked.`;

    const attention = [
      {
        href: "/review",
        label: "To approve",
        value: pending,
        hint: pending ? "Drafts held until you approve" : "Nothing waiting",
        icon: CheckSquare,
      },
      {
        href: "/conversations",
        label: "Replies",
        value: data.replies.total,
        hint: data.replies.positive ? `${data.replies.positive} interested` : "Synced from Gmail",
        icon: MessageSquare,
      },
      {
        href: "/follow-ups",
        label: "Follow-ups due",
        value: data.followupsDue,
        hint: data.followupsDue ? "Next touch is ready" : "Sequences on schedule",
        icon: Clock,
      },
      {
        href: "/research",
        label: "Awaiting research",
        value: queued,
        hint: queued ? "Queued for evidence" : "Research queue clear",
        icon: Search,
      },
    ];

    const setup = [
      {
        href: "/knowledge",
        title: "Business knowledge",
        hint: data.knowledgeEmpty ? "Tell Knowrevo who you are" : "In place",
        done: !data.knowledgeEmpty,
      },
      {
        href: "/leads",
        title: "Prospects",
        hint: data.leads.total ? `${data.leads.total} imported` : "Import a sheet or add one",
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
        hint: workspaceConnected ? "Gmail + Sheets linked" : "Grant access to send",
        done: workspaceConnected,
      },
      {
        href: "/settings",
        title: "Sending profile",
        hint: profileScore >= 100 ? "Complete" : `${profileScore}% complete`,
        done: profileScore >= 100,
      },
    ];

    return {
      pending,
      queued,
      sentToday,
      dailyLimit,
      openRate,
      replyRate,
      openedMessages,
      days,
      maxSend,
      funnel,
      funnelMax,
      focus,
      summary,
      attention,
      setup,
      freshAccount,
      today,
    };
  }, [data, workspaceConnected, profileScore]);

  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const firstName = (displayName || "there").split(/[\s@]/)[0];
  const todayLabel = new Date().toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
  });
  const quotaPct = Math.min(100, Math.round((derived.sentToday / derived.dailyLimit) * 100));

  return (
    <main className="page">
      <div className="db">
        <section className="db-hero" aria-label="Workspace summary">
          <div className="db-hero-copy">
            <div className="db-hero-eyebrow">
              <span>{todayLabel}</span>
              <span aria-hidden="true">·</span>
              <span>{data.campaigns.length} campaign{data.campaigns.length === 1 ? "" : "s"} live</span>
            </div>
            <h1>
              {greeting}, {firstName}.
            </h1>
            <p>{derived.summary}</p>

            <div className="db-hero-actions">
              {!workspaceConnected ? (
                <button type="button" className="btn btn-primary" onClick={onConnectGoogle}>
                  <Plug size={14} aria-hidden="true" />
                  Connect Google
                </button>
              ) : (
                <Link className="btn btn-primary" href={derived.focus.href}>
                  {derived.focus.label}
                  <ArrowRight size={14} aria-hidden="true" />
                </Link>
              )}
              <Link className="btn" href="/campaigns">
                <Flag size={14} aria-hidden="true" />
                Campaigns
              </Link>
              <Link className="btn" href="/analytics">
                <BarChart3 size={14} aria-hidden="true" />
                Analytics
              </Link>
            </div>

            {data.nextScheduledAt ? (
              <div className="db-hero-note">
                <CalendarClock size={13} aria-hidden="true" style={{ marginTop: 2, flexShrink: 0 }} />
                <span>
                  Next scheduled send:{" "}
                  <strong>{formatInTimeZone(data.nextScheduledAt, data.userTimeZone)}</strong>
                  {data.dueScheduledCount > 0 ? (
                    <>
                      {" "}
                      — {data.dueScheduledCount} due now.{" "}
                      <button
                        type="button"
                        className="db-side-link"
                        style={{ background: "none", border: 0, padding: 0, cursor: "pointer" }}
                        onClick={onSendDue}
                      >
                        Send due now
                      </button>
                    </>
                  ) : (
                    " in your time zone."
                  )}
                </span>
              </div>
            ) : data.sendWindow.leadCount > 0 ? (
              <div className="db-hero-note">
                <Clock size={13} aria-hidden="true" style={{ marginTop: 2, flexShrink: 0 }} />
                <span>
                  <strong>{data.sendWindow.headline}</strong>
                  {data.sendWindow.detail ? ` ${data.sendWindow.detail}` : ""}
                </span>
              </div>
            ) : null}
          </div>

          <aside className="db-hero-side" aria-label="Today's capacity">
            <div>
              <div className="db-side-label">Today&rsquo;s sending</div>
              <div className="db-side-value">
                {derived.sentToday} of {derived.dailyLimit} emails
              </div>
              <div className="db-quota-track" role="presentation">
                <div className="db-quota-fill" style={{ width: `${Math.max(2, quotaPct)}%` }} />
              </div>
              <div className="db-side-sub">
                {derived.sentToday >= derived.dailyLimit
                  ? "Daily cap reached. Sending resumes tomorrow."
                  : `${derived.dailyLimit - derived.sentToday} sends left today.`}
              </div>
            </div>
            <div style={{ borderTop: "1px solid rgba(255,255,255,0.12)", paddingTop: 12 }}>
              <div className="db-side-row">
                <span className="db-side-status">
                  <span className="db-side-dot" data-on={workspaceConnected ? "true" : "false"} />
                  {workspaceConnected ? "Gmail connected" : "Gmail not connected"}
                </span>
                <Link href="/integrations" className="db-side-link">
                  {workspaceConnected ? "Manage" : "Connect"}
                </Link>
              </div>
              <div className="db-side-row" style={{ marginTop: 8 }}>
                <span className="db-side-status">
                  <span className="db-side-dot" data-on={data.knowledgeEmpty ? "false" : "true"} />
                  {data.knowledgeEmpty ? "No knowledge yet" : "Knowledge ready"}
                </span>
                <Link href="/knowledge" className="db-side-link">
                  Open
                </Link>
              </div>
            </div>
          </aside>
        </section>

        <section className="db-attn" aria-label="Needs your attention">
          {derived.attention.map((item) => {
            const Icon = item.icon;
            const hot = item.value > 0;
            return (
              <Link key={item.href} href={item.href} className="db-attn-tile" data-hot={hot ? "true" : "false"}>
                <span className="db-attn-go" aria-hidden="true">
                  <ArrowRight size={14} />
                </span>
                <span className="db-attn-top">
                  <span className="db-attn-icon">
                    <Icon size={13} />
                  </span>
                  {item.label}
                </span>
                <span className="db-attn-value" data-zero={hot ? undefined : "true"}>
                  <CountUp value={item.value} />
                </span>
                <span className="db-attn-hint">{item.hint}</span>
              </Link>
            );
          })}
        </section>

        <section className="db-metrics" aria-label="Performance">
          <div className="db-metric">
            <div className="db-metric-label">
              <span>Emails sent</span>
              <span>All time</span>
            </div>
            <div className="db-metric-value">
              <CountUp value={data.emails.sent} />
            </div>
            <div className="db-metric-note">
              {derived.sentToday} today · {data.emails.failed} failed
            </div>
          </div>
          <div className="db-metric">
            <div className="db-metric-label">
              <span>Open rate</span>
              <span>All time</span>
            </div>
            <div className="db-metric-value">
              <CountUp value={derived.openRate} suffix="%" decimals={derived.openRate % 1 === 0 ? 0 : 1} />
            </div>
            <div className="db-metric-note">
              {derived.openedMessages} of {data.emails.sent} emails opened
            </div>
          </div>
          <div className="db-metric">
            <div className="db-metric-label">
              <span>Reply rate</span>
              <span>All time</span>
            </div>
            <div className="db-metric-value">
              <CountUp value={derived.replyRate} suffix="%" decimals={derived.replyRate % 1 === 0 ? 0 : 1} />
            </div>
            <div className="db-metric-note">
              {data.replies.total} replies · {data.replies.positive} positive
            </div>
          </div>
          <div className="db-metric">
            <div className="db-metric-label">
              <span>Qualified leads</span>
              <span>Live</span>
            </div>
            <div className="db-metric-value">
              <CountUp value={data.leads.qualified} />
            </div>
            <div className="db-metric-note">of {data.leads.total} prospects in the workspace</div>
          </div>
        </section>

        <div className="db-grid">
          <div className="db-col">
            <section className="db-panel" aria-label="Sending performance">
              <div className="db-panel-head">
                <div>
                  <div className="db-panel-title">Sending performance</div>
                  <div className="db-panel-sub">Confirmed Gmail sends, last 14 days</div>
                </div>
                <Link className="btn btn-sm" href="/analytics">
                  Analytics
                  <TrendingUp size={12} aria-hidden="true" />
                </Link>
              </div>
              <div className="db-panel-body">
                {data.sends.length === 0 ? (
                  <EmptyState
                    title="No sends yet"
                    actions={
                      <Link className="btn btn-sm btn-primary" href="/review">
                        Open review queue
                      </Link>
                    }
                  >
                    Gmail confirms every send, so this chart only shows messages that really left.
                  </EmptyState>
                ) : (
                  <>
                    <div className="db-chart" role="img" aria-label="Emails sent per day over the last 14 days">
                      {derived.days.map((day, index) => (
                        <div
                          key={day.key}
                          className="db-chart-col"
                          data-last={index === derived.days.length - 1 ? "true" : "false"}
                          title={`${day.key}: ${day.count} sent`}
                        >
                          <div
                            className="db-chart-bar"
                            style={{ height: `${Math.max(4, (day.count / derived.maxSend) * 100)}%` }}
                          />
                          <span className="db-chart-day">{index % 2 === 0 ? day.short : ""}</span>
                        </div>
                      ))}
                    </div>
                    <div className="db-chart-legend">
                      <span className="db-chart-key">
                        <span className="db-chart-swatch" /> Today
                      </span>
                      <span className="db-chart-key">
                        <span className="db-chart-swatch" data-muted="true" /> Previous days
                      </span>
                      <span style={{ marginLeft: "auto" }}>
                        Peak {derived.maxSend} · {derived.days.reduce((sum, day) => sum + day.count, 0)} sends
                      </span>
                    </div>
                  </>
                )}
              </div>
              {data.bestTime ? <div className="db-panel-foot">{data.bestTime.sentence}</div> : null}
            </section>

            <section className="db-panel" aria-label="Campaign progress">
              <div className="db-panel-head">
                <div>
                  <div className="db-panel-title">Campaign progress</div>
                  <div className="db-panel-sub">Delivered versus waiting, per campaign</div>
                </div>
                <Link className="btn btn-sm btn-ghost" href="/campaigns">
                  Manage
                  <ArrowRight size={12} aria-hidden="true" />
                </Link>
              </div>
              {data.campaigns.length === 0 ? (
                <div className="db-panel-body">
                  <EmptyState
                    title="No campaigns yet"
                    actions={
                      <Link className="btn btn-sm btn-primary" href="/campaigns">
                        Create a campaign
                      </Link>
                    }
                  >
                    A campaign is one group of prospects with one goal. Create the first one and its progress appears here.
                  </EmptyState>
                </div>
              ) : (
                <div style={{ paddingBottom: 6 }}>
                  {data.campaigns.slice(0, 4).map((campaign) => {
                    const total = Math.max(1, campaign.leads);
                    const sentPct = Math.min(100, Math.round((campaign.sent / total) * 100));
                    const waitPct = Math.min(100 - sentPct, Math.round((campaign.pending / total) * 100));
                    return (
                      <Link key={campaign.id} href="/campaigns" className="db-campaign">
                        <div className="db-campaign-top">
                          <span className="db-campaign-name">{campaign.name}</span>
                          <span className="badge" data-tone={statusTone(campaign.status)}>
                            {label(campaign.status)}
                          </span>
                          <span className="db-campaign-stats">
                            <span>
                              <strong>{campaign.sent}</strong> sent
                            </span>
                            <span>
                              <strong>{campaign.replies}</strong> replies
                            </span>
                          </span>
                        </div>
                        <div className="db-track" role="presentation" title={`${sentPct}% sent`}>
                          <div className="db-track-sent" style={{ width: `${sentPct}%` }} />
                          <div className="db-track-waiting" style={{ width: `${waitPct}%` }} />
                        </div>
                      </Link>
                    );
                  })}
                </div>
              )}
            </section>
          </div>

          <div className="db-col">
            <section className="db-panel" aria-label="Pipeline">
              <div className="db-panel-head">
                <div>
                  <div className="db-panel-title">Pipeline</div>
                  <div className="db-panel-sub">Where every prospect stands now</div>
                </div>
                <Link className="btn btn-sm btn-ghost" href="/leads">
                  Leads
                  <ArrowRight size={12} aria-hidden="true" />
                </Link>
              </div>
              <div className="db-funnel">
                {derived.funnel.map((stage) => {
                  const rate =
                    derived.funnel[0].value > 0 ? Math.round((stage.value / derived.funnel[0].value) * 100) : 0;
                  return (
                    <div key={stage.label} className="db-funnel-step" data-final={stage.final ? "true" : "false"}>
                      <span className="db-funnel-label">{stage.label}</span>
                      <span className="db-funnel-track">
                        <span
                          className="db-funnel-fill"
                          style={{ width: `${Math.max(2, (stage.value / derived.funnelMax) * 100)}%` }}
                        />
                      </span>
                      <span className="db-funnel-value">
                        {stage.value}
                        <span className="db-funnel-rate">{rate}%</span>
                      </span>
                    </div>
                  );
                })}
              </div>
              <div className="db-panel-foot">
                {data.leads.total
                  ? `${Math.round((data.leads.researched / Math.max(1, data.leads.total)) * 100)}% of prospects have research evidence.`
                  : "Import prospects and the pipeline fills itself."}
              </div>
            </section>

            <section className="db-panel" aria-label="Workspace health">
              <div className="db-panel-head">
                <div>
                  <div className="db-panel-title">Workspace health</div>
                  <div className="db-panel-sub">What the pipeline needs to run</div>
                </div>
                <Link className="btn btn-sm btn-ghost" href="/settings">
                  <Settings size={12} aria-hidden="true" />
                </Link>
              </div>
              <div className="db-health">
                {derived.setup.map((step) => (
                  <Link key={step.href} href={step.href} className="db-health-row">
                    <span className="db-health-mark" data-done={step.done ? "true" : "false"}>
                      {step.done ? <Check size={11} /> : null}
                    </span>
                    <span>{step.title}</span>
                    <span className="db-health-hint">{step.hint}</span>
                  </Link>
                ))}
              </div>
            </section>
          </div>
        </div>

        <div className="db-bottom">
          <section className="db-panel" aria-label="Recent activity">
            <div className="db-panel-head">
              <div>
                <div className="db-panel-title">Recent activity</div>
                <div className="db-panel-sub">Imports, research, approvals and sends</div>
              </div>
              {data.activity.length > 0 ? (
                <button type="button" className="btn btn-sm btn-ghost" onClick={onClearActivity}>
                  <Trash2 size={12} aria-hidden="true" />
                  Clear
                </button>
              ) : null}
            </div>
            {data.activity.length === 0 ? (
              <div className="db-panel-body">
                <EmptyState
                  title="No activity yet"
                  actions={
                    <Link className="btn btn-sm" href="/leads">
                      Bring in prospects
                    </Link>
                  }
                >
                  Work you do in the workspace is logged here as it happens, so this fills itself in.
                </EmptyState>
              </div>
            ) : (
              <ul className="db-feed">
                {data.activity.slice(0, 7).map((item, index) => (
                  <li key={`${item.created_at}-${index}`}>
                    <span className="db-feed-time">{relativeDay(item.created_at)}</span>
                    <span className="db-feed-dot" aria-hidden="true" />
                    <span className="db-feed-text">{item.action.replace(/_/g, " ")}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="db-panel" aria-label="Shortcuts">
            <div className="db-panel-head">
              <div>
                <div className="db-panel-title">Shortcuts</div>
                <div className="db-panel-sub">The moves you make most</div>
              </div>
            </div>
            <div className="db-quick">
              <Link href="/leads">
                <span className="db-quick-icon">
                  <Users size={14} />
                </span>
                <span className="db-quick-label">Add prospects</span>
                <span className="db-quick-hint">Manually or from a sheet</span>
              </Link>
              <Link href="/sheets">
                <span className="db-quick-icon">
                  <FileSpreadsheet size={14} />
                </span>
                <span className="db-quick-label">Import a sheet</span>
                <span className="db-quick-hint">Columns are detected for you</span>
              </Link>
              <Link href="/knowledge">
                <span className="db-quick-icon">
                  <BookOpen size={14} />
                </span>
                <span className="db-quick-label">Knowledge</span>
                <span className="db-quick-hint">What the AI may say</span>
              </Link>
              <Link href="/review">
                <span className="db-quick-icon">
                  <CheckSquare size={14} />
                </span>
                <span className="db-quick-label">Review queue</span>
                <span className="db-quick-hint">{derived.pending} waiting for approval</span>
              </Link>
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}
