"use client";

import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Globe,
  Play,
  RefreshCw,
  RotateCcw,
  TrendingUp,
} from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { formatApproxEta } from "@/components/BackgroundJobsBar";
import { GrowthProfileForm } from "@/components/GrowthProfileForm";
import { Badge, Banner, Card, EmptyState, LoadingState } from "@/components/ui";
import { SegmentedTabs } from "@/components/ui/SegmentedTabs";
import { fmtDay } from "@/lib/format";
import { WorkspaceHeader } from "@/components/ui/WorkspaceHeader";
import { GrowthExecuteModal } from "@/components/GrowthExecuteModal";
import { NarratorControl } from "@/components/NarratorControl";
import { useConfirm, useToast } from "@/components/Feedback";
import {
  CATEGORY_LABELS,
  type GrowthRecommendation,
  type RecommendationCategory,
} from "@/lib/growth-advisor";
import { useGrowthAdvisor } from "@/lib/useGrowthAdvisor";
import { usePersistedPageState } from "@/lib/usePersistedPageState";

function GrowthAdvisorContent() {
  const { user } = useAuth();
  const toast = useToast();
  const confirmDialog = useConfirm();
  const [clearingReport, setClearingReport] = useState(false);
  const searchParams = useSearchParams();
  const highlightId = searchParams.get("highlight");

  const {
    profile,
    profileDirty,
    discardProfileChanges,
    setProfile,
    updateProfile,
    settings,
    knowledgeDigest,
    existingEmails,
    report,
    researchJob,
    syncSourceNote,
    completeness,
    loading,
    researching,
    savingProfile,
    error,
    loadError,
    reload,
    runResearch,
    clearReport,
  } = useGrowthAdvisor(user.uid, { autoResearch: false });

  const [categoryFilter, setCategoryFilter] = usePersistedPageState<"all" | RecommendationCategory>(
    "growth:category",
    "all",
  );
  const [profileExpandedOverride, setProfileExpanded] = useState<boolean | null>(null);
  const [executeRec, setExecuteRec] = useState<GrowthRecommendation | null>(null);
  const [executeOpen, setExecuteOpen] = useState(false);
  // The chosen play survives navigation and refresh, alongside the thesis.
  const [selectedPlayId, setSelectedPlayId] = usePersistedPageState<string | null>(
    "growth:selected_play",
    null,
  );

  const profileExpanded = profileExpandedOverride ?? (!loading && !completeness.complete);

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await updateProfile(profile, false);
      toast.success("Business profile saved", "Start research when you are ready — nothing runs until you press it.");
      setProfileExpanded(false);
    } catch {
      // error already exposed via hook
    }
  };

  const openExecute = (rec: GrowthRecommendation | null) => {
    setExecuteRec(rec);
    setExecuteOpen(true);
  };

  const filteredRecs =
    report?.recommendations.filter((r) => categoryFilter === "all" || r.category === categoryFilter) ?? [];

  if (loading) {
    return (
      <main className="page">
        <WorkspaceHeader
          eyebrow="Strategy"
          title="Growth Advisor"
          summary="Market research for your offer, turned into campaigns you can run."
        />
        <Card>
          <LoadingState label="Loading your profile and last report…" lines={4} />
        </Card>
      </main>
    );
  }

  return (
    <main className="page">
      <WorkspaceHeader
        eyebrow="Strategy"
        title="Growth Advisor"
        summary="Market research for your offer, price point and location — turned into campaigns you can run. Research only runs when you start it."
        primary={
          report ? (
            <button type="button" className="btn btn-sm btn-primary" onClick={() => openExecute(null)}>
              <Play size={13} aria-hidden="true" />
              Turn plan into a campaign
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => void runResearch({ force: true })}
              disabled={researching || !completeness.complete}
              title={completeness.complete ? undefined : "Complete your business profile first"}
            >
              <Play size={13} aria-hidden="true" />
              {researching ? "Researching…" : "Start research"}
            </button>
          )
        }
        secondary={
          report ? (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void runResearch({ force: true })}
              disabled={researching || !completeness.complete}
            >
              <RefreshCw size={13} className={researching ? "spin" : ""} aria-hidden="true" />
              {researching ? "Researching…" : "Run research again"}
            </button>
          ) : (
            <button type="button" className="btn btn-sm" onClick={() => setProfileExpanded(true)}>
              Edit profile
            </button>
          )
        }
        more={
          report
            ? [
                {
                  label: clearingReport ? "Clearing analysis…" : "Start a new analysis",
                  section: "Analysis",
                  disabled: clearingReport || researching,
                  onSelect: () => {
                    void (async () => {
                      const ok = await confirmDialog({
                        title: "Start a new analysis?",
                        message: "The current report and recommendations are deleted. Your business profile stays. This cannot be undone.",
                        confirmLabel: "Delete report",
                        tone: "bad",
                      });
                      if (!ok) return;
                      setClearingReport(true);
                      try {
                        await clearReport();
                        setExecuteOpen(false);
                        setSelectedPlayId(null);
                        toast.success("Ready for a fresh analysis", "Press Start research when you want a new report. Nothing runs until then.");
                      } catch (err) {
                        toast.error("Could not clear the analysis", err instanceof Error ? err.message : "Try again.");
                      } finally {
                        setClearingReport(false);
                      }
                    })();
                  },
                },
              ]
            : []
        }
      />

      <div className="stack" style={{ gap: 16 }}>
        {/* Profile completeness prompt / inline editor */}
        <Card
          title="Business profile"
          sub={
            completeness.complete
              ? `${profile.industry || "Business profile"} · ${profile.priceRange || "Offer configured"} · ${profile.location || "Market set"}`
              : `Profile ${completeness.score}% complete. Add the missing details so research can be specific to your business.`
          }
          actions={
            <div className="row" style={{ gap: 8 }}>
              <Badge tone={completeness.complete ? "ok" : "warn"}>
                {completeness.complete ? "Ready" : `${completeness.missingFields.length} field${completeness.missingFields.length === 1 ? "" : "s"} missing`}
              </Badge>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setProfileExpanded(!profileExpanded)}
                aria-expanded={profileExpanded}
              >
                {profileExpanded ? (
                  <>
                    Hide <ChevronUp size={13} />
                  </>
                ) : (
                  <>
                    Edit profile <ChevronDown size={13} />
                  </>
                )}
              </button>
            </div>
          }
        >
          {!completeness.complete && !profileExpanded && (
            <Banner tone="warn">
              <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                <span>
                  Still needed: <strong>{completeness.missingFields.join(", ")}</strong>. Research stays off until
                  the profile is complete.
                </span>
                <button type="button" className="btn btn-sm btn-primary" onClick={() => setProfileExpanded(true)}>
                  Complete profile
                </button>
              </div>
            </Banner>
          )}

          {profileDirty && (
            <Banner tone="warn">
              You have unsaved profile changes. Research uses your last saved profile until you
              press Save profile; Cancel throws the edits away.
            </Banner>
          )}
          {profileExpanded && (
            <GrowthProfileForm
              profile={profile}
              onChange={setProfile}
              onSave={handleSaveProfile}
              onCancel={() => { discardProfileChanges(); setProfileExpanded(false); }}
              saving={savingProfile}
              completenessScore={completeness.score}
              missingFields={completeness.missingFields}
              syncSourceNote={syncSourceNote}
            />
          )}
        </Card>

        {/* Live Background Research Progress & Errors */}
        {researching && (
          <Card
            title="Research in progress"
            sub={
              researchJob
                ? `${researchJob.progressPct}% done${formatApproxEta(researchJob.estimatedSecondsRemaining) ? ` · ${formatApproxEta(researchJob.estimatedSecondsRemaining)}` : ""}`
                : "Starting…"
            }
          >
            <div className="stack" style={{ gap: 12 }}>
              <div className="row" style={{ gap: 12, alignItems: "center" }}>
                <div style={{ flex: 1 }}>
                  <div className="strong tiny">
                    {researchJob?.currentStep || "Searching for businesses like yours"}
                  </div>
                  <div className="tiny muted">
                    You can leave this page. Research continues in the background and the report is saved to your account.
                  </div>
                </div>
              </div>

              <div
                className="progress-track"
                role="progressbar"
                aria-label="Research progress"
                aria-valuenow={researchJob?.progressPct ?? 12}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <span style={{ width: `${researchJob?.progressPct ?? 12}%` }} />
              </div>

              {researchJob && researchJob.steps.length > 0 && (
                <div className="grid grid-2" style={{ gap: 8 }}>
                  {researchJob.steps.map((st) => (
                    <div
                      key={st.key}
                      className="row"
                      style={{
                        justifyContent: "space-between",
                        padding: "6px 10px",
                        borderRadius: 8,
                        border: "1px solid var(--line-soft)",
                        background: "var(--surface-2)",
                      }}
                    >
                      <span className="tiny">{st.label}</span>
                      <Badge
                        tone={
                          st.status === "done"
                            ? "ok"
                            : st.status === "in_progress"
                              ? "info"
                              : st.status === "failed"
                                ? "bad"
                                : undefined
                        }
                      >
                        {st.status === "in_progress"
                          ? "Working"
                          : st.status === "done"
                            ? "Done"
                            : st.status === "failed"
                              ? "Failed"
                              : "Queued"}
                      </Badge>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Card>
        )}

        {loadError && (
          <Banner tone="bad">
            <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
              <span>Your Growth Advisor data could not load: {loadError}</span>
              <button type="button" className="btn btn-sm" onClick={() => void reload()}>
                <RotateCcw size={13} />
                Reload
              </button>
            </div>
          </Banner>
        )}

        {error && (
          <Banner tone="bad">
            <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
              <span>{error}</span>
              <button type="button" className="btn btn-sm" onClick={() => void runResearch({ force: true })}>
                <RotateCcw size={13} />
                Retry research
              </button>
            </div>
          </Banner>
        )}

        {/* Overall Strategy Banner */}
        {report && (
          <Card
            title="Growth thesis"
            sub={`Researched ${fmtDay(report.generatedAt)} · From your knowledge base, pipeline and current market sources`}
            actions={
              <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                <NarratorControl
                  text={`Overall Growth Strategy: ${report.overallStrategy}. Top recommendation: ${report.recommendations[0]?.title ?? ""}. ${report.recommendations[0]?.summary ?? ""}`}
                />
                <button type="button" className="btn btn-primary btn-sm" onClick={() => openExecute(null)}>
                  <Play size={12} aria-hidden="true" />
                  Turn into a campaign
                </button>
              </div>
            }
          >
            <p style={{ margin: "0 0 12px", fontSize: 13.8, lineHeight: 1.6 }}>{report.overallStrategy}</p>
            {report.sources.length > 0 && (
              <div className="row" style={{ flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                <span className="tiny muted row" style={{ gap: 4 }}>
                  <Globe size={12} />
                  Sources:
                </span>
                {report.sources.slice(0, 6).map((src, i) => (
                  <a
                    key={i}
                    href={src.uri}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="tiny row"
                    style={{
                      gap: 4,
                      padding: "2px 8px",
                      borderRadius: 6,
                      border: "1px solid var(--line)",
                      color: "var(--accent-ink)",
                      background: "var(--surface-2)",
                      maxWidth: 220,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{src.title || src.uri}</span>
                    <ExternalLink size={10} style={{ flexShrink: 0 }} />
                  </a>
                ))}
              </div>
            )}
          </Card>
        )}

        {/* 2. What's saturated and what to avoid */}
        {report?.saturatedAngles && report.saturatedAngles.length > 0 && (
          <Card
            title="Angles to avoid"
            sub="Overused pitches in your market, and what to say instead."
          >
            <div className="grid grid-2" style={{ gap: 10 }}>
              {report.saturatedAngles.map((item, idx) => (
                <div
                  key={idx}
                  style={{
                    padding: "10px 12px",
                    borderRadius: 9,
                    border: "1px solid var(--line-soft)",
                    background: "var(--surface-2)",
                  }}
                >
                  <div className="strong" style={{ fontSize: 13, marginBottom: 4 }}>
                    Avoid: {item.angle}
                  </div>
                  <p className="tiny muted" style={{ margin: "0 0 6px", lineHeight: 1.45 }}>
                    {item.whySaturated}
                  </p>
                  <p className="tiny" style={{ margin: 0, lineHeight: 1.45 }}>
                    <strong>Instead:</strong> {item.whatToDoInstead}
                  </p>
                  {item.sourceUrl && (
                    <a
                      href={item.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="tiny row"
                      style={{ gap: 4, color: "var(--accent-ink)", marginTop: 6 }}
                    >
                      {item.sourceTitle || item.sourceUrl} <ExternalLink size={10} />
                    </a>
                  )}
                </div>
              ))}
            </div>
          </Card>
        )}

        {/* 1. Live Market Pulse + 2. Candid Pipeline Diagnosis */}
        {report && (report.marketPulse?.length || report.pipelineDiagnosis) && (
          <div className="grid grid-2" style={{ gap: 14 }}>
            {report.marketPulse && report.marketPulse.length > 0 && (
              <Card
                title="Market signals"
                sub="Current signals affecting buyers in your field, with sources."
              >
                <div className="stack" style={{ gap: 10 }}>
                  {report.marketPulse.map((item, idx) => (
                    <div
                      key={idx}
                      style={{
                        padding: "9px 11px",
                        borderRadius: 8,
                        border: "1px solid var(--line-soft)",
                        background: "var(--surface-2)",
                      }}
                    >
                      <div className="strong" style={{ fontSize: 13, marginBottom: 4 }}>
                        {item.trend}
                      </div>
                      <p className="tiny muted" style={{ margin: "0 0 6px", lineHeight: 1.45 }}>
                        {item.whyNow}
                      </p>
                      {item.sourceUrl && (
                        <a
                          href={item.sourceUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="tiny row"
                          style={{ gap: 4, color: "var(--accent-ink)" }}
                        >
                          {item.sourceTitle || item.sourceUrl} <ExternalLink size={10} />
                        </a>
                      )}
                    </div>
                  ))}
                </div>
              </Card>
            )}

            {report.pipelineDiagnosis && (
              <Card
                title="Pipeline diagnosis"
                sub="Based on your leads, replies and knowledge base."
                actions={
                  report.pipelineDiagnosis.untouchedLeadsCount > 0 ? (
                    <Badge tone="warn">
                      {report.pipelineDiagnosis.untouchedLeadsCount} untouched prospect
                      {report.pipelineDiagnosis.untouchedLeadsCount === 1 ? "" : "s"}
                    </Badge>
                  ) : undefined
                }
              >
                <div className="stack" style={{ gap: 10 }}>
                  <p style={{ margin: 0, fontSize: 13.2, lineHeight: 1.55 }}>{report.pipelineDiagnosis.summary}</p>
                  {report.pipelineDiagnosis.strengths.length > 0 && (
                    <div>
                      <div className="label" style={{ marginBottom: 4 }}>What is working</div>
                      <ul className="tiny" style={{ paddingLeft: 16, margin: 0 }}>
                        {report.pipelineDiagnosis.strengths.map((s, i) => (
                          <li key={i}>{s}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {report.pipelineDiagnosis.bottlenecks.length > 0 && (
                    <div>
                      <div className="label" style={{ marginBottom: 4 }}>Bottlenecks</div>
                      <ul className="tiny muted" style={{ paddingLeft: 16, margin: 0 }}>
                        {report.pipelineDiagnosis.bottlenecks.map((b, i) => (
                          <li key={i}>{b}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {report.pipelineDiagnosis.quickWinAction && (
                    <Banner tone="info">
                      <strong>Quickest win:</strong> {report.pipelineDiagnosis.quickWinAction}
                    </Banner>
                  )}
                </div>
              </Card>
            )}
          </div>
        )}

        {/* 3. Top 3 Ranked Growth Plays */}
        {report?.topPlays && report.topPlays.length > 0 && (
          <Card
            title="Recommended plays"
            sub="Ranked by likely return. Pick one to build a campaign around it."
          >
            <div className="grid grid-3" style={{ gap: 12 }}>
              {report.topPlays.map((play) => {
                const matchedRec =
                  report.recommendations.find((r) => r.id === play.linkedRecommendationId) ??
                  report.recommendations[Math.max(0, play.rank - 1)] ??
                  null;
                return (
                  <div
                    key={play.rank}
                    className="stack"
                    style={{
                      gap: 8,
                      padding: 12,
                      borderRadius: 10,
                      border: selectedPlayId === play.linkedRecommendationId ? "1px solid var(--accent)" : "1px solid var(--line)",
                      background: "var(--surface-2)",
                      justifyContent: "space-between",
                    }}
                  >
                    <div className="stack" style={{ gap: 6 }}>
                      <div className="row" style={{ justifyContent: "space-between", gap: 6 }}>
                        <Badge tone="ok">#{play.rank}</Badge>
                        <span className="tiny muted">{play.realisticWeeklyTarget}</span>
                      </div>
                      <div className="strong" style={{ fontSize: 13.6 }}>{play.title}</div>
                      <div className="tiny">
                        <span className="muted">Target:</span> <strong>{play.microNiche}</strong> · {play.geoFocus}
                      </div>
                      <div className="tiny muted"><strong>Why now.</strong> {play.whyNow}</div>
                      <div className="tiny"><strong>Opening offer.</strong> {play.wedgeOffer}</div>
                      <div className="tiny muted"><strong>Opening line.</strong> {play.openingHook}</div>
                      <div className="tiny muted"><strong>Channels.</strong> {play.channelSequence} {play.referralLoop ? `· ${play.referralLoop}` : ""}</div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      style={{ minHeight: 44 }}
                      onClick={() => {
                        setSelectedPlayId(play.linkedRecommendationId ?? String(play.rank));
                        openExecute(matchedRec);
                      }}
                    >
                      <Play size={12} />
                      Use this play
                    </button>
                  </div>
                );
              })}
            </div>
          </Card>
        )}

        {report && report.recommendations.length > 0 && (
          <div>
            <h2 style={{ fontSize: 17, margin: "4px 0 10px" }}>Recommendations</h2>
            <SegmentedTabs
              ariaLabel="Filter recommendations by category"
              value={categoryFilter}
              onChange={setCategoryFilter}
              options={[
                { value: "all" as const, label: "All", count: report.recommendations.length },
                ...(Object.keys(CATEGORY_LABELS) as RecommendationCategory[])
                  .map((cat) => ({
                    value: cat,
                    label: CATEGORY_LABELS[cat],
                    count: report.recommendations.filter((r) => r.category === cat).length,
                  }))
                  .filter((option) => option.count > 0),
              ]}
            />
          </div>
        )}

        {/* Recommendations List */}
        {!researching && (!report || report.recommendations.length === 0) && !error && (
          <Card
            title="Research has not run yet"
            sub="Opening this page never starts research, and nothing is charged to your AI allowance until you press the button."
          >
            <div className="grid grid-3" style={{ gap: 16, marginBottom: 18 }}>
              {[
                ["1 · Reads your profile", "Your offer, price point, location and knowledge base set the brief."],
                ["2 · Checks the market", "Current web sources, with links, so claims can be checked."],
                ["3 · Ranks the plays", "Recommendations you can turn into a campaign, one at a time."],
              ].map(([heading, body]) => (
                <div key={heading}>
                  <div className="strong" style={{ fontSize: 13.5, marginBottom: 4 }}>
                    {heading}
                  </div>
                  <p className="tiny muted" style={{ margin: 0, lineHeight: 1.55 }}>
                    {body}
                  </p>
                </div>
              ))}
            </div>
            <div className="row" style={{ gap: 10, flexWrap: "wrap", alignItems: "center" }}>
              {completeness.complete ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void runResearch({ force: true })}
                >
                  <Play size={13} aria-hidden="true" />
                  Start research
                </button>
              ) : (
                <button type="button" className="btn btn-primary" onClick={() => setProfileExpanded(true)}>
                  Complete your profile first
                </button>
              )}
              <span className="tiny muted">
                {completeness.complete
                  ? "Runs in the background. You can keep working while it finishes."
                  : `${completeness.missingFields.length} profile field${completeness.missingFields.length === 1 ? "" : "s"} still needed: ${completeness.missingFields.join(", ")}.`}
              </span>
            </div>
          </Card>
        )}

        {report && report.recommendations.length > 0 && filteredRecs.length === 0 && (
          <Card>
            <EmptyState
              title="No recommendations in this category"
              actions={
                <button type="button" className="btn btn-sm" onClick={() => setCategoryFilter("all")}>
                  Show all recommendations
                </button>
              }
            >
              This report has {report.recommendations.length} recommendation
              {report.recommendations.length === 1 ? "" : "s"}, but none in the selected category.
            </EmptyState>
          </Card>
        )}

        <div className="grid grid-2" style={{ gap: 14 }}>
          {filteredRecs.map((rec) => {
            const isHighlighted = highlightId === rec.id;
            return (
              <div
                key={rec.id}
                className={isHighlighted ? "analysis-highlight" : ""}
                style={{ display: "flex" }}
              >
                <Card
                  title={`#${rec.priorityOrder} · ${rec.title}`}
                  sub={CATEGORY_LABELS[rec.category]}
                  actions={
                    <div className="row" style={{ gap: 6 }}>
                      <Badge
                        tone={rec.impact === "high" ? "ok" : rec.impact === "medium" ? "warn" : undefined}
                      >
                        {rec.impact} impact
                      </Badge>
                      <Badge>{rec.confidence}% confidence</Badge>
                    </div>
                  }
                >
                  <div className="stack" style={{ gap: 10 }}>
                    {rec.basedOnAnalytics && (
                      <div className="tiny row" style={{ gap: 5, color: "var(--accent-ink)", fontWeight: 600 }}>
                        <TrendingUp size={12} />
                        Based on your campaign results
                      </div>
                    )}

                    <p style={{ margin: 0, fontSize: 13.4, lineHeight: 1.55 }}>{rec.summary}</p>

                    <div
                      style={{
                        padding: "9px 11px",
                        borderRadius: 8,
                        background: "var(--surface-2)",
                        border: "1px solid var(--line-soft)",
                        fontSize: 12.2,
                      }}
                    >
                      <div style={{ marginBottom: 4 }}>
                        <strong>Why it works.</strong> {rec.reason}
                      </div>
                      <div className="muted">
                        <strong>Evidence.</strong> {rec.evidence}
                      </div>
                      {rec.sourceUrl && (
                        <div style={{ marginTop: 6 }}>
                          <a
                            href={rec.sourceUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="tiny row"
                            style={{ gap: 4, color: "var(--accent-ink)" }}
                          >
                            Source: {rec.sourceTitle || rec.sourceUrl} <ExternalLink size={11} />
                          </a>
                        </div>
                      )}
                    </div>

                    {/* Action Blueprint Preview */}
                    <div
                      className="grid grid-2"
                      style={{
                        gap: 8,
                        fontSize: 11.8,
                        padding: "8px 10px",
                        borderRadius: 8,
                        border: "1px solid var(--line-soft)",
                        background: "var(--surface-2)",
                      }}
                    >
                      <div>
                        <span className="muted">Location</span>{" "}
                        <strong>{rec.suggestedAction.targetLocation}</strong>
                      </div>
                      <div>
                        <span className="muted">Audience</span>{" "}
                        <strong>{rec.suggestedAction.targetIndustry}</strong>
                      </div>
                      <div>
                        <span className="muted">Channel</span>{" "}
                        <strong>
                          {rec.suggestedAction.channel} ({rec.suggestedAction.timing})
                        </strong>
                      </div>
                      <div>
                        <span className="muted">Subject line</span>{" "}
                        <strong>{rec.suggestedAction.subjectLine || rec.suggestedAction.angle}</strong>
                      </div>
                    </div>

                    <div
                      className="row"
                      style={{
                        justifyContent: "space-between",
                        alignItems: "center",
                        flexWrap: "wrap",
                        gap: 8,
                        paddingTop: 6,
                      }}
                    >
                      <NarratorControl
                        text={`${rec.title}. ${rec.summary}. Reason: ${rec.reason}. Evidence: ${rec.evidence}.`}
                      />
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => openExecute(rec)}
                      >
                        <Play size={12} aria-hidden="true" />
                        Turn into a campaign
                      </button>
                    </div>
                  </div>
                </Card>
              </div>
            );
          })}
        </div>
      </div>

      <GrowthExecuteModal
        open={executeOpen}
        onClose={() => setExecuteOpen(false)}
        recommendation={executeRec}
        overallStrategy={report?.overallStrategy}
        profile={profile}
        knowledgeDigest={knowledgeDigest}
        settings={settings}
        existingEmails={existingEmails}
      />
    </main>
  );
}

export default function GrowthAdvisorPage() {
  return (
    <Suspense
      fallback={
        <main className="page">
          <Card>
            <LoadingState label="Loading Growth Advisor…" lines={4} />
          </Card>
        </main>
      }
    >
      <GrowthAdvisorContent />
    </Suspense>
  );
}
