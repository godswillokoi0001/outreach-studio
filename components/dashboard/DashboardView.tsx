"use client";

import Link from "next/link";
import { useMemo } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  CalendarClock,
  Check,
  Clock,
  PlugZap,
  Sparkles,
  Trash2,
} from "lucide-react";
import { EmptyState } from "@/components/ui";
import { CountUp } from "@/components/motion/CountUp";
import { label, statusTone } from "@/lib/format";
import { formatInTimeZone } from "@/lib/send-timing";
import type { computeOnboardingCompleteness } from "@/lib/onboarding";
import type { loadDashboardBundle } from "@/lib/store";

export type DashboardData = Awaited<ReturnType<typeof loadDashboardBundle>>;

const num = new Intl.NumberFormat();
const shortDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: "2-digit", month: "short" });

/** Consecutive identical log rows read as one line with a count. */
function collapseActivity(rows: { action: string; created_at: string; detail?: string | null }[]) {
  const out: { action: string; created_at: string; detail?: string | null; count: number }[] = [];
  for (const row of rows) {
    const previous = out[out.length - 1];
    if (previous && previous.action === row.action) {
      previous.count += 1;
      continue;
    }
    out.push({ ...row, count: 1 });
  }
  return out.slice(0, 7);
}

const ACTION_COPY: Record<string, string> = {
  lead_imported: "Prospects imported",
  leads_imported: "Prospects imported",
  lead_deleted: "Lead removed",
  campaign_created: "Campaign created",
  campaign_started: "Campaign started",
  campaign_paused: "Campaign paused",
  email_generated: "Draft written",
  email_approved: "Email approved",
  email_sent: "Email sent",
  email_schedule_skipped: "Send rescheduled",
  reply_received: "Reply received",
  reply_deleted: "Reply removed",
  research_completed: "Research finished",
  knowledge_updated: "Knowledge updated",
};

function activityLabel(action: string, detail?: string | null): string {
  if (action === "messages_approved_bulk") {
    try {
      const parsed = detail ? (JSON.parse(detail) as { approved?: number }) : null;
      if (typeof parsed?.approved === "number") {
        return `${parsed.approved} email${parsed.approved === 1 ? "" : "s"} approved`;
      }
    } catch {
      /* fall through to the plain label */
    }
    return "Emails approved";
  }
  if (ACTION_COPY[action]) return ACTION_COPY[action];
  const text = action.replace(/_/g, " ").trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const minutes = Math.round((Date.now() - then) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return shortDate(iso);
}

export interface DashboardViewProps {
  data: DashboardData;
  workspaceToken: string | null;
  profile: ReturnType<typeof computeOnboardingCompleteness>;
  greeting: string;
  firstName: string;
  todayLabel: string;
  onConnectGoogle: () => void;
  onSendDue: () => void;
  onClearActivity: () => void;
}

export function DashboardView({
  data,
  workspaceToken,
  profile,
  greeting,
  firstName,
  todayLabel,
  onConnectGoogle,
  onSendDue,
  onClearActivity,
}: DashboardViewProps) {
  const derived = useMemo(() => {
    const pending = data.emails.pending;
    const queued = data.leads.byStatus.queued_research ?? 0;
    const freshAccount = data.leads.total === 0 && data.campaigns.length === 0;
    const replyRate = data.emails.sent ? (data.replies.total / data.emails.sent) * 100 : 0;
    const openedMessages = new Set(data.opens.map((event) => event.message_id)).size;
    const openRate = data.emails.sent ? (openedMessages / data.emails.sent) * 100 : 0;

    // ---- 14-day series: confirmed Gmail sends and first opens -----------------
    const days: { key: string; short: string; sent: number; opened: number }[] = [];
    const sendMap = new Map(data.sends.map((entry) => [entry.day, entry.c]));
    const openByDay = new Map<string, Set<string>>();
    for (const event of data.opens) {
      const day = event.opened_at.slice(0, 10);
      if (!openByDay.has(day)) openByDay.set(day, new Set());
      openByDay.get(day)?.add(event.message_id);
    }
    for (let i = 13; i >= 0; i -= 1) {
      const date = new Date();
      date.setDate(date.getDate() - i);
      const key = date.toISOString().slice(0, 10);
      days.push({
        key,
        short: key.slice(8),
        sent: sendMap.get(key) ?? 0,
        opened: openByDay.get(key)?.size ?? 0,
      });
    }
    const sent14 = days.reduce((sum, day) => sum + day.sent, 0);
    const opened14 = days.reduce((sum, day) => sum + day.opened, 0);
    const thisWeek = days.slice(7).reduce((sum, day) => sum + day.sent, 0);
    const lastWeek = days.slice(0, 7).reduce((sum, day) => sum + day.sent, 0);
    const trend = lastWeek === 0 ? (thisWeek > 0 ? 100 : 0) : ((thisWeek - lastWeek) / lastWeek) * 100;
    const maxDay = Math.max(1, ...days.map((day) => Math.max(day.sent, day.opened)));
    const chartHasData = days.some((day) => day.sent > 0 || day.opened > 0);

    // ---- Campaigns ------------------------------------------------------------
    const campaigns = data.campaigns.map((campaign) => {
      const progress = campaign.leads ? Math.round((campaign.sent / campaign.leads) * 100) : 0;
      const needsAttention = campaign.status === "paused" || (campaign.leads > 0 && campaign.sent === 0);
      return { ...campaign, progress, needsAttention };
    });
    const activeCampaigns = campaigns.filter((campaign) => campaign.status === "running").length;

    // ---- Attention queue ------------------------------------------------------
    const attention: {
      href: string;
      title: string;
      detail: string;
      count: number;
      tone: "warn" | "info";
      icon: "review" | "followup" | "reply" | "research" | "integration";
    }[] = [];
    if (!workspaceToken) {
      attention.push({
        href: "/integrations",
        title: "Connect Google",
        detail: "Sending and Sheets stay off until Gmail is linked.",
        count: 0,
        tone: "warn",
        icon: "integration",
      });
    }
    if (pending > 0) {
      attention.push({
        href: "/review",
        title: "Drafts to approve",
        detail: "Nothing sends until you review these.",
        count: pending,
        tone: "warn",
        icon: "review",
      });
    }
    if (data.followupsDue > 0) {
      attention.push({
        href: "/followups",
        title: "Follow-ups due",
        detail: "No reply yet — the next touch is ready.",
        count: data.followupsDue,
        tone: "warn",
        icon: "followup",
      });
    }
    if (data.replies.positive > 0) {
      attention.push({
        href: "/conversations",
        title: "Interested replies",
        detail: "Answer while the conversation is warm.",
        count: data.replies.positive,
        tone: "info",
        icon: "reply",
      });
    }
    if (queued > 0) {
      attention.push({
        href: "/research",
        title: "Waiting for research",
        detail: "We check each prospect's live site first.",
        count: queued,
        tone: "info",
        icon: "research",
      });
    }

    // ---- Pipeline -------------------------------------------------------------
    const funnel = [
      { label: "Prospects", value: data.leads.total },
      { label: "Researched", value: data.leads.researched },
      { label: "Qualified", value: data.leads.qualified },
      { label: "Drafted", value: data.emails.generated },
      { label: "Sent", value: data.emails.sent },
      { label: "Replied", value: data.replies.total },
    ];
    const funnelMax = Math.max(1, ...funnel.map((stage) => stage.value));

    // ---- Setup ----------------------------------------------------------------
    const setup = [
      { href: "/knowledge", title: "Business knowledge", hint: data.knowledgeEmpty ? "Tell us who you are" : "In place", done: !data.knowledgeEmpty },
      { href: "/sheets", title: "Prospects", hint: data.leads.total ? `${data.leads.total} imported` : "Import a sheet", done: data.leads.total > 0 },
      { href: "/campaigns", title: "First campaign", hint: data.campaigns.length ? `${data.campaigns.length} created` : "Plan your outreach", done: data.campaigns.length > 0 },
      { href: "/integrations", title: "Google connection", hint: workspaceToken ? "Gmail linked" : "Grant send access", done: Boolean(workspaceToken) },
    ];
    const setupDone = setup.filter((step) => step.done).length;

    const summary = freshAccount
      ? "Your workspace is ready. Add your business knowledge, then bring in your first prospects."
      : pending > 0
        ? `${pending} draft${pending === 1 ? " is" : "s are"} waiting for your approval.${data.followupsDue ? ` ${data.followupsDue} follow-up${data.followupsDue === 1 ? "" : "s"} due too.` : ""}`
        : data.replies.positive > 0
          ? `${data.replies.positive} prospect${data.replies.positive === 1 ? "" : "s"} showed interest. The rest of the pipeline keeps moving on its own.`
          : `${num.format(data.leads.qualified)} qualified prospect${data.leads.qualified === 1 ? "" : "s"} in play · ${num.format(data.emails.sent)} email${data.emails.sent === 1 ? "" : "s"} sent.`;

    return {
      pending,
      queued,
      freshAccount,
      replyRate,
      openRate,
      openedMessages,
      days,
      sent14,
      opened14,
      sentToday: days[days.length - 1]?.sent ?? 0,
      thisWeek,
      lastWeek,
      trend,
      maxDay,
      chartHasData,
      campaigns,
      activeCampaigns,
      attention,
      funnel,
      funnelMax,
      setup,
      setupDone,
      summary,
    };
  }, [data, workspaceToken]);

  const primaryAction = derived.pending
    ? { href: "/review", label: `Review ${derived.pending} draft${derived.pending === 1 ? "" : "s"}` }
    : !workspaceToken
      ? null
      : data.leads.total === 0
        ? { href: "/sheets", label: "Import prospects" }
        : data.followupsDue > 0
          ? { href: "/followups", label: `Prepare ${data.followupsDue} follow-up${data.followupsDue === 1 ? "" : "s"}` }
          : { href: "/campaigns", label: "Plan a campaign" };

  return (
    <div className="db">
      {/* ---------------------------------------------------------------- hero */}
      <header className="db-hero">
        <div className="db-hero-main">
          <p className="db-eyebrow">{todayLabel}</p>
          <h1 className="db-title">
            {greeting}, {firstName}.
          </h1>
          <p className="db-summary">{derived.summary}</p>
          <div className="db-hero-actions">
            {!workspaceToken ? (
              <button type="button" className="btn btn-primary" onClick={onConnectGoogle}>
                Connect Google
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            ) : primaryAction ? (
              <Link className="btn btn-primary" href={primaryAction.href}>
                {primaryAction.label}
                <ArrowRight size={14} aria-hidden="true" />
              </Link>
            ) : null}
            <Link className="btn" href="/campaigns">
              New campaign
            </Link>
          </div>
        </div>

        <div className="db-hero-meta">
          <div className="db-meta-row">
            <CalendarClock size={14} aria-hidden="true" />
            <div>
              <span className="db-meta-label">Next send</span>
              <strong>
                {data.nextScheduledAt
                  ? `${formatInTimeZone(data.nextScheduledAt, data.userTimeZone)} (${data.userTimeZone})`
                  : data.sendWindow.leadCount > 0
                    ? data.sendWindow.headline
                    : "Nothing queued"}
              </strong>
              <span className="db-meta-note">
                {data.nextScheduledAt
                  ? `Shown in your time zone (${data.userTimeZone}); lands in each prospect's local morning.`
                  : data.sendWindow.leadCount > 0
                    ? data.sendWindow.detail || "Approved emails wait for the send window."
                    : "Approve a draft and it appears here."}
              </span>
            </div>
          </div>
          {data.dueScheduledCount > 0 && (
            <button type="button" className="btn btn-sm db-due" onClick={onSendDue}>
              <Clock size={13} aria-hidden="true" />
              Send {data.dueScheduledCount} due now
            </button>
          )}
          <div className="db-meta-row">
            <Clock size={14} aria-hidden="true" />
            <div>
              <span className="db-meta-label">Today</span>
              <strong>
                {derived.sentToday} of {data.settings.daily_limit ?? 200} sends used
              </strong>
              <span className="db-meta-note">
                {derived.sentToday >= (data.settings.daily_limit ?? 200)
                  ? "Daily cap reached. More sends wait for tomorrow."
                  : `${Math.max(0, (data.settings.daily_limit ?? 200) - derived.sentToday)} left in today's cap.`}
              </span>
            </div>
          </div>
          <div className="db-meta-foot">
            <span>{num.format(data.emails.sent)} sent all time</span>
            <span aria-hidden="true">·</span>
            <span>{num.format(data.replies.total)} replies</span>
          </div>
        </div>
      </header>

      {/* ----------------------------------------------------------- attention */}
      {!derived.freshAccount && (
        <section className="db-attention" aria-label="Needs your attention">
          {derived.attention.length === 0 ? (
            <div className="db-clear">
              <span className="db-clear-dot" aria-hidden="true" />
              <div>
                <strong>Nothing is waiting on you.</strong>
                <span>Approvals, follow-ups and replies are all handled.</span>
              </div>
              <Link className="btn btn-sm" href="/campaigns">
                Plan the next campaign
              </Link>
            </div>
          ) : (
            <ul className="db-attn-list">
              {derived.attention.map((item) => (
                <li key={item.href + item.title}>
                  <Link className="db-attn" href={item.href} data-tone={item.tone}>
                    <span className="db-attn-count num">{item.count > 0 ? num.format(item.count) : "!"}</span>
                    <span className="db-attn-copy">
                      <span className="db-attn-title">{item.title}</span>
                      <span className="db-attn-detail">{item.detail}</span>
                    </span>
                    <ArrowRight size={14} className="db-attn-arrow" aria-hidden="true" />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {derived.freshAccount ? (
        <div className="db-fresh">
          <section className="db-panel db-setup" aria-labelledby="db-setup-title">
            <div className="db-panel-head">
              <div>
                <h2 id="db-setup-title" className="db-panel-title">
                  Four steps to your first send
                </h2>
                <p className="db-panel-sub">
                  Your workspace is empty. Do these once — then every prospect moves through research, review and sending by
                  itself.
                </p>
              </div>
              <span className="db-setup-count num">
                {derived.setupDone}
                <span>/4</span>
              </span>
            </div>
            <div className="db-progress" aria-hidden="true">
              <span style={{ width: `${(derived.setupDone / 4) * 100}%` }} />
            </div>
            <ol className="db-setup-list">
              {derived.setup.map((step, index) => (
                <li key={step.href}>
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
            {!profile.isEssentialsComplete && (
              <p className="db-setup-warning">
                {profile.missingEssentials.length} essential profile detail
                {profile.missingEssentials.length === 1 ? " is" : "s are"} missing: {profile.missingEssentials.join(", ")}.{" "}
                <Link href="/onboarding">Add them</Link>
              </p>
            )}
          </section>
          <aside className="db-rail">
            <section className="db-panel">
              <h2 className="db-panel-title">What happens next</h2>
              <ul className="db-next">
                <li>We read each prospect&rsquo;s live website for real, checkable details.</li>
                <li>A short draft is written from your business knowledge.</li>
                <li>You approve it. Gmail sends it inside your daily cap.</li>
                <li>Replies are tracked, and follow-ups stop when someone answers.</li>
              </ul>
            </section>
            <section className="db-panel">
              <h2 className="db-panel-title">Quick actions</h2>
              <div className="db-actions">
                <Link className="db-action" href="/knowledge">
                  <Sparkles size={15} aria-hidden="true" />
                  Add business knowledge
                  <ArrowRight size={13} className="db-action-arrow" aria-hidden="true" />
                </Link>
                <Link className="db-action" href="/sheets">
                  <ArrowRight size={15} aria-hidden="true" />
                  Import prospects
                </Link>
                <Link className="db-action" href="/growth-advisor">
                  <ArrowRight size={15} aria-hidden="true" />
                  Ask the growth advisor
                </Link>
              </div>
            </section>
          </aside>
        </div>
      ) : (
        <div className="db-grid">
          <div className="db-main">
            {/* --------------------------------------------------- performance */}
            <section className="db-panel db-perf" aria-labelledby="db-perf-title">
              <div className="db-panel-head">
                <div>
                  <h2 id="db-perf-title" className="db-panel-title">
                    Outreach
                  </h2>
                  <p className="db-panel-sub">Last 14 days, confirmed by Gmail</p>
                </div>
                <Link className="db-link" href="/analytics">
                  Full analytics
                  <ArrowUpRight size={13} aria-hidden="true" />
                </Link>
              </div>

              <div className="db-perf-body">
                <div className="db-perf-headline">
                  <div className="db-perf-value num">
                    <CountUp value={derived.sent14} />
                  </div>
                  <div className="db-perf-caption">
                    emails sent
                    {derived.lastWeek > 0 || derived.thisWeek > 0 ? (
                      <span className="db-trend" data-dir={derived.trend >= 0 ? "up" : "down"}>
                        {derived.trend >= 0 ? "+" : ""}
                        {Math.round(derived.trend)}% vs previous week
                      </span>
                    ) : null}
                  </div>
                  <dl className="db-figures">
                    <div>
                      <dt>Open rate</dt>
                      <dd className="num">{derived.openRate.toFixed(derived.openRate % 1 === 0 ? 0 : 1)}%</dd>
                      <span>
                        {derived.openedMessages} of {num.format(data.emails.sent)} opened
                      </span>
                    </div>
                    <div>
                      <dt>Reply rate</dt>
                      <dd className="num">{derived.replyRate.toFixed(derived.replyRate % 1 === 0 ? 0 : 1)}%</dd>
                      <span>
                        {data.replies.positive} positive of {data.replies.total}
                      </span>
                    </div>
                    <div>
                      <dt>Active campaigns</dt>
                      <dd className="num">{derived.activeCampaigns}</dd>
                      <span>{data.campaigns.length} total</span>
                    </div>
                  </dl>
                </div>

                <div className="db-chart">
                  {derived.chartHasData ? (
                    <>
                      <div className="db-chart-legend">
                        <span>
                          <i data-kind="sent" aria-hidden="true" /> Sent
                        </span>
                        <span>
                          <i data-kind="opened" aria-hidden="true" /> Opened
                        </span>
                      </div>
                      <div
                        className="db-chart-plot"
                        role="img"
                        aria-label={`${derived.sent14} emails sent and ${derived.opened14} opened in the last 14 days.`}
                      >
                        {derived.days.map((day) => (
                          <div
                            className="db-chart-col"
                            key={day.key}
                            title={`${day.key}: ${day.sent} sent, ${day.opened} opened`}
                          >
                            <span
                              className="db-chart-bar"
                              style={{ height: `${Math.max(2, (day.sent / derived.maxDay) * 100)}%` }}
                            />
                            <span
                              className="db-chart-mark"
                              data-empty={day.opened === 0 ? "true" : undefined}
                              style={{ bottom: `${(day.opened / derived.maxDay) * 100}%` }}
                            />
                          </div>
                        ))}
                      </div>
                      <div className="db-chart-axis" aria-hidden="true">
                        {derived.days.map((day, index) => (
                          <span key={day.key}>{index % 3 === 1 || index === 13 ? day.short : ""}</span>
                        ))}
                      </div>
                    </>
                  ) : (
                    <div className="db-chart-empty">
                      <strong>No confirmed sends in the last 14 days.</strong>
                      <span>Approve a draft in review and the first Gmail send appears here.</span>
                      <Link className="btn btn-sm" href="/review">
                        Open review
                      </Link>
                    </div>
                  )}
                </div>
              </div>
              {data.bestTime ? <p className="db-foot">{data.bestTime.sentence}</p> : null}
            </section>

            {/* ----------------------------------------------------- campaigns */}
            <section className="db-panel" aria-labelledby="db-campaign-title">
              <div className="db-panel-head">
                <div>
                  <h2 id="db-campaign-title" className="db-panel-title">
                    Campaigns
                  </h2>
                  <p className="db-panel-sub">
                    {data.campaigns.length
                      ? `${derived.activeCampaigns} running · ${data.campaigns.length} total`
                      : "One group of prospects with one goal"}
                  </p>
                </div>
                <Link className="db-link" href="/campaigns">
                  Manage
                  <ArrowRight size={13} aria-hidden="true" />
                </Link>
              </div>

              {derived.campaigns.length === 0 ? (
                <EmptyState
                  title="No campaigns yet"
                  actions={
                    <Link className="btn btn-sm" href="/campaigns">
                      Plan a campaign
                    </Link>
                  }
                >
                  Nothing is running. Plan the first campaign and its progress shows up here.
                </EmptyState>
              ) : (
                <ul className="db-camps">
                  {derived.campaigns.map((campaign) => (
                    <li key={campaign.id}>
                      <Link className="db-camp" href="/campaigns">
                        <span className="db-camp-name">
                          <span className="db-status" data-tone={statusTone(campaign.status)} aria-hidden="true" />
                          {campaign.name}
                          {campaign.needsAttention && <span className="db-camp-flag">needs you</span>}
                        </span>
                        <span className="db-camp-progress" aria-hidden="true">
                          <span style={{ width: `${campaign.progress}%` }} />
                        </span>
                        <span className="db-camp-stats">
                          <span className="num">
                            {campaign.sent}/{campaign.leads}
                          </span>{" "}
                          sent
                          <span className="db-camp-sep" aria-hidden="true">·</span>
                          <span className={campaign.pending ? "db-camp-strong" : undefined}>
                            {campaign.pending} waiting
                          </span>
                          <span className="db-camp-sep" aria-hidden="true">·</span>
                          {campaign.replies} repl{campaign.replies === 1 ? "y" : "ies"}
                        </span>
                        <span className="db-camp-state">{label(campaign.status)}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {/* ------------------------------------------------------ activity */}
            <section className="db-panel" aria-labelledby="db-activity-title">
              <div className="db-panel-head">
                <div>
                  <h2 id="db-activity-title" className="db-panel-title">
                    Recent activity
                  </h2>
                  <p className="db-panel-sub">Imports, research, approvals, sends and replies</p>
                </div>
                <button type="button" className="btn btn-sm btn-ghost" onClick={onClearActivity}>
                  <Trash2 size={12} aria-hidden="true" />
                  Clear
                </button>
              </div>
              {data.activity.length === 0 ? (
                <EmptyState
                  title="Nothing logged yet"
                  actions={
                    <Link className="btn btn-sm" href="/sheets">
                      Import prospects
                    </Link>
                  }
                >
                  Events appear here as you work, so this fills itself in.
                </EmptyState>
              ) : (
                <ol className="db-feed">
                  {collapseActivity(data.activity).map((item, index) => (
                    <li key={`${item.created_at}-${index}`}>
                      <span className="db-feed-dot" aria-hidden="true" />
                      <span className="db-feed-text">
                        {activityLabel(item.action, item.detail)}
                        {item.count > 1 ? <span className="db-feed-mult">×{item.count}</span> : null}
                      </span>
                      <time className="db-feed-time" dateTime={item.created_at}>
                        {relativeTime(item.created_at)}
                      </time>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          </div>

          {/* ------------------------------------------------------------ rail */}
          <aside className="db-rail">
            <section className="db-panel" aria-labelledby="db-pipeline-title">
              <div className="db-panel-head">
                <div>
                  <h2 id="db-pipeline-title" className="db-panel-title">
                    Pipeline
                  </h2>
                  <p className="db-panel-sub">Where everyone stands</p>
                </div>
              </div>
              <ul className="db-funnel">
                {derived.funnel.map((stage, index) => (
                  <li key={stage.label}>
                    <span className="db-funnel-label">{stage.label}</span>
                    <span className="db-funnel-track" aria-hidden="true">
                      <span
                        className="db-funnel-fill"
                        data-last={index === derived.funnel.length - 1 ? "true" : undefined}
                        style={{ width: `${Math.max(2, (stage.value / derived.funnelMax) * 100)}%` }}
                      />
                    </span>
                    <span className="db-funnel-value num">{num.format(stage.value)}</span>
                  </li>
                ))}
              </ul>
              <Link className="db-link db-panel-foot" href="/leads">
                All leads
                <ArrowRight size={13} aria-hidden="true" />
              </Link>
            </section>

            {derived.setupDone < 4 && (
              <section className="db-panel" aria-labelledby="db-setup-title">
                <div className="db-panel-head">
                  <div>
                    <h2 id="db-setup-title" className="db-panel-title">
                      Finish setup
                    </h2>
                    <p className="db-panel-sub">{derived.setupDone} of 4 complete</p>
                  </div>
                  <span className="db-setup-count num">
                    {derived.setupDone}
                    <span>/4</span>
                  </span>
                </div>
                <div className="db-progress" aria-hidden="true">
                  <span style={{ width: `${(derived.setupDone / 4) * 100}%` }} />
                </div>
                <ol className="db-setup-list">
                  {derived.setup.map((step, index) => (
                    <li key={step.href}>
                      <Link className="db-setup-step" href={step.href} data-done={step.done}>
                        <span className="db-setup-index" aria-hidden="true">
                          {step.done ? <Check size={12} /> : index + 1}
                        </span>
                        <span className="db-setup-copy">
                          <span className="db-setup-title">{step.title}</span>
                          <span className="db-setup-hint">{step.hint}</span>
                        </span>
                      </Link>
                    </li>
                  ))}
                </ol>
                {!profile.isEssentialsComplete && (
                  <p className="db-setup-warning">
                    Missing profile details: {profile.missingEssentials.join(", ")}.{" "}
                    <Link href="/onboarding">Add them</Link>
                  </p>
                )}
              </section>
            )}

            <section className="db-panel" aria-labelledby="db-jump-title">
              <h2 id="db-jump-title" className="db-panel-title">
                Quick actions
              </h2>
              <div className="db-actions">
                <Link className="db-action" href="/review">
                  Review queue
                  <span className="db-action-count num">{derived.pending}</span>
                </Link>
                <Link className="db-action" href="/sheets">
                  Import prospects
                </Link>
                <Link className="db-action" href="/conversations">
                  Conversations
                  <span className="db-action-count num">{data.replies.total}</span>
                </Link>
                <Link className="db-action" href="/campaigns">
                  New campaign
                </Link>
                {!workspaceToken && (
                  <Link className="db-action" href="/integrations" data-warn="true">
                    <PlugZap size={14} aria-hidden="true" />
                    Connect Google
                    <ArrowRight size={13} className="db-action-arrow" aria-hidden="true" />
                  </Link>
                )}
              </div>
            </section>
          </aside>
        </div>
      )}
    </div>
  );
}
