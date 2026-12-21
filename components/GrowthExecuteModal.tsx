"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { usePersistedPageState } from "@/lib/usePersistedPageState";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Loader2,
  RotateCcw,
  ShieldCheck,
  Trash2,
  UserCheck,
} from "lucide-react";
import { useAuth } from "./AuthProvider";
import { Badge, Banner, EmptyState, Field, Modal } from "./ui";
import { SegmentedTabs } from "./ui/SegmentedTabs";
import { useToast } from "./Feedback";
import { authedPost, errorMessage } from "@/lib/client";
import { runWithAutoRetry } from "@/lib/resilience/client-runner";
import type {
  ExecutedCampaignBlueprint,
  ExecutedProspect,
  GrowthExecuteStage,
  GrowthProfile,
  GrowthRecommendation,
} from "@/lib/growth-advisor";
import { commitExecutedCampaign } from "@/lib/store";
import type { Settings } from "@/lib/types";

interface GrowthExecuteModalProps {
  open: boolean;
  onClose: () => void;
  recommendation?: GrowthRecommendation | null;
  overallStrategy?: string;
  profile: GrowthProfile;
  knowledgeDigest: string;
  settings: Settings;
  existingEmails: string[];
  onCampaignCreated?: (campaignId: string) => void;
}

const PROGRESS_STEPS: { key: GrowthExecuteStage; label: string }[] = [
  { key: "strategy", label: "Checking the offer fits and planning searches" },
  { key: "discover", label: "Searching public sources for prospects" },
  { key: "inspect", label: "Inspecting websites and verifying email domains" },
  { key: "score_and_build", label: "Scoring prospects and drafting opening lines" },
];

export function GrowthExecuteModal({
  open,
  onClose,
  recommendation,
  overallStrategy,
  profile,
  knowledgeDigest,
  settings,
  existingEmails,
  onCampaignCreated,
}: GrowthExecuteModalProps) {
  const { user } = useAuth();
  const toast = useToast();

  const [generating, setGenerating] = useState(false);
  const [activeStage, setActiveStage] = usePersistedPageState<GrowthExecuteStage>(
    "growth:execute_stage",
    "strategy",
  );
  const [completedStages, setCompletedStages] = usePersistedPageState<GrowthExecuteStage[]>(
    "growth:execute_completed",
    [],
  );
  const [stepSummaries, setStepSummaries] = useState<Partial<Record<GrowthExecuteStage, string>>>({});
  const [failedStage, setFailedStage] = useState<GrowthExecuteStage | null>(null);
  const [runId, setRunId] = usePersistedPageState<string | null>("growth:execute_run", null);
  const [error, setError] = useState<string | null>(null);
  const [blueprint, setBlueprint] = useState<ExecutedCampaignBlueprint | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedResult, setSavedResult] = useState<{
    campaignId: string;
    campaignName: string;
    leadsCreated: number;
    draftsCreated: number;
  } | null>(null);
  const [activeTab, setActiveTab] = useState<"prospects" | "plan">("prospects");
  // One pipeline/save at a time; a second click must not start a parallel
  // run whose results overwrite the first.
  const busyRef = useRef(false);

  const runPipeline = async (startFrom: GrowthExecuteStage = "strategy") => {
    if (busyRef.current) return;
    busyRef.current = true;
    setGenerating(true);
    setError(null);
    setFailedStage(null);
    if (startFrom === "strategy") {
      setBlueprint(null);
      setSavedResult(null);
      setCompletedStages([]);
      setStepSummaries({});
      setRunId(null);
    }

    const startIndex = Math.max(0, PROGRESS_STEPS.findIndex((s) => s.key === startFrom));
    let currentRunId = startFrom === "strategy" ? null : runId;

    try {
      for (let i = startIndex; i < PROGRESS_STEPS.length; i++) {
        const stage = PROGRESS_STEPS[i].key;
        setActiveStage(stage);

        // A staged Growth Advisor step retries automatically on a transient
        // provider/timeout failure instead of parking the whole plan.
        const res = await runWithAutoRetry({
          label: `Growth Advisor · ${stage}`,
          execute: () =>
            authedPost<{
              runId: string;
              summary: string;
              blueprint?: ExecutedCampaignBlueprint;
            }>("/api/ai/growth-execute", {
              stage,
              runId: currentRunId ?? undefined,
              recommendation: recommendation ?? null,
              overallStrategy,
              profile,
              knowledgeDigest,
              settings,
              existingEmails,
            }),
        });

        currentRunId = res.runId || currentRunId;
        if (currentRunId) setRunId(currentRunId);

        setStepSummaries((prev) => ({ ...prev, [stage]: res.summary }));
        setCompletedStages((prev) => (prev.includes(stage) ? prev : [...prev, stage]));

        if (stage === "score_and_build" && res.blueprint) {
          setBlueprint(res.blueprint);
        }
      }
    } catch (err) {
      setFailedStage(PROGRESS_STEPS.find((s) => s.key === activeStage)?.key ?? startFrom);
      setError(errorMessage(err));
    } finally {
      busyRef.current = false;
      setGenerating(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    const t = window.setTimeout(() => {
      if (cancelled) return;
      if (open) {
        void runPipeline("strategy");
      } else {
        setBlueprint(null);
        setError(null);
        setSavedResult(null);
        setFailedStage(null);
        setRunId(null);
      }
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, recommendation?.id]);

  const toggleProspect = (id: string) => {
    setBlueprint((prev) =>
      prev
        ? {
            ...prev,
            prospects: prev.prospects.map((p) => (p.id === id ? { ...p, selected: !p.selected } : p)),
          }
        : null,
    );
  };

  const removeProspect = (id: string) => {
    setBlueprint((prev) =>
      prev
        ? {
            ...prev,
            prospects: prev.prospects.filter((p) => p.id !== id),
          }
        : null,
    );
  };

  const updateProspectField = (id: string, field: keyof ExecutedProspect, value: string) => {
    setBlueprint((prev) =>
      prev
        ? {
            ...prev,
            prospects: prev.prospects.map((p) => (p.id === id ? { ...p, [field]: value } : p)),
          }
        : null,
    );
  };

  const handleApproveAndSave = async () => {
    if (!blueprint || busyRef.current) return;
    if (blueprint.prospects.filter((prospect) => prospect.selected).length === 0) {
      setError("Select at least one prospect before creating the campaign.");
      return;
    }
    busyRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const res = await commitExecutedCampaign(user.uid, blueprint);
      setSavedResult({
        campaignId: res.campaign.id,
        campaignName: res.campaign.name,
        leadsCreated: res.leadsCreated,
        draftsCreated: res.draftsCreated,
      });
      toast.success(
        "Campaign ready for review",
        `Created "${res.campaign.name}" with ${res.leadsCreated} prospects and ${res.draftsCreated} drafts awaiting approval.`,
      );
      onCampaignCreated?.(res.campaign.id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      busyRef.current = false;
      setSaving(false);
    }
  };

  const selectedCount = blueprint?.prospects.filter((p) => p.selected).length ?? 0;

  return (
    <Modal
      open={open}
      onClose={onClose}
      closeDisabled={generating || saving}
      title={recommendation ? recommendation.title : "Turn the plan into a campaign"}
      large
    >
      <div className="stack" style={{ gap: 14 }}>
        {generating && (
          <div
            style={{
              padding: "24px 18px",
              borderRadius: 12,
              border: "1px solid var(--line)",
              background: "var(--surface-2)",
            }}
          >
            <div className="row" style={{ gap: 10, marginBottom: 14 }}>
              <Loader2 size={18} className="spin" style={{ color: "var(--accent)" }} />
              <div>
                <div className="strong" style={{ fontSize: 14 }}>
                  Building the campaign and finding prospects…
                </div>
                <div className="tiny muted">
                  Public sources only, ranked by how likely each prospect is to buy. Nothing is saved until you approve it below.
                </div>
              </div>
            </div>
            <div className="stack" style={{ gap: 8 }}>
              {PROGRESS_STEPS.map((st, idx) => {
                const done = completedStages.includes(st.key);
                const active = !done && activeStage === st.key;
                const activeIdx = PROGRESS_STEPS.findIndex((x) => x.key === activeStage);
                const summary = stepSummaries[st.key];
                return (
                  <div
                    key={st.key}
                    className="row"
                    style={{
                      gap: 8,
                      fontSize: 12.5,
                      opacity: !done && idx > activeIdx ? 0.45 : 1,
                      color: active ? "var(--ink)" : "var(--muted)",
                      fontWeight: active ? 600 : 400,
                      justifyContent: "space-between",
                    }}
                  >
                    <div className="row" style={{ gap: 8 }}>
                      {done ? (
                        <CheckCircle2 size={14} style={{ color: "var(--accent)", flexShrink: 0 }} />
                      ) : active ? (
                        <Loader2 size={14} className="spin" style={{ color: "var(--accent)", flexShrink: 0 }} />
                      ) : (
                        <span style={{ width: 14, height: 14, borderRadius: "50%", border: "1px solid var(--line)" }} />
                      )}
                      <span>{summary || st.label}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {error && (
          <Banner tone="bad">
            <div className="stack" style={{ gap: 8 }}>
              <div>{error}</div>
              <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                {failedStage && runId && (
                  <button type="button" className="btn btn-sm btn-primary" disabled={generating || saving} onClick={() => void runPipeline(failedStage)}>
                    <RotateCcw size={13} />
                    Retry this step
                  </button>
                )}
                <button type="button" className="btn btn-sm" disabled={generating || saving} onClick={() => void runPipeline("strategy")}>
                  <RotateCcw size={13} />
                  Start over
                </button>
              </div>
            </div>
          </Banner>
        )}

        {savedResult && (
          <Banner tone="ok">
            <div className="stack" style={{ gap: 8 }}>
              <div className="strong">Campaign saved. Nothing has been sent.</div>
              <div className="tiny">
                <strong>{savedResult.campaignName}</strong> now has{" "}
                <strong>{savedResult.leadsCreated}</strong> prospects and{" "}
                <strong>{savedResult.draftsCreated}</strong> drafts waiting in Email review.
              </div>
              <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 4 }}>
                <Link href="/review" className="btn btn-primary btn-sm" onClick={onClose}>
                  Review drafts
                </Link>
                <Link href="/campaigns" className="btn btn-sm" onClick={onClose}>
                  Open campaign
                </Link>
                <Link href="/leads" className="btn btn-ghost btn-sm" onClick={onClose}>
                  View leads
                </Link>
              </div>
            </div>
          </Banner>
        )}

        {blueprint && !savedResult && (
          <>
            <Banner tone="info">
              <div className="row" style={{ gap: 8, alignItems: "flex-start" }}>
                <ShieldCheck size={16} style={{ flexShrink: 0, marginTop: 2 }} />
                <div className="tiny">
                  <strong>Review before saving.</strong> Edit the plan or any prospect below. Emails are saved as
                  drafts in <strong>Email review</strong>; nothing is sent until you approve each one.
                </div>
              </div>
            </Banner>

            <SegmentedTabs
              ariaLabel="Campaign review sections"
              value={activeTab}
              onChange={setActiveTab}
              options={[
                {
                  value: "prospects" as const,
                  label: `Prospects (${selectedCount} of ${blueprint.prospects.length} selected)`,
                },
                { value: "plan" as const, label: "Campaign plan" },
              ]}
            />

            {activeTab === "prospects" && (
              <div className="stack" style={{ gap: 10, maxHeight: "52vh", overflowY: "auto", paddingRight: 4 }}>
                {blueprint.prospects.length === 0 ? (
                  <EmptyState
                    title="No verified prospects found"
                    actions={
                      <button type="button" className="btn btn-sm" onClick={() => setActiveTab("plan")}>
                        Adjust the plan
                      </button>
                    }
                  >
                    Nothing public and verifiable matched this search. Widen the location or audience in the
                    campaign plan and regenerate, or add prospects by hand later.
                  </EmptyState>
                ) : (
                  blueprint.prospects.map((prospect) => (
                    <div
                      key={prospect.id}
                      style={{
                        border: `1px solid ${prospect.selected ? "var(--accent)" : "var(--line)"}`,
                        borderRadius: 10,
                        padding: 12,
                        background: prospect.selected ? "var(--surface)" : "var(--surface-2)",
                        opacity: prospect.selected ? 1 : 0.72,
                      }}
                    >
                      <div className="row" style={{ justifyContent: "space-between", alignItems: "flex-start", gap: 10 }}>
                        <label className="row" style={{ gap: 8, cursor: "pointer", flex: 1 }}>
                          <input
                            type="checkbox"
                            disabled={saving}
                            checked={prospect.selected}
                            onChange={() => toggleProspect(prospect.id)}
                          />
                          <div>
                            <div className="strong" style={{ fontSize: 13.5 }}>
                              {prospect.business}
                            </div>
                            <div className="tiny muted">
                              {prospect.industry} · {prospect.location}
                            </div>
                          </div>
                        </label>

                        <div className="row" style={{ gap: 6, flexShrink: 0, alignItems: "center", flexWrap: "wrap" }}>
                          {prospect.email && (
                            <Badge tone={prospect.mxVerified ? "ok" : "warn"}>
                              {prospect.emailType === "direct" ? "Direct inbox" : "Role inbox"}
                              {prospect.mxVerified ? " · MX verified" : ""}
                            </Badge>
                          )}
                          {prospect.phone && <Badge tone="info">{prospect.phone}</Badge>}
                          <Badge
                            tone={
                              prospect.buyingIntentLevel === "high"
                                ? "ok"
                                : prospect.buyingIntentLevel === "medium"
                                  ? "warn"
                                  : undefined
                            }
                          >
                            {prospect.buyingIntentScore} / 100 · {prospect.buyingIntentLevel} intent
                          </Badge>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm btn-icon"
                            disabled={saving}
                            onClick={() => removeProspect(prospect.id)}
                            title="Remove prospect"
                            aria-label={`Remove ${prospect.business}`}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>

                      {/* Buying Intent Reasoning & Signals */}
                      <div
                        style={{
                          marginTop: 8,
                          padding: "8px 10px",
                          borderRadius: 8,
                          background: "var(--surface-2)",
                          fontSize: 12,
                        }}
                      >
                        <div className="strong" style={{ fontSize: 11.5, marginBottom: 3 }}>
                          Why they may buy
                        </div>
                        <div>{prospect.buyingIntentReasoning}</div>
                        {prospect.signals.length > 0 && (
                          <div className="row" style={{ gap: 6, flexWrap: "wrap", marginTop: 6 }}>
                            {prospect.signals.map((sig, sIdx) => (
                              <span
                                key={sIdx}
                                className="tiny"
                                title={sig.evidence}
                                style={{
                                  padding: "2px 7px",
                                  borderRadius: 6,
                                  border: "1px solid var(--line)",
                                  background: "var(--surface)",
                                }}
                              >
                                {sig.signal}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Editable Contact Info */}
                      <div className="grid grid-3" style={{ gap: 8, marginTop: 10 }}>
                        <Field label="Decision maker">
                          <input
                            className="input"
                            value={prospect.contactName}
                            onChange={(e) => updateProspectField(prospect.id, "contactName", e.target.value)}
                            placeholder="Not found"
                          />
                        </Field>
                        <Field label="Role">
                          <input
                            className="input"
                            value={prospect.role}
                            onChange={(e) => updateProspectField(prospect.id, "role", e.target.value)}
                            placeholder="Founder, manager…"
                          />
                        </Field>
                        <Field label="Business email" hint="No draft is written without one.">
                          <input
                            className="input"
                            value={prospect.email}
                            onChange={(e) => updateProspectField(prospect.id, "email", e.target.value)}
                            placeholder="Not found"
                          />
                        </Field>
                      </div>

                      {/* Source & Compliance */}
                      <div
                        className="row"
                        style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8, marginTop: 8 }}
                      >
                        <div className="row tiny muted" style={{ gap: 6, flexWrap: "wrap" }}>
                          <UserCheck size={12} />
                          <span>{prospect.complianceNote}</span>
                          {prospect.socials?.slice(0, 3).map((soc, idx) => (
                            <a
                              key={idx}
                              href={soc.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              style={{ color: "var(--accent-ink)" }}
                            >
                              {soc.platform}
                            </a>
                          ))}
                        </div>
                        {prospect.sourceUrl && (
                          <a
                            href={prospect.sourceUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="tiny row"
                            style={{ gap: 4, color: "var(--accent-ink)" }}
                          >
                            Source ({prospect.sourceDate}) <ExternalLink size={11} />
                          </a>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

            {activeTab === "plan" && (
              <div className="stack" style={{ gap: 10, maxHeight: "52vh", overflowY: "auto", paddingRight: 4 }}>
                <div className="grid grid-2" style={{ gap: 10 }}>
                  <Field label="Campaign name">
                    <input
                      className="input"
                      value={blueprint.campaignName}
                      onChange={(e) => setBlueprint({ ...blueprint, campaignName: e.target.value })}
                    />
                  </Field>
                  <Field label="Channel and timing">
                    <input
                      className="input"
                      value={blueprint.channel}
                      onChange={(e) => setBlueprint({ ...blueprint, channel: e.target.value })}
                    />
                  </Field>
                </div>

                <div className="grid grid-2" style={{ gap: 10 }}>
                  <Field label="Target location">
                    <input
                      className="input"
                      value={blueprint.targetLocation}
                      onChange={(e) => setBlueprint({ ...blueprint, targetLocation: e.target.value })}
                    />
                  </Field>
                  <Field label="Audience">
                    <input
                      className="input"
                      value={blueprint.targetAudience}
                      onChange={(e) => setBlueprint({ ...blueprint, targetAudience: e.target.value })}
                    />
                  </Field>
                </div>

                <div className="grid grid-2" style={{ gap: 10 }}>
                  <Field label="Campaign goal">
                    <input
                      className="input"
                      value={blueprint.goal}
                      onChange={(e) => setBlueprint({ ...blueprint, goal: e.target.value })}
                    />
                  </Field>
                  <Field label="Daily send limit">
                    <input
                      className="input"
                      type="number"
                      min={1}
                      max={100}
                      value={blueprint.schedule.dailyLimit}
                      onChange={(e) =>
                        setBlueprint({
                          ...blueprint,
                          schedule: { ...blueprint.schedule, dailyLimit: Number(e.target.value) || 20 },
                        })
                      }
                    />
                  </Field>
                </div>

                <Field label="Angle and opening line">
                  <textarea
                    className="textarea"
                    rows={2}
                    value={`${blueprint.messagingAngle}\nHook: ${blueprint.hook}`}
                    onChange={(e) => setBlueprint({ ...blueprint, messagingAngle: e.target.value })}
                  />
                </Field>

                <Field label="Email subject line">
                  <input
                    className="input"
                    value={blueprint.subjectLine}
                    onChange={(e) => setBlueprint({ ...blueprint, subjectLine: e.target.value })}
                  />
                </Field>

                <Field label="Sample email" hint="Written in the voice from your knowledge base.">
                  <textarea
                    className="textarea"
                    rows={5}
                    value={blueprint.sampleEmailBody}
                    onChange={(e) => setBlueprint({ ...blueprint, sampleEmailBody: e.target.value })}
                  />
                </Field>

                <div
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    border: "1px solid var(--line)",
                    background: "var(--surface-2)",
                  }}
                >
                  <div className="strong tiny" style={{ marginBottom: 4 }}>
                    <AlertTriangle size={12} style={{ verticalAlign: "middle", marginRight: 5 }} />
                    Privacy and anti-spam checks
                  </div>
                  <ul className="tiny muted" style={{ paddingLeft: 18, margin: 0 }}>
                    {blueprint.complianceChecklist.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                </div>
              </div>
            )}

            <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 10, marginTop: 6 }}>
              <button type="button" className="btn btn-ghost" onClick={onClose} disabled={saving || generating}>
                Cancel
              </button>
              <div className="row" style={{ gap: 8 }}>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void runPipeline("strategy")}
                  disabled={saving || generating}
                >
                  <RotateCcw size={13} />
                  Regenerate
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void handleApproveAndSave()}
                  disabled={saving || generating || selectedCount === 0}
                  title={selectedCount === 0 ? "Select at least one prospect first" : undefined}
                >
                  {saving ? "Saving…" : selectedCount === 0 ? "Select a prospect to continue" : `Create campaign (${selectedCount} selected)`}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
