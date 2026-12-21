"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/components/AuthProvider";
import { Badge, Banner, Card, EmptyState, ErrorBanner, LoadingState, Stat } from "@/components/ui";
import { ResponsiveDataList } from "@/components/ui/ResponsiveDataList";
import { WorkspaceHeader } from "@/components/ui/WorkspaceHeader";
import { NarratorControl } from "@/components/NarratorControl";
import { SuggestionsPanel } from "@/components/SuggestionsPanel";
import { authedPost, errorMessage } from "@/lib/client";
import { getSettings, loadAnalyticsBundle } from "@/lib/store";
import { label } from "@/lib/format";
import type { PerformanceInsight } from "@/lib/intelligence";

type Metrics = Awaited<ReturnType<typeof loadAnalyticsBundle>>;

const FUNNEL_STEPS: [string, string][] = [
  ["total", "Leads imported"],
  ["researched", "Researched leads"],
  ["qualified", "Qualified leads"],
  ["contacted", "Contacted leads"],
  ["replied", "Replied leads"],
  ["converted", "Converted leads"],
];

export default function AnalyticsPage() {
  const { user } = useAuth();
  const [data, setData] = useState<Metrics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [insight, setInsight] = useState<PerformanceInsight | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [highlightResults, setHighlightResults] = useState(false);
  const resultsRef = useRef<HTMLDivElement>(null);

  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    let active = true;
    loadAnalyticsBundle(user.uid).then(
      (res) => {
        if (!active) return;
        setData(res);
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
  }, [user.uid, reloadKey]);

  const isEmpty = Boolean(data && data.totals.leads === 0 && data.delivery.sent === 0 && data.totals.replies === 0);

  const analyse = async () => {
    if (!data || isEmpty || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const settings = await getSettings(user.uid);
      const result = await authedPost<{ insight: PerformanceInsight }>("/api/ai/analytics", {
        metrics: data,
        model: settings.model,
      });
      setInsight(result.insight);
      setTimeout(() => {
        if (resultsRef.current) {
          resultsRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
          setHighlightResults(true);
          setTimeout(() => setHighlightResults(false), 2800);
        }
      }, 120);
    } catch (err) {
      setFailure(errorMessage(err));
      if (typeof window !== "undefined") {
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    } finally {
      setBusy(false);
    }
  };

  const funnelValue = (key: string): number => {
    if (!data) return 0;
    if (key === "total") return data.totals.leads;
    // Distinct leads at each stage (computed in the metrics bundle).
    return data.funnel[key] ?? 0;
  };

  const maxFunnel = Math.max(1, ...FUNNEL_STEPS.map(([key]) => funnelValue(key)));

  return (
    <main className="page">
      <WorkspaceHeader
        eyebrow="Plan"
        title="Analytics"
        summary="Sends, replies and campaign results, from Gmail and mailbox sync."
        primary={
          <button
            className="btn btn-sm btn-primary"
            onClick={() => void analyse()}
            disabled={busy || !data || isEmpty}
            title={isEmpty ? "Import leads and send email before reviewing performance" : undefined}
            type="button"
          >
            {busy ? "Reviewing…" : "Review performance"}
          </button>
        }
      />

      <div className="stack">
        {error && <ErrorBanner onRetry={() => { setLoading(true); setError(null); setReloadKey((k) => k + 1); }}>{error}</ErrorBanner>}
        {failure && <Banner tone="bad">{failure}</Banner>}
        {loading && !data && <LoadingState label="Loading analytics…" lines={3} />}

        {isEmpty ? (
          <Card>
            <EmptyState
              title="No data yet"
              actions={
                <>
                  <Link className="btn btn-sm btn-primary" href="/sheets">
                    Import leads
                  </Link>
                  <Link className="btn btn-sm" href="/campaigns">
                    Create a campaign
                  </Link>
                </>
              }
            >
              Once you import leads and send your first emails, results will appear here.
            </EmptyState>
          </Card>
        ) : data && (
          <>

            <div className="grid grid-auto analytics-stats">
              <Stat label="Leads" value={data.totals.leads} note={`${data.totals.campaigns} campaign${data.totals.campaigns === 1 ? "" : "s"}`} />
              <Stat label="Gmail sends" value={data.delivery.sent} note={`${data.delivery.sentInitial} initial · ${data.delivery.sentFollowups} follow-ups${data.delivery.sentReplies ? ` · ${data.delivery.sentReplies} replies sent` : ""} · ${data.delivery.failed} failed`} />
              <Stat label="Replies" value={data.totals.replies} note={`${data.totals.replyRate}% of contacted leads replied`} accent={data.totals.replies > 0} />
              <Stat label="Positive replies" value={data.totals.positive} note="Interested or asking for details" />
              <Stat label="Awaiting approval" value={data.delivery.pending} note="Drafts in Email Review" />
            </div>

            <div className="grid grid-2">
              <Card title="Pipeline" sub="Distinct leads at each stage">
                <div className="stack" style={{ gap: 8 }}>
                  {FUNNEL_STEPS.map(([key, text]) => {
                    const value = funnelValue(key);
                    return (
                      <div key={key} className="row" style={{ gap: 10 }}>
                        <span className="tiny" style={{ width: 120 }}>
                          {text}
                        </span>
                        <div
                          role="img"
                          aria-label={`${text}: ${value}`}
                          style={{ flex: 1, background: "var(--surface-2)", height: 16, borderRadius: 6 }}
                        >
                          <div
                            style={{
                              width: value === 0 ? 0 : `${Math.max(2, (value / maxFunnel) * 100)}%`,
                              height: "100%",
                              background: "var(--accent)",
                              borderRadius: 6,
                              opacity: 0.8,
                            }}
                          />
                        </div>
                        <span className="tiny num" style={{ width: 38, textAlign: "right" }}>
                          {value.toLocaleString()}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </Card>

              <Card title="Replies by type" sub="Based on what each reply says">
                {Object.keys(data.replyTypes).length === 0 ? (
                  <EmptyState
                    title="No replies yet"
                    actions={
                      <Link className="btn btn-sm" href="/conversations">
                        Open Conversations
                      </Link>
                    }
                  >
                    Replies will be grouped here by type.
                  </EmptyState>
                ) : (
                  <ul style={{ listStyle: "none", padding: 0, margin: 0 }} className="stack">
                    {Object.entries(data.replyTypes).map(([type, count]) => (
                      <li key={type} className="row">
                        <Badge tone={["interested", "more_info", "pricing"].includes(type) ? "ok" : undefined}>
                          {label(type)}
                        </Badge>
                        <span className="num row-end">{count.toLocaleString()}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </div>

            <Card title="Campaigns" sub="Sends and replies per campaign">
              {data.campaigns.length === 0 ? (
                <EmptyState
                  title="No campaigns yet"
                  actions={
                    <Link className="btn btn-sm" href="/campaigns">
                      Create a campaign
                    </Link>
                  }
                >
                  Campaign results will appear here once you create one.
                </EmptyState>
              ) : (
                <ResponsiveDataList
                  rows={data.campaigns}
                  getKey={(campaign) => campaign.id}
                  ariaLabel="Campaign performance"
                  columns={[
                    {
                      key: "name",
                      header: "Campaign",
                      primary: true,
                      width: "30%",
                      render: (campaign) => campaign.name,
                    },
                    {
                      key: "status",
                      header: "Status",
                      secondary: true,
                      width: "120px",
                      render: (campaign) => <Badge>{label(campaign.status)}</Badge>,
                    },
                    {
                      key: "replies",
                      header: "Replies",
                      align: "right",
                      side: true,
                      width: "84px",
                      render: (campaign) => <span className="num">{campaign.replies.toLocaleString()}</span>,
                    },
                    {
                      key: "leads",
                      header: "Leads",
                      align: "right",
                      meta: true,
                      width: "76px",
                      render: (campaign) => <span className="num">{campaign.leads.toLocaleString()}</span>,
                    },
                    {
                      key: "sent",
                      header: "Initial sent",
                      align: "right",
                      meta: true,
                      width: "76px",
                      render: (campaign) => <span className="num">{campaign.sent.toLocaleString()}</span>,
                    },
                    {
                      key: "positive",
                      header: "Positive",
                      align: "right",
                      meta: true,
                      width: "88px",
                      render: (campaign) => <span className="num">{campaign.positive.toLocaleString()}</span>,
                    },
                    {
                      key: "rate",
                      header: "Reply rate",
                      align: "right",
                      meta: true,
                      width: "110px",
                      render: (campaign) => (
                        <span className="num">
                          {campaign.sent ? `${Math.round((campaign.replies / campaign.sent) * 100)}%` : "—"}
                        </span>
                      ),
                    },
                  ]}
                />
              )}
            </Card>

            <div className="grid grid-2">
              <Card title="By industry (top 15)" sub="Contacted means at least one initial email sent; replied counts distinct prospects">
                {data.industries.length === 0 ? (
                  <EmptyState title="No industry data yet">
                    Results by industry will appear after your first sends.
                  </EmptyState>
                ) : (
                  <ResponsiveDataList
                    rows={data.industries}
                    getKey={(row) => row.industry}
                    ariaLabel="Performance by industry"
                    columns={[
                      { key: "industry", header: "Industry", primary: true, render: (row) => row.industry },
                      { key: "leads", header: "Leads", align: "right", side: true, meta: true, width: "76px", render: (row) => <span className="num">{row.leads.toLocaleString()}</span> },
                      { key: "contacted", header: "Contacted", align: "right", meta: true, width: "100px", render: (row) => <span className="num">{row.contacted.toLocaleString()}</span> },
                      { key: "replied", header: "Replied", align: "right", meta: true, width: "88px", render: (row) => <span className="num">{row.replied.toLocaleString()}</span> },
                    ]}
                  />
                )}
              </Card>

              <Card title="By approach (top 15)" sub="Each prospect counts once, under their initial email approach">
                {data.angles.length === 0 ? (
                  <EmptyState
                    title="No emails sent yet"
                    actions={
                      <Link className="btn btn-sm" href="/review">
                        Open Email Review
                      </Link>
                    }
                  >
                    Results by approach will appear after your first sends.
                  </EmptyState>
                ) : (
                  <ResponsiveDataList
                    rows={data.angles}
                    getKey={(row) => row.angle}
                    ariaLabel="Performance by approach"
                    columns={[
                      { key: "angle", header: "Approach", primary: true, render: (row) => row.angle },
                      { key: "sent", header: "Sent", align: "right", side: true, meta: true, width: "76px", render: (row) => <span className="num">{row.sent.toLocaleString()}</span> },
                      { key: "replied", header: "Replied", align: "right", meta: true, width: "88px", render: (row) => <span className="num">{row.replied.toLocaleString()}</span> },
                    ]}
                  />
                )}
              </Card>
            </div>

            {insight && (
              <div ref={resultsRef} className={highlightResults ? "analysis-highlight" : ""}>
                <Card
                  title="Performance review"
                  sub={insight.headline}
                  actions={
                    <NarratorControl
                      text={`${insight.headline}. Observations: ${insight.observations.join(". ")}. Recommendations: ${insight.recommendations.map((r) => `${r.title}: ${r.detail}`).join(". ")}. Data limits note: ${insight.data_limits}`}
                    />
                  }
                >
                  <ul style={{ fontSize: 13, paddingLeft: 16 }}>
                    {insight.observations.map((observation, index) => (
                      <li key={index} style={{ marginBottom: 4 }}>
                        {observation}
                      </li>
                    ))}
                  </ul>
                  <div className="stack" style={{ marginTop: 12 }}>
                    {insight.recommendations.map((recommendation, index) => (
                      <div key={index} className="banner">
                        <div>
                          <strong style={{ display: "block" }}>{recommendation.title}</strong>
                          <span className="tiny">{recommendation.detail}</span>
                        </div>
                        <div className="row-end">
                          <Badge
                            tone={
                              recommendation.priority === "high"
                                ? "bad"
                                : recommendation.priority === "medium"
                                  ? "warn"
                                  : undefined
                            }
                          >
                            {label(recommendation.priority)}
                          </Badge>
                        </div>
                      </div>
                    ))}
                  </div>
                  <p className="tiny" style={{ marginTop: 10 }}>
                    {insight.data_limits}
                  </p>
                </Card>
              </div>
            )}

            <SuggestionsPanel uid={user.uid} insight={insight} />
          </>
        )}
      </div>
    </main>
  );
}
