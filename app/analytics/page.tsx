"use client";

import { BrandLoader } from "@/components/BrandLoader";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/components/AuthProvider";
import { Badge, Banner, Card, Empty, EmptyState, ErrorBanner, Stat } from "@/components/ui";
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
  ["researched", "Researched"],
  ["qualified", "Qualified"],
  ["contacted", "Contacted"],
  ["replied", "Replied"],
  ["converted", "Converted"],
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
    setLoading(true);
    setError(null);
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

  const analyse = async () => {
    if (!data) return;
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
    if (key === "contacted") return data.delivery.sent;
    if (key === "replied") return data.totals.replies;
    return data.funnel[key] ?? 0;
  };

  const maxFunnel = Math.max(1, ...FUNNEL_STEPS.map(([key]) => funnelValue(key)));

  return (
    <main className="page">
      <WorkspaceHeader
        eyebrow="Strategy"
        title="Analytics"
        summary="Only measured numbers. Sent means Gmail accepted the message; replies come from mailbox sync."
        primary={
          <button
            className="btn btn-sm btn-primary"
            onClick={() => void analyse()}
            disabled={busy || !data}
            type="button"
          >
            {busy ? "Analysing…" : "Analyse performance"}
          </button>
        }
      />

      <div className="stack">
        {error && <ErrorBanner onRetry={() => setReloadKey((k) => k + 1)}>{error}</ErrorBanner>}
        {failure && <Banner tone="bad">{failure}</Banner>}
        {loading && !data && <BrandLoader />}

                {data && data.totals.leads === 0 && data.delivery.sent === 0 && data.totals.replies === 0 ? (
          <Card title="No numbers to measure yet" sub="This page fills in from real leads, sends and replies.">
            <EmptyState
              title="Your first campaign starts the data"
              actions={
                <>
                  <Link className="btn btn-sm btn-primary" href="/sheets">
                    Import prospects
                  </Link>
                  <Link className="btn btn-sm" href="/campaigns">
                    Plan a campaign
                  </Link>
                </>
              }
            >
              Import a prospect list, research and approve the first emails, and this page will show the funnel, reply
              types and campaign performance from recorded activity only.
            </EmptyState>
          </Card>
        ) : data && (
          <>

            <div className="grid grid-auto">
              <Stat label="Leads" value={data.totals.leads} note={`${data.totals.campaigns} campaign${data.totals.campaigns === 1 ? "" : "s"}`} />
              <Stat label="Emails sent" value={data.delivery.sent} note={`${data.delivery.failed} failed`} />
              <Stat label="Replies" value={data.totals.replies} note={`${data.totals.replyRate}% of sends`} accent />
              <Stat label="Positive replies" value={data.totals.positive} note="Interested, info, pricing" />
              <Stat label="Awaiting approval" value={data.delivery.pending} />
            </div>

            <div className="grid grid-2">
              <Card title="Pipeline funnel" sub="Counting real records in each stage">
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
                              width: `${Math.max(2, (value / maxFunnel) * 100)}%`,
                              height: "100%",
                              background: "var(--accent)",
                              borderRadius: 6,
                              opacity: 0.8,
                            }}
                          />
                        </div>
                        <span className="tiny num" style={{ width: 38, textAlign: "right" }}>
                          {value}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </Card>

              <Card title="Replies by type" sub="Classified from the actual message text">
                {Object.keys(data.replyTypes).length === 0 ? (
                  <Empty title="No replies recorded" />
                ) : (
                  <ul style={{ listStyle: "none", padding: 0, margin: 0 }} className="stack">
                    {Object.entries(data.replyTypes).map(([type, count]) => (
                      <li key={type} className="row">
                        <Badge tone={["interested", "more_info", "pricing"].includes(type) ? "ok" : undefined}>
                          {label(type)}
                        </Badge>
                        <span className="num row-end">{count}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </div>

            <Card title="Campaign performance" sub="Per campaign, from recorded sends and replies">
              {data.campaigns.length === 0 ? (
                <Empty title="No campaigns yet" />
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
                      render: (campaign) => campaign.replies,
                    },
                    {
                      key: "leads",
                      header: "Leads",
                      align: "right",
                      meta: true,
                      width: "76px",
                      render: (campaign) => campaign.leads,
                    },
                    {
                      key: "sent",
                      header: "Sent",
                      align: "right",
                      meta: true,
                      width: "76px",
                      render: (campaign) => campaign.sent,
                    },
                    {
                      key: "positive",
                      header: "Positive",
                      align: "right",
                      meta: true,
                      width: "88px",
                      render: (campaign) => campaign.positive,
                    },
                    {
                      key: "rate",
                      header: "Reply rate",
                      align: "right",
                      meta: true,
                      width: "110px",
                      render: (campaign) =>
                        campaign.sent ? `${Math.round((campaign.replies / campaign.sent) * 100)}%` : "—",
                    },
                  ]}
                />
              )}
            </Card>

            <div className="grid grid-2">
              <Card title="By industry" sub="Contacted means at least one send attempt">
                {data.industries.length === 0 ? (
                  <Empty title="No industry data yet" />
                ) : (
                  <ResponsiveDataList
                    rows={data.industries}
                    getKey={(row) => row.industry}
                    ariaLabel="Performance by industry"
                    columns={[
                      { key: "industry", header: "Industry", primary: true, render: (row) => row.industry },
                      { key: "leads", header: "Leads", align: "right", side: true, meta: true, width: "76px", render: (row) => row.leads },
                      { key: "contacted", header: "Contacted", align: "right", meta: true, width: "100px", render: (row) => row.contacted },
                      { key: "replied", header: "Replied", align: "right", meta: true, width: "88px", render: (row) => row.replied },
                    ]}
                  />
                )}
              </Card>

              <Card title="By approach" sub="Which angles actually got answers">
                {data.angles.length === 0 ? (
                  <Empty title="No sent emails yet" />
                ) : (
                  <ResponsiveDataList
                    rows={data.angles}
                    getKey={(row) => row.angle}
                    ariaLabel="Performance by approach"
                    columns={[
                      { key: "angle", header: "Angle", primary: true, render: (row) => row.angle },
                      { key: "sent", header: "Sent", align: "right", side: true, meta: true, width: "76px", render: (row) => row.sent },
                      { key: "replied", header: "Replied", align: "right", meta: true, width: "88px", render: (row) => row.replied },
                    ]}
                  />
                )}
              </Card>
            </div>

            {insight && (
              <div ref={resultsRef} className={highlightResults ? "analysis-highlight" : ""}>
                <Card
                  title="AI performance review"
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
                            {recommendation.priority}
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
