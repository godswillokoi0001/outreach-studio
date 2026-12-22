"use client";
import { settingsDailyCap } from "@/lib/daily-cap";

import Link from "next/link";
import { useMemo } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  CalendarClock,
  Check,
  Clock,
  PlugZap,
  Trash2,
} from "lucide-react";
import { EmptyState } from "@/components/ui";
import { CountUp } from "@/components/motion/CountUp";
import { label, statusTone } from "@/lib/format";
import { cappedRate, engagementLabels } from "@/lib/dashboard-metrics";
import { formatInTimeZone } from "@/lib/send-timing";
import type { computeOnboardingCompleteness } from "@/lib/onboarding";
import type { loadDashboardBundle } from "@/lib/store";
import { buildGettingStartedChecklist } from "@/lib/getting-started";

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
  /** Verified Gmail send permission; null = unverified. A token alone is not proof. */
  googleCanSend?: boolean | null;
  profile: ReturnType<typeof computeOnboardingCompleteness>;
  greeting: string;
  firstName: string;
  todayLabel: string;
  onConnectGoogle: () => void;
  connecting?: boolean;
  onSendDue: () => void;
  sendingDue?: boolean;
  onClearActivity: () => void;
}

export function DashboardView({
  data,
  workspaceToken,
  googleCanSend = null,
  profile,
  greeting,
  firstName,
  todayLabel,
  onConnectGoogle,
  connecting = false,
  onSendDue,
  sendingDue = false,
  onClearActivity,
}: DashboardViewProps) {
  const derived = useMemo(() => {
    const pending = data.emails.pending;
    const queued = data.leads.byStatus.queued_research ?? 0;
    const freshAccount = data.leads.total === 0 && data.campaigns.length === 0 && data.emails.sent === 0 && data.emails.pending === 0 && data.replies.total === 0;
    const replyRate = cappedRate(data.replies.total, data.emails.sent);
    // Unique opens intersected with verified sends in the bundle; capped
    // here too so the rate can never render above 100%.
    const openedMessages = Math.min(data.engagement.uniqueOpened, data.emails.sent);
    const totalOpens = data.engagement.totalOpens;
    const openRate = cappedRate(openedMessages, data.emails.sent);
    const labels = engagementLabels({
      sent: data.emails.sent,
      uniqueOpened: openedMessages,
      totalOpens,
      repliesTotal: data.replies.total,
      repliesPositive: data.replies.positive,
    });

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
        short: date.toLocaleDateString(undefined, { day: "numeric", month: "short" }),
        sent: sendMap.get(key) ?? 0,
        opened: openByDay.get(key)?.size ?? 0,
      });
    }
    const sent14 = days.reduce((sum, day) => sum + day.sent, 0);
    const opened14 = days.reduce((sum, day) => sum + day.opened, 0);
    const thisWeek = days.slice(7).reduce((sum, day) => sum + day.sent, 0);
    const lastWeek = days.slice(0, 7).reduce((sum, day) => sum + day.sent, 0);
    // No sends last week means there is no percentage trend to report.
    const trend = lastWeek === 0 ? null : ((thisWeek - lastWeek) / lastWeek) * 100;
    const maxDay = Math.max(1, ...days.map((day) => Math.max(day.sent, day.opened)));
    const chartHasData = days.some((day) => day.sent > 0 || day.opened > 0);

    // ---- Campaigns ------------------------------------------------------------
    const campaigns = data.campaigns.map((campaign) => {
      const progress = campaign.leads ? Math.min(100, Math.round((campaign.sent / campaign.leads) * 100)) : 0;
      const needsAttention = campaign.status === "paused" || (campaign.status === "running" && campaign.leads > 0 && campaign.sent === 0 && campaign.pending === 0);
      return { ...campaign, progress, needsAttention };
    });
    const activeCampaigns = data.campaignTotals?.active ?? campaigns.filter((campaign) => campaign.status === "running").length;
    const totalCampaigns = data.campaignTotals?.total ?? data.campaigns.length;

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
        detail: "Connect Gmail to send email and sync replies.",
        count: 0,
        tone: "warn",
        icon: "integration",
      });
    }
    if (pending > 0) {
      attention.push({
        href: "/review",
        title: "Drafts to approve",
        detail: "Approve them before anything is sent.",
        count: pending,
        tone: "warn",
        icon: "review",
      });
    }
    if (data.followupsDue > 0) {
      attention.push({
        href: "/follow-ups",
        title: "Follow-ups due",
        detail: "Ready to send to prospects who have not replied.",
        count: data.followupsDue,
        tone: "warn",
        icon: "followup",
      });
    }
    if ((data.replies.positiveUnhandled ?? data.replies.positive) > 0) {
      attention.push({
        href: "/conversations",
        title: "Interested replies",
        detail: "Prospects who replied with interest and are not handled yet.",
        count: data.replies.positiveUnhandled ?? data.replies.positive,
        tone: "info",
        icon: "reply",
      });
    }
    if ((data.emails.held ?? 0) > 0) {
      attention.push({ href: "/review", title: "Held by Gatekeeper", detail: "Emails that need fixes before they can be approved.", count: data.emails.held ?? 0, tone: "warn", icon: "review" });
    }
    if (data.emails.failed > 0) {
      attention.push({ href: "/sent", title: "Failed sends", detail: "Emails that could not be delivered.", count: data.emails.failed, tone: "warn", icon: "review" });
    }
    if ((data.leads.needsContact ?? 0) > 0) {
      attention.push({ href: "/research", title: "Contacts to verify", detail: "Prospects blocked until a verified email is found.", count: data.leads.needsContact ?? 0, tone: "warn", icon: "research" });
    }
    if (queued > 0) {
      attention.push({
        href: "/research",
        title: "Waiting for research",
        detail: "Queued to be checked before drafting.",
        count: queued,
        tone: "info",
        icon: "research",
      });
    }

    // ---- Pipeline -------------------------------------------------------------
    const funnel = [
      { label: "Leads", value: data.leads.total },
      { label: "Researched", value: data.leads.researched },
      { label: "Qualified", value: data.leads.qualified },
      { label: "Drafted", value: data.emails.generated },
      { label: "Sent (initial)", value: data.emails.sentInitial },
      { label: "Replied", value: data.replies.total },
    ];
    const funnelMax = Math.max(1, ...funnel.map((stage) => stage.value));

    // ---- Setup: truthful checklist from real state only -------------------
    const checklist = buildGettingStartedChecklist({
      knowledgeReady: !data.knowledgeEmpty && profile.isEssentialsComplete,
      missingProfileDetails: profile.missingEssentials,
      googleConnected: Boolean(workspaceToken),
      googleCanSend,
      leadsTotal: data.leads.total,
      campaignsTotal: totalCampaigns,
      draftsTotal: data.emails.generated,
      sentTotal: data.emails.sent,
    });
    const setup = checklist.steps;
    const setupDone = checklist.doneCount;
    const setupTotal = checklist.total;

    const summary = freshAccount
      ? "Add your business details, then import your first leads."
      : pending > 0
        ? `${pending} draft${pending === 1 ? " is" : "s are"} waiting for your approval.${data.followupsDue ? ` ${data.followupsDue} follow-up${data.followupsDue === 1 ? " is" : "s are"} due.` : ""}`
        : data.replies.positive > 0
          ? `${data.replies.positive} prospect${data.replies.positive === 1 ? " has" : "s have"} replied with interest.`
          : `${num.format(data.leads.qualified)} qualified lead${data.leads.qualified === 1 ? "" : "s"} · ${num.format(data.emails.sentInitial)} initial email${data.emails.sentInitial === 1 ? "" : "s"} sent.`;

    return {
      pending,
      queued,
      freshAccount,
      replyRate,
      openRate,
      openedMessages,
      totalOpens,
      labels,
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
      totalCampaigns,
      attention,
      funnel,
      funnelMax,
      setup,
      setupDone,
      setupTotal,
      summary,
    };
  }, [data, workspaceToken, googleCanSend, profile]);

  const primaryAction = derived.pending
    ? { href: "/review", label: `Review ${derived.pending} draft${derived.pending === 1 ? "" : "s"}` }
    : !workspaceToken
      ? null
      : data.leads.total === 0
        ? { href: "/sheets", label: "Import leads" }
        : data.followupsDue > 0
          ? { href: "/follow-ups", label: `Prepare ${data.followupsDue} follow-up${data.followupsDue === 1 ? "" : "s"}` }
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
              <button type="button" className="btn btn-primary" disabled={connecting} onClick={onConnectGoogle}>
                {connecting ? "Opening Google…" : "Connect Google"}
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            ) : primaryAction ? (
              <Link className="btn btn-primary" href={primaryAction.href}>
                {primaryAction.label}
                <ArrowRight size={14} aria-hidden="true" />
              </Link>
            ) : null}
          </div>
        </div>

        <div className="db-hero-meta">
          <div className="db-meta-row">
            <CalendarClock size={14} aria-hidden="true" />
            <div>
              <span className="db-meta-label">Next send</span>
              <strong>
                {data.nextScheduledAt
                  ? formatInTimeZone(data.nextScheduledAt, data.userTimeZone)
                  : data.sendWindow.leadCount > 0
                    ? data.sendWindow.headline
                    : "Nothing queued"}
              </strong>
              <span className="db-meta-note">
                {data.nextScheduledAt
                  ? "In your time zone. Each email lands in the prospect's morning."
                  : data.sendWindow.leadCount > 0
                    ? data.sendWindow.detail || "Approved emails wait for the send window."
                    : "Approved emails will appear here."}
              </span>
            </div>
          </div>
          {data.dueScheduledCount > 0 && (
            <button type="button" className="btn btn-sm db-due" disabled={sendingDue || derived.sentToday >= settingsDailyCap(data.settings.daily_limit)} title={derived.sentToday >= settingsDailyCap(data.settings.daily_limit) ? `Daily cap reached — ${derived.sentToday} of ${settingsDailyCap(data.settings.daily_limit)} sent today (Settings limit). Deferred mail keeps its fixed next eligible time.` : undefined} onClick={onSendDue}>
              <Clock size={13} aria-hidden="true" />
              {sendingDue
                ? "Sending…"
                : derived.sentToday >= settingsDailyCap(data.settings.daily_limit)
                  ? "Daily cap reached"
                  : data.dueScheduledCount > 8
                  ? `Send next 8 of ${data.dueScheduledCount} due`
                  : `Send ${data.dueScheduledCount} due now`}
            </button>
          )}
          <div className="db-meta-row">
            <Clock size={14} aria-hidden="true" />
            <div>
              <span className="db-meta-label">Today</span>
              <strong className="num">
                {derived.sentToday} of {settingsDailyCap(data.settings.daily_limit)} sends used today
              </strong>
              <span className="db-meta-note">
                {derived.sentToday >= (settingsDailyCap(data.settings.daily_limit))
                  ? "Daily limit reached. Sending resumes tomorrow."
                  : `${Math.max(0, (settingsDailyCap(data.settings.daily_limit)) - derived.sentToday)} left today. Counts every Gmail send, follow-ups included.`}
              </span>
            </div>
          </div>
          <div className="db-meta-foot num">
            <span>{num.format(data.emails.sentInitial)} initial emails sent</span>
            <span aria-hidden="true">·</span>
            <span>{num.format(data.emails.sentFollowups)} follow-ups sent</span>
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
                <strong>Nothing needs your attention.</strong>
                <span>Approvals, follow-ups and replies are up to date.</span>
              </div>
              <Link className="btn btn-sm" href="/campaigns">
                Plan a campaign
              </Link>
            </div>
          ) : (
            <ul className="db-attn-list">
              {derived.attention.map((item) => (
                <li key={item.href + item.title}>
                  <Link className="db-attn" href={item.href} data-tone={item.tone}>
                    <span className="db-attn-count num">
                      {item.count > 0 ? num.format(item.count) : <PlugZap size={18} aria-hidden="true" />}
                    </span>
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
                  Get set up
                </h2>
                <p className="db-panel-sub">
                  Done once, in order. After that, leads move through research, review and sending. Stuck on a step? Open Help in the sidebar.
                </p>
              </div>
              <span className="db-setup-count num">
                {derived.setupDone}
                <span>/{derived.setupTotal}</span>
              </span>
            </div>
            <div className="db-progress" aria-hidden="true">
              <span style={{ width: `${(derived.setupDone / derived.setupTotal) * 100}%` }} />
            </div>
            <ol className="db-setup-list">
              {derived.setup.map((step, index) => (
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
            {!profile.isEssentialsComplete && (
              <p className="db-setup-warning">
                {profile.missingEssentials.length} profile detail
                {profile.missingEssentials.length === 1 ? " is" : "s are"} missing: {profile.missingEssentials.join(", ")}.{" "}
                <Link href="/onboarding">Add them</Link>
              </p>
            )}
          </section>
          <aside className="db-rail">
            <section className="db-panel">
              <h2 className="db-panel-title">How it works</h2>
              <ul className="db-next">
                <li>Each lead&rsquo;s website is checked before anything is written.</li>
                <li>A draft is written from your business knowledge.</li>
                <li>You approve it, and Gmail sends it within your daily limit.</li>
                <li>Replies are tracked. Follow-ups stop when someone replies.</li>
              </ul>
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
                  <p className="db-panel-sub">All Gmail sends (follow-ups included) and opens, last 14 days</p>
                </div>
                <Link className="db-link" href="/analytics">
                  Analytics
                  <ArrowUpRight size={13} aria-hidden="true" />
                </Link>
              </div>

              <div className="db-perf-body">
                <div className="db-perf-headline">
                  <div className="db-perf-value num">
                    <CountUp value={derived.sent14} />
                  </div>
                  <div className="db-perf-caption">
                    Gmail sends, follow-ups included
                    {derived.trend !== null ? (
                      <span className="db-trend" data-dir={derived.trend >= 0 ? "up" : "down"}>
                        {derived.trend >= 0 ? "+" : ""}
                        {Math.round(derived.trend)}% vs previous week
                      </span>
                    ) : derived.thisWeek > 0 ? (
                      <span className="db-trend" data-dir="up">New this week</span>
                    ) : null}
                  </div>
                  <dl className="db-figures">
                    <div>
                      <dt>Open rate</dt>
                      <dd className="num">{derived.openRate.toFixed(derived.openRate % 1 === 0 ? 0 : 1)}%</dd>
                      <span className="num">{derived.labels.openDetail}</span>
                    </div>
                    <div>
                      <dt>Reply rate</dt>
                      <dd className="num">{derived.replyRate.toFixed(derived.replyRate % 1 === 0 ? 0 : 1)}%</dd>
                      <span className="num">{derived.labels.replyDetail}</span>
                    </div>
                    <div>
                      <dt>Active campaigns</dt>
                      <dd className="num">{derived.activeCampaigns}</dd>
                      <span className="num">{num.format(derived.totalCampaigns)} total</span>
                    </div>
                  </dl>
                </div>

                <div className="db-chart">
                  {derived.chartHasData ? (
                    <>
                      <div className="db-chart-legend">
                        <span className="db-chart-scale num">Peak {derived.maxDay}/day</span>
                        <span>
                          <i data-kind="sent" aria-hidden="true" /> Sent (bars)
                        </span>
                        <span>
                          <i data-kind="opened" aria-hidden="true" /> First opens (dots)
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
                            title={`${new Date(`${day.key}T00:00:00`).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}: ${day.sent} sent, ${day.opened} opened`}
                          >
                            <span
                              className="db-chart-bar"
                              style={{ height: day.sent === 0 ? "0%" : `${Math.max(2, (day.sent / derived.maxDay) * 100)}%` }}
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
                          <span key={day.key} data-edge={index === 0 ? "start" : index === 13 ? "end" : undefined}>
                            {index === 0 || index === 6
                              ? day.short
                              : index === 13
                                ? `Today · ${day.short}`
                                : ""}
                          </span>
                        ))}
                      </div>
                      <p className="db-chart-note">Each column is one day, last 14 days. Dots mark first opens of sends.</p>
                    </>
                  ) : (
                    <div className="db-chart-empty">
                      <strong>No emails sent in the last 14 days.</strong>
                      <span>Approve a draft and the first send will appear here.</span>
                      <Link className="btn btn-sm" href="/review">
                        Open Email Review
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
                    {derived.totalCampaigns
                      ? `${derived.activeCampaigns} running · ${derived.totalCampaigns} total`
                      : "Groups of leads with a shared goal"}
                  </p>
                </div>
                <Link className="db-link" href="/campaigns">
                  All campaigns
                  <ArrowRight size={13} aria-hidden="true" />
                </Link>
              </div>

              {derived.campaigns.length === 0 ? (
                <EmptyState
                  title="No campaigns yet"
                  actions={
                    <Link className="btn btn-sm" href="/campaigns">
                      Create a campaign
                    </Link>
                  }
                >
                  Create a campaign to group leads and track progress here.
                </EmptyState>
              ) : (
                <ul className="db-camps">
                  {derived.campaigns.map((campaign) => (
                    <li key={campaign.id}>
                      <Link className="db-camp" href={`/campaigns?campaign=${campaign.id}`}>
                        <span className="db-camp-name">
                          <span className="db-status" data-tone={statusTone(campaign.status)} aria-hidden="true" />
                          {campaign.name}
                          {campaign.needsAttention && <span className="db-camp-flag">Needs attention</span>}
                        </span>
                        <span className="db-camp-progress" aria-hidden="true">
                          <span style={{ width: `${campaign.progress}%` }} />
                        </span>
                        <span className="db-camp-stats">
                          <span className="num">
                            {num.format(campaign.sent)}/{num.format(campaign.leads)}
                          </span>{" "}
                          initial sent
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
                  <p className="db-panel-sub">Latest imports, research, approvals, sends and replies</p>
                </div>
                <button type="button" className="btn btn-sm btn-ghost" onClick={onClearActivity}>
                  <Trash2 size={12} aria-hidden="true" />
                  Clear history
                </button>
              </div>
              {data.activity.length === 0 ? (
                <EmptyState
                  title="No activity yet"
                  actions={
                    <Link className="btn btn-sm" href="/sheets">
                      Import leads
                    </Link>
                  }
                >
                  Imports, approvals, sends and replies will appear here.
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
                  <p className="db-panel-sub">Leads at each stage</p>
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
                        style={{ width: stage.value === 0 ? 0 : `${Math.max(2, (stage.value / derived.funnelMax) * 100)}%` }}
                      />
                    </span>
                    <span className="db-funnel-value num">{num.format(stage.value)}</span>
                  </li>
                ))}
              </ul>
              <Link className="db-link db-panel-foot" href="/leads">
                View leads
                <ArrowRight size={13} aria-hidden="true" />
              </Link>
            </section>

            {derived.setupDone < derived.setupTotal && (
              <section className="db-panel" aria-labelledby="db-setup-title">
                <div className="db-panel-head">
                  <div>
                    <h2 id="db-setup-title" className="db-panel-title">
                      Finish setup
                    </h2>
                    <p className="db-panel-sub">{derived.setupDone} of {derived.setupTotal} complete</p>
                  </div>
                  <span className="db-setup-count num">
                    {derived.setupDone}
                    <span>/{derived.setupTotal}</span>
                  </span>
                </div>
                <div className="db-progress" aria-hidden="true">
                  <span style={{ width: `${(derived.setupDone / derived.setupTotal) * 100}%` }} />
                </div>
                <ol className="db-setup-list">
                  {derived.setup.map((step, index) => (
                    <li key={step.id}>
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

          </aside>
        </div>
      )}
    </div>
  );
}
