"use client";

import Link from "next/link";
import { WorkspaceHeader } from "@/components/ui/WorkspaceHeader";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Plus, UserPlus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/components/AuthProvider";
import { BatchRunner } from "@/components/Runner";
import { CriteriaForm } from "@/components/CriteriaForm";
import { LocationPicker } from "@/components/LocationPicker";
import { DEFAULT_CRITERIA, INDUSTRY_OPTIONS, criteriaToFocus, type ResearchCriteria } from "@/lib/criteria";
import { prospectDisplayName } from "@/lib/review-queue";
import { EMPTY_GEO, geoSummary, rememberLocation, type GeoSelection } from "@/lib/geo";
import { Badge, Banner, Card, EmptyState, ErrorBanner, Field, LoadingState } from "@/components/ui";
import { MoreActionsMenu, type ActionMenuItem } from "@/components/ui/PageActionBar";
import { confirmDialog, useToast } from "@/components/Feedback";
import { campaignActionsForStatus, campaignCanRunBatches, type CampaignAction } from "@/lib/campaign-status";
import { formatImportReport } from "@/lib/import-report";
import { invalidateDataCache } from "@/lib/db-client";
import { authedPost, errorMessage } from "@/lib/client";
import { runWithAutoRetry } from "@/lib/resilience/client-runner";
import {
  addLeadsToCampaign,
  assignLeadsToCampaign,
  createCampaign,
  deleteCampaign,
  getSettings,
  importSheetRows,
  listCampaigns,
  moveLeadsToCampaign,
  listLeads,
  listMessages,
  listReplies,
  updateCampaignAction,
} from "@/lib/store";
import { fmtDay, label, statusTone } from "@/lib/format";
import { buildLiveKnowledgeDigest } from "@/lib/pipeline-client";
import type { Campaign, CampaignConfig, Lead, Message, Reply } from "@/lib/types";
import { usePersistedPageState } from "@/lib/usePersistedPageState";
import { countLeadBuckets } from "@/lib/lead-counts";
import { isVerifiedSent } from "@/lib/send-counts";

interface Plan {
  name: string;
  summary: string;
  sheet_url: string;
  config: CampaignConfig;
  warnings: string[];
}

const POSITIVE_CLASSES = new Set(["interested", "more_info", "pricing"]);

type NextStep =
  | { kind: "approve"; title: string; hint: string; cta: string }
  | { kind: "resume"; title: string; hint: string; cta: string }
  | { kind: "link"; href: string; title: string; hint: string; cta: string }
  | { kind: "research"; title: string; hint: string; cta: string; count: number }
  | { kind: "qualify"; title: string; hint: string; cta: string; count: number }
  | { kind: "compose"; title: string; hint: string; cta: string; count: number }
  | { kind: "send"; title: string; hint: string; cta: string; count: number; confirmText: string };

type Enriched = Campaign & {
  leads: number;
  researched: number;
  qualified: number;
  queued: number;
  toQualify: number;
  toCompose: number;
  drafted: number;
  sent: number;
  pending: number;
  approvedReady: number;
  replies: number;
  positive: number;
  next: NextStep;
};

export default function CampaignsPage() {
  const { user, workspaceToken, reconnectWorkspace } = useAuth();
  const toast = useToast();
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [replies, setReplies] = useState<Reply[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [instruction, setInstruction] = usePersistedPageState<string>("campaigns:instruction", "");
  const [criteria, setCriteria] = useState<ResearchCriteria>(DEFAULT_CRITERIA);
  const [geo, setGeo] = useState<GeoSelection>(EMPTY_GEO);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [plannerOpen, setPlannerOpen] = useState(false);
  const [startWith, setStartWith] = useState<"unassigned" | "recent" | "empty">("unassigned");
  const [selectedId, setSelectedId] = usePersistedPageState<string>("campaigns:selected", "");
  const fullInstructionRef = useRef("");
  // Idempotent create: if assigning/importing fails after the campaign row
  // exists, retrying reuses that campaign instead of creating a duplicate.
  const createdCampaignRef = useRef<{ planKey: string; campaign: Campaign } | null>(null);
  const [createResumable, setCreateResumable] = useState(false);

  // "Open Campaign →" links (toasts, prospect research) select that campaign.
  const deepLinkHandled = useRef(false);
  useEffect(() => {
    if (deepLinkHandled.current || typeof window === "undefined" || campaigns.length === 0) return;
    const requested = new URLSearchParams(window.location.search).get("campaign");
    if (requested && campaigns.some((c) => c.id === requested)) {
      deepLinkHandled.current = true;
      setSelectedId(requested);
      // Consume the param so manually selecting another campaign sticks.
      const url = new URL(window.location.href);
      url.searchParams.delete("campaign");
      window.history.replaceState(null, "", url.toString());
    }
  }, [campaigns, setSelectedId]);

  const reload = useCallback(async (force = false) => {
    if (force) {
      invalidateDataCache("campaigns");
      invalidateDataCache("leads");
      invalidateDataCache("messages");
      invalidateDataCache("replies");
    }
    setLoading(true);
    setError(null);
    try {
      const [c, l, m, r] = await Promise.all([
        listCampaigns(user.uid),
        listLeads(user.uid),
        listMessages(user.uid),
        listReplies(user.uid),
      ]);
      setCampaigns(c);
      setLeads(l);
      setMessages(m);
      setReplies(r);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [user.uid]);

  useEffect(() => {
    let active = true;
    Promise.all([
      listCampaigns(user.uid),
      listLeads(user.uid),
      listMessages(user.uid),
      listReplies(user.uid),
    ]).then(
      ([c, l, m, r]) => {
        if (!active) return;
        setCampaigns(c);
        setLeads(l);
        setMessages(m);
        setReplies(r);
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
  }, [user.uid]);

  const enriched = useMemo<Enriched[]>(() => {
    return campaigns.map((c) => {
      const campLeads = leads.filter((l) => l.campaign_id === c.id);
      const campLeadIds = new Set(campLeads.map((l) => l.id));
      const campMsgs = messages.filter((m) => m.campaign_id === c.id);
      const campReplies = replies.filter((r) => r.lead_id && campLeadIds.has(r.lead_id));
      const buckets = countLeadBuckets(campLeads);
      const base = {
        ...c,
        leads: campLeads.length,
        researched: buckets.researched,
        qualified: buckets.qualified,
        queued: campLeads.filter((l) => l.status === "queued_research").length,
        toQualify: campLeads.filter((l) => l.status === "researched").length,
        toCompose: campLeads.filter((l) => l.status === "qualified").length,
        drafted: campMsgs.filter((m) => m.kind === "initial" && m.status !== "cancelled").length,
        sent: campMsgs.filter((m) => isVerifiedSent(m)).length,
        pending: campMsgs.filter((m) => m.status === "pending_approval").length,
        approvedReady: campMsgs.filter((m) => m.status === "approved").length,
        replies: campReplies.length,
        positive: campReplies.filter((r) => POSITIVE_CLASSES.has(r.classification)).length,
      };
      return { ...base, next: nextStepFor(base) };
    });
  }, [campaigns, leads, messages, replies]);

  const selected = enriched.find((c) => c.id === selectedId) ?? enriched[0] ?? null;

  const unassignedCount = useMemo(
    () => leads.filter((l) => !l.campaign_id && l.status === "new").length,
    [leads],
  );
  // Same pool as "unassigned" (new + no campaign), newest first, capped by
  // the plan limit at create time — the count must not slice first and
  // filter second, which understated it.
  const recentCount = unassignedCount;

  const makePlan = async () => {
    if (instruction.trim().length < 8 && !criteria.industry) return;
    setBusy("plan");
    setFailure(null);
    setNotice(null);
    try {
      const [settings, knowledge] = await Promise.all([
        getSettings(user.uid),
        buildLiveKnowledgeDigest(user.uid),
      ]);
      const byStatus: Record<string, number> = {};
      const industrySet = new Set<string>();
      for (const l of leads) {
        byStatus[l.status] = (byStatus[l.status] ?? 0) + 1;
        if (l.industry?.trim()) industrySet.add(l.industry.trim());
      }
      const brief = criteriaToFocus(criteria);
      const locationBrief = geoSummary(geo);
      const fullInstruction = [
        instruction.trim() || `Build the strongest campaign for ${criteria.industry || "my best-fit prospects"}.`,
        brief ? `STRUCTURED BRIEF\n${brief}` : "",
        locationBrief ? `Target location: ${locationBrief}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      fullInstructionRef.current = fullInstruction;
      const result = await authedPost<{ plan: Plan }>("/api/ai/plan", {
        instruction: fullInstruction,
        settings,
        knowledge,
        availableLeads: {
          total: leads.length,
          byStatus,
          industries: Array.from(industrySet),
        },
        recentCampaigns: campaigns.slice(0, 8).map((c) => ({ name: c.name, status: c.status })),
        model: settings.model,
      });
      rememberLocation(geo);
      createdCampaignRef.current = null;
      setCreateResumable(false);
      setPlan(result.plan);
    } catch (err) {
      const message = errorMessage(err);
      setFailure(message);
      toast.error("Could not build the plan", message);
    } finally {
      setBusy(null);
    }
  };

  const create = async () => {
    if (!plan || busy !== null) return;
    setBusy("create");
    setFailure(null);
    setNotice(null);
    const planKey = `${plan.name}|${fullInstructionRef.current || instruction}|${plan.sheet_url}|${startWith}`;
    try {
      let campaign: Campaign;
      const resumed = createdCampaignRef.current?.planKey === planKey;
      if (resumed) {
        campaign = createdCampaignRef.current!.campaign;
      } else {
        campaign = await createCampaign(user.uid, {
          name: plan.name,
          instruction: fullInstructionRef.current || instruction,
          config: {
            ...plan.config,
            // Approval is always required; auto-approve flags are dead.
            require_approval: true,
            auto_approve_initial: false,
            auto_approve_followups: false,
            summary: plan.summary,
            warnings: plan.warnings,
          },
          sheetSource: plan.sheet_url || null,
        });
        createdCampaignRef.current = { planKey, campaign };
        setCreateResumable(true);
      }

      let assignedCount = 0;
      let importReport: string | null = null;
      if (plan.sheet_url) {
        if (!workspaceToken) {
          await reconnectWorkspace();
        }
        const tabsRes = await authedPost<{ spreadsheetId: string; tabs: { title: string }[] }>(
          "/api/workspace/sheets",
          { action: "tabs", url: plan.sheet_url },
          { requireWorkspace: true },
        );
        const firstTab = tabsRes.tabs[0]?.title;
        if (!firstTab) {
          throw new Error("That spreadsheet has no worksheet to import from. The campaign was created; import prospects from the Google Sheets page, or press Create again after fixing the sheet.");
        }
        const valuesRes = await authedPost<{ spreadsheetId: string; tab: string; values: string[][] }>(
          "/api/workspace/sheets",
          { action: "values", url: plan.sheet_url, tab: firstTab },
          { requireWorkspace: true },
        );
        const imp = await importSheetRows(user.uid, {
          spreadsheetId: valuesRes.spreadsheetId,
          tab: valuesRes.tab,
          rows: valuesRes.values,
          limit: plan.config.lead_count,
          campaignId: campaign.id,
        });
        assignedCount = imp.created;
        importReport = formatImportReport(imp);
      } else if (startWith === "unassigned") {
        assignedCount = await assignLeadsToCampaign(user.uid, campaign.id, plan.config);
      } else if (startWith === "recent") {
        const recent = [...leads]
          .sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""))
          .filter((l) => !l.campaign_id && l.status === "new")
          .slice(0, plan.config.lead_count)
          .map((l) => l.id);
        assignedCount = recent.length
          ? await addLeadsToCampaign(user.uid, campaign.id, recent)
          : 0;
      }

      setNotice(
        `Campaign ${resumed ? "resumed" : "created"}${assignedCount ? ` with ${assignedCount} prospects assigned` : " with no prospects assigned yet"}. ${importReport ?? ""} Open it on the left, then take the next step it shows.`.replace(/\s+/g, " "),
      );
      toast.success(
        resumed ? "Campaign creation finished" : "Campaign created",
        assignedCount ? `${assignedCount} prospects assigned.` : "No prospects assigned yet.",
      );
      createdCampaignRef.current = null;
      setCreateResumable(false);
      setSelectedId(campaign.id);
      setPlannerOpen(false);
      setPlan(null);
      setInstruction("");
      await reload(true);
    } catch (err) {
      const message = errorMessage(err);
      const created = createdCampaignRef.current?.planKey === planKey;
      setFailure(
        created
          ? `The campaign was created, but finishing setup failed: ${message} Press Create again to resume — it will not create a duplicate campaign.`
          : message,
      );
      toast.error(created ? "Campaign setup incomplete" : "Could not create campaign", message);
      if (created) await reload(true);
    } finally {
      setBusy(null);
    }
  };

  const addProspects = async (campaignId: string, leadIds: string[]): Promise<boolean> => {
    if (leadIds.length === 0) return false;
    setBusy(`${campaignId}:add`);
    setFailure(null);
    setNotice(null);
    try {
      // A transient DB/provider blip retries automatically (shared 8 attempts).
      const moved = await runWithAutoRetry({
        label: "Add to campaign",
        execute: () => addLeadsToCampaign(user.uid, campaignId, leadIds),
      });
      setNotice(
        moved
          ? `Added ${moved} prospect${moved === 1 ? "" : "s"} to this campaign. New ones are queued, so research can run now.`
          : "Those prospects are already in this campaign.",
      );
      if (moved) toast.success("Prospects added", `${moved} added to this campaign.`);
      await reload(true);
      return true;
    } catch (err) {
      const message = errorMessage(err);
      setFailure(message);
      toast.error("Could not add prospects", message);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const removeProspects = async (campaignId: string, leadIds: string[]): Promise<boolean> => {
    if (leadIds.length === 0) return false;
    setBusy(`${campaignId}:remove`);
    setFailure(null);
    setNotice(null);
    try {
      const moved = await moveLeadsToCampaign(user.uid, leadIds, null);
      setNotice(
        moved
          ? `Took ${moved} prospect${moved === 1 ? "" : "s"} out of this campaign. Their research, score and email history are kept, so you can move them elsewhere from Leads.`
          : "Those prospects were not in this campaign.",
      );
      await reload(true);
      return true;
    } catch (err) {
      const message = errorMessage(err);
      setFailure(message);
      toast.error("Could not remove prospects", message);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const act = async (campaign: Campaign, action: CampaignAction) => {
    if (busy !== null) return;
    if (!campaignActionsForStatus(campaign.status).includes(action)) {
      toast.error(
        "That action is not available",
        `A ${label(campaign.status)} campaign cannot be ${action === "assign" ? "given more prospects" : `${action}d`} from here. Reload to see its current status.`,
      );
      return;
    }
    const memberCount = leads.filter((l) => l.campaign_id === campaign.id).length;
    const confirmations: Partial<Record<CampaignAction, { title: string; message: string; confirmLabel: string; tone: "bad" | "info" }>> = {
      approve: {
        title: "Approve this campaign?",
        message: "Research, writing and sending become available. Each email still needs your approval before it leaves.",
        confirmLabel: "Approve campaign",
        tone: "info",
      },
      pause: {
        title: "Pause this campaign?",
        message: "Nothing is researched or sent until you resume.",
        confirmLabel: "Pause campaign",
        tone: "info",
      },
      resume: {
        title: "Resume this campaign?",
        message: "Research, writing and sending become available again, exactly where you stopped.",
        confirmLabel: "Resume campaign",
        tone: "info",
      },
      complete: {
        title: "Mark this campaign complete?",
        message: "Batches stop for this campaign. Prospects, emails and replies are kept, and you can archive it afterwards.",
        confirmLabel: "Mark complete",
        tone: "info",
      },
      unarchive: {
        title: "Unarchive this campaign?",
        message: "It returns to your active list as approved.",
        confirmLabel: "Unarchive campaign",
        tone: "info",
      },
      archive: {
        title: "Archive this campaign?",
        message: "It stops appearing in your active list and batches are disabled. Nothing is deleted.",
        confirmLabel: "Archive campaign",
        tone: "bad",
      },
      delete: {
        title: `Delete "${campaign.name}"?`,
        message: memberCount
          ? `The campaign is deleted and its ${memberCount} prospect${memberCount === 1 ? " is" : "s are"} unlinked — prospects, research and email history are kept and can be moved to another campaign from Leads. This cannot be undone.`
          : "The campaign is deleted. This cannot be undone.",
        confirmLabel: "Delete campaign",
        tone: "bad",
      },
    };
    const confirmation = confirmations[action];
    if (confirmation) {
      const proceed = await confirmDialog(confirmation);
      if (!proceed) return;
    }
    setBusy(`${campaign.id}:${action}`);
    setFailure(null);
    setNotice(null);
    try {
      if (action === "assign") {
        const assigned = await assignLeadsToCampaign(user.uid, campaign.id, campaign.config);
        setNotice(
          assigned
            ? `Added ${assigned} unprocessed prospect${assigned === 1 ? "" : "s"} to ${campaign.name}.`
            : "No matching unprocessed prospects were found.",
        );
        if (assigned) toast.success("Prospects added", `${assigned} added to ${campaign.name}.`);
      } else if (action === "delete") {
        const { unlinked } = await deleteCampaign(user.uid, campaign.id);
        if (selectedId === campaign.id) setSelectedId("");
        setNotice(
          `Campaign "${campaign.name}" deleted${unlinked ? ` and ${unlinked} prospect${unlinked === 1 ? "" : "s"} unlinked (kept in Leads)` : ""}.`,
        );
        toast.success("Campaign deleted", unlinked ? `${unlinked} prospects unlinked and kept.` : undefined);
      } else {
        await updateCampaignAction(user.uid, campaign.id, action);
        const doneLabel: Record<string, string> = {
          approve: "Campaign approved",
          pause: "Campaign paused",
          resume: "Campaign resumed",
          unarchive: "Campaign unarchived",
          archive: "Campaign archived",
          complete: "Campaign completed",
        };
        setNotice(`${doneLabel[action] ?? "Campaign updated"}: ${campaign.name}.`);
        toast.success(doneLabel[action] ?? "Campaign updated", campaign.name);
      }
      await reload(true);
    } catch (err) {
      const message = errorMessage(err);
      setFailure(message);
      toast.error("Campaign action failed", message);
      await reload(true);
    } finally {
      setBusy(null);
    }
  };

  return (
    <main className="page">
      <WorkspaceHeader
        eyebrow="Pipeline"
        title="Campaigns"
        summary="Each campaign moves prospects from research to a sent email. Pick one, then do the next step it shows you."
        meta={
          loading ? null : (
            <>
              <strong>{enriched.length}</strong> campaign{enriched.length === 1 ? "" : "s"}
              <br />
              {enriched.reduce((sum, c) => sum + c.leads, 0)} prospects in campaigns
            </>
          )
        }
        primary={
          <button
            className="btn btn-sm btn-primary"
            onClick={() => setPlannerOpen((open) => !open)}
            type="button"
            aria-expanded={plannerOpen}
          >
            <Plus size={13} />
            {plannerOpen ? "Hide planner" : "New campaign"}
          </button>
        }
      />

      <div className="stack">
        {failure && <ErrorBanner>{failure}</ErrorBanner>}
        {notice && <Banner tone="ok">{notice}</Banner>}
        {error && <ErrorBanner onRetry={() => void reload(true)}>{error}</ErrorBanner>}
        {(leads.length >= 1000 || messages.length >= 1000 || replies.length >= 1000 || campaigns.length >= 1000) && (
          <Banner tone="warn">
            Showing the first 1,000 loaded rows per list. Campaign counts cover loaded prospects, emails and replies only.
          </Banner>
        )}

        {plannerOpen && (
          <Card
            title="New campaign"
            sub="Set the brief, review the plan, then create it. Nothing runs until you approve the campaign."
          >
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)", marginBottom: 10 }}>1 · Who to target</div>
            <div className="discover-inputs">
              <LocationPicker
                value={geo}
                onChange={(next) => {
                  setGeo(next);
                  setPlan(null);
                  createdCampaignRef.current = null;
                  setCreateResumable(false);
                  setFailure(null);
                  setNotice(null);
                }}
                title="Target location"
              />
              <CriteriaForm
                value={criteria}
                onChange={(next) => {
                  setCriteria(next);
                  setPlan(null);
                  createdCampaignRef.current = null;
                  setCreateResumable(false);
                  setFailure(null);
                  setNotice(null);
                }}
                uid={user.uid}
                busy={busy !== null}
              />
            </div>
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)", margin: "18px 0 10px" }}>2 · Starting prospects</div>
            <Field label="Start with">
              <div className="row" role="radiogroup" aria-label="Start with">
                <label className="check">
                  <input
                    type="radio"
                    name="start-with"
                    checked={startWith === "unassigned"}
                    disabled={busy !== null}
                    onChange={() => { setStartWith("unassigned"); setPlan(null); createdCampaignRef.current = null;
      setCreateResumable(false); }}
                  />
                  <span>Unassigned prospects ({unassignedCount})</span>
                </label>
                <label className="check">
                  <input
                    type="radio"
                    name="start-with"
                    checked={startWith === "recent"}
                    disabled={busy !== null}
                    onChange={() => { setStartWith("recent"); setPlan(null); createdCampaignRef.current = null;
      setCreateResumable(false); }}
                  />
                  <span>Most recently added ({recentCount})</span>
                </label>
                <label className="check">
                  <input
                    type="radio"
                    name="start-with"
                    checked={startWith === "empty"}
                    disabled={busy !== null}
                    onChange={() => { setStartWith("empty"); setPlan(null); createdCampaignRef.current = null;
      setCreateResumable(false); }}
                  />
                  <span>Start empty</span>
                </label>
              </div>
              <div className="tiny" style={{ marginTop: 4 }}>
                {startWith === "unassigned" && "Uses prospects with no campaign yet that match the plan."}
                {startWith === "recent" && "Uses the newest unassigned prospects first, up to the plan limit. Prospects already in a campaign stay where they are."}
                {startWith === "empty" && "Creates the campaign with no prospects. Add prospects after creation."}
              </div>
            </Field>
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)", margin: "18px 0 10px" }}>3 · Anything else</div>
            <div>
              <textarea
                className="textarea"
                value={instruction}
                disabled={busy !== null}
                onChange={(e) => {
                  setInstruction(e.target.value);
                  setPlan(null);
                  createdCampaignRef.current = null;
                  setCreateResumable(false);
                  setFailure(null);
                  setNotice(null);
                }}
                placeholder="Optional. For example: only churches with a Facebook page and no website."
                rows={3}
                aria-label="Campaign instruction"
              />
            </div>
            <div className="row" style={{ marginTop: 10 }}>
              <button
                className="btn btn-primary"
                onClick={() => void makePlan()}
                disabled={busy !== null || (instruction.trim().length < 8 && !criteria.industry)}
                type="button"
              >
                {busy === "plan" ? "Building plan…" : "Build plan"}
              </button>
              <span className="tiny muted">Nothing is sent until you approve each email.</span>
            </div>

            {busy === "plan" && (
              <div style={{ marginTop: 14 }}>
                <LoadingState label="Building your plan from the brief…" lines={3} />
              </div>
            )}

            {plan && (
              <fieldset disabled={busy !== null} className="stack" style={{ marginTop: 20, border: 0, padding: 0, minWidth: 0 }}>
                <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)", marginBottom: 10 }}>Review the plan</div>
                <Banner tone="info">
                  <strong style={{ display: "block", marginBottom: 4 }}>{plan.name}</strong>
                  {plan.summary}
                </Banner>
                {plan.warnings?.length > 0 && (
                  <Banner tone="warn">
                    <ul style={{ margin: 0, paddingLeft: 16 }}>
                      {plan.warnings.map((warning, index) => (
                        <li key={index}>{warning}</li>
                      ))}
                    </ul>
                  </Banner>
                )}
                <ConfigEditor config={plan.config} onChange={(config) => setPlan({ ...plan, config })} />
                {plan.sheet_url && <p className="tiny">Prospects will be imported from: {plan.sheet_url}</p>}
                <div className="row">
                  <button className="btn btn-primary" onClick={() => void create()} disabled={busy !== null} type="button">
                    {busy === "create" ? "Creating…" : createResumable ? "Resume creation" : "Create campaign"}
                  </button>
                  <span className="tiny muted">You approve it from the campaign panel before anything runs.</span>
                </div>
              </fieldset>
            )}
          </Card>
        )}

        {loading && enriched.length === 0 && (
          <Card>
            <LoadingState label="Loading campaigns…" lines={4} />
          </Card>
        )}

        {!loading && enriched.length === 0 && error && (
          <Card>
            <EmptyState
              title="Campaigns could not be loaded"
              actions={
                <button type="button" className="btn btn-sm btn-primary" onClick={() => void reload(true)}>
                  Try again
                </button>
              }
            >
              This does not mean you have no campaigns. Check your connection and try again.
            </EmptyState>
          </Card>
        )}

        {!loading && enriched.length === 0 && !error && (
          <Card>
            <EmptyState
              title="No campaigns yet"
              actions={
                <>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => setPlannerOpen(true)}
                  >
                    New campaign
                  </button>
                  <Link className="btn btn-sm" href="/sheets">
                    Import prospects
                  </Link>
                </>
              }
            >
              A campaign groups prospects around one goal, from research through to sent emails. Create one and the plan assigns matching prospects for you.
            </EmptyState>
          </Card>
        )}

        {enriched.length > 0 && (
          <div className="camp-layout">
            <aside className="camp-list" aria-label="Your campaigns">
              <div className="camp-list-head">
                All campaigns · {enriched.length}
              </div>
              {enriched.map((campaign) => (
                <button
                  key={campaign.id}
                  className="camp-row"
                  data-active={selected?.id === campaign.id}
                  aria-current={selected?.id === campaign.id ? "true" : undefined}
                  onClick={() => setSelectedId(campaign.id)}
                  type="button"
                >
                  <span className="camp-row-top">
                    <span className="camp-row-name">{campaign.name}</span>
                    <span className="camp-row-status">{label(campaign.status)}</span>
                  </span>
                  <span className="camp-row-next">{campaign.next.title}</span>
                  <span className="camp-row-meta" style={{ fontVariantNumeric: "tabular-nums" }}>
                    {campaign.leads} prospects · {campaign.sent} sent · {campaign.replies}{" "}
                    {campaign.replies === 1 ? "reply" : "replies"}
                  </span>
                  <span
                    className="camp-row-bar"
                    role="progressbar"
                    aria-label={`${campaign.name}: prospects researched`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={
                      campaign.leads
                        ? Math.min(100, Math.round((campaign.researched / campaign.leads) * 100))
                        : 0
                    }
                  >
                    <span
                      style={{
                        width: `${campaign.leads ? Math.min(100, Math.round((campaign.researched / campaign.leads) * 100)) : 0}%`,
                      }}
                    />
                  </span>
                  <span className="camp-row-meta" style={{ fontVariantNumeric: "tabular-nums" }}>
                    {campaign.researched} of {campaign.leads} researched
                  </span>
                </button>
              ))}
            </aside>

            {selected && (
              <section aria-label={`${selected.name} workspace`}>
                <CampaignDetail
                  key={selected.id}
                  campaign={selected}
                  busy={busy}
                  prospects={leads.filter((lead) => lead.campaign_id === selected.id)}
                  allLeads={leads}
                  onAct={act}
                  onAddLeads={addProspects}
                  onRemoveLeads={removeProspects}
                  onDone={() => reload(true)}
                />
              </section>
            )}
          </div>
        )}
      </div>
    </main>
  );
}

function CampaignDetail({
  campaign,
  prospects,
  allLeads,
  busy,
  onAct,
  onAddLeads,
  onRemoveLeads,
  onDone,
}: {
  campaign: Enriched;
  prospects: Lead[];
  allLeads: Lead[];
  busy: string | null;
  onAct: (campaign: Campaign, action: CampaignAction) => Promise<void>;
  onAddLeads: (campaignId: string, leadIds: string[]) => Promise<boolean>;
  onRemoveLeads: (campaignId: string, leadIds: string[]) => Promise<boolean>;
  onDone: () => void | Promise<void>;
}) {
  const c = campaign;
  const next = c.next;
  const router = useRouter();

  const [picking, setPicking] = useState(false);
  const [pickQuery, setPickQuery] = useState("");
  const [picked, setPicked] = useState<string[]>([]);

  const candidates = useMemo(() => {
    const q = pickQuery.trim().toLowerCase();
    return allLeads
      .filter((lead) => lead.campaign_id !== c.id)
      .filter((lead) => {
        if (!q) return true;
        const hay = `${lead.business ?? ""} ${lead.contact_name ?? ""} ${lead.email ?? ""} ${lead.industry ?? ""} ${lead.location ?? ""}`;
        return hay.toLowerCase().includes(q);
      })
      .sort((a, b) =>
        (a.business || a.email || "").localeCompare(b.business || b.email || ""),
      );
  }, [allLeads, c.id, pickQuery]);

  const stages = [
    {
      label: "Prospects",
      value: c.leads,
      note: c.leads ? "in campaign" : "none yet",
      state: c.leads ? "done" : "idle",
    },
    {
      label: "Researched",
      value: c.researched,
      note: c.queued ? `${c.queued} waiting` : c.researched ? "evidence stored" : "not started",
      state: c.queued ? "active" : c.researched ? "done" : "idle",
    },
    {
      label: "Qualified",
      value: c.qualified,
      note: c.toQualify ? `${c.toQualify} to score` : c.qualified ? "scored" : "none scored",
      state: c.toQualify ? "active" : c.qualified ? "done" : "idle",
    },
    {
      label: "Emails written",
      value: c.drafted,
      note: c.toCompose
        ? `${c.toCompose} still need an email`
        : c.pending
          ? `${c.pending} to review`
          : c.drafted
            ? "ready"
            : "no drafts",
      state: c.toCompose ? "active" : c.drafted ? "done" : "idle",
    },
    {
      label: "Sent",
      value: c.sent,
      note: c.approvedReady ? `${c.approvedReady} approved` : `${c.replies} repl${c.replies === 1 ? "y" : "ies"}`,
      state: c.approvedReady ? "active" : c.sent ? "done" : "idle",
    },
  ];

  const eta = estimateFor(next);

  return (
    <div className="card detail-card">
      <header className="detail-head">
        <div style={{ minWidth: 0, flex: 1 }}>
          <div className="detail-title" title={c.name}>{c.name}</div>
          <div className="detail-meta">
            Created {fmtDay(c.created_at)}
            {c.sheet_source ? " · linked to a worksheet" : ""}
            {c.config.services?.length ? ` · ${c.config.services.join(", ")}` : ""}
            {` · minimum score ${c.config.min_score} / 100`}
            {" · approval required for every email"}
          </div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <Badge tone={statusTone(c.status)}>{label(c.status)}</Badge>
          <MoreActionsMenu
            label="Campaign actions"
            items={
              [
                {
                  label: "Email review",
                  section: "Go to",
                  hint: c.pending ? `${c.pending} waiting` : undefined,
                  onSelect: () => router.push("/review"),
                },
                {
                  label: "Conversations",
                  section: "Go to",
                  hint: c.replies ? String(c.replies) : undefined,
                  onSelect: () => router.push("/conversations"),
                },
                { label: "All prospects", section: "Go to", onSelect: () => router.push("/leads") },
                ...campaignActionsForStatus(c.status).map((action): ActionMenuItem => {
                  const labels: Record<CampaignAction, string> = {
                    approve: "Approve campaign",
                    pause: "Pause campaign",
                    resume: "Resume campaign",
                    unarchive: "Unarchive campaign",
                    archive: "Archive campaign",
                    complete: "Mark complete",
                    delete: "Delete campaign",
                    assign: "Add unassigned prospects",
                  };
                  const danger = action === "archive" || action === "delete";
                  return {
                    label: busy === `${c.id}:${action}` ? `${labels[action]}…` : labels[action],
                    section: danger ? "Danger zone" : "Manage",
                    tone: danger ? ("danger" as const) : undefined,
                    disabled: busy !== null,
                    onSelect: () => void onAct(c, action),
                  };
                }),
              ] as ActionMenuItem[]
            }
          />
        </div>
      </header>

      {c.instruction && <p className="quote detail-instruction" title={c.instruction}>{c.instruction}</p>}

      <div className="pipeline">
        {stages.map((stage) => (
          <div key={stage.label} className="pipe-step" data-state={stage.state}>
            <span className="pipe-bar" aria-hidden="true"><span style={{ width: `${c.leads ? Math.min(100, Math.round((stage.value / c.leads) * 100)) : 0}%` }} /></span>
            <span className="pipe-label">{stage.label}</span>
            <span className="pipe-value" style={{ fontVariantNumeric: "tabular-nums" }}>{stage.value}</span>
            <span className="pipe-note">{stage.note}</span>
          </div>
        ))}
      </div>

      <div className="next-card">
        <div className="next-main">
          <div className="next-eyebrow">Next step</div>
          <div className="next-title">{next.title}</div>
          <div className="next-hint">{next.hint}</div>
        </div>
        <div className="next-side">
          <NextAction next={next} campaignId={c.id} busy={busy} onAct={onAct} campaign={c} onDone={onDone} />
          {eta && <span className="next-eta">{eta} · you can stop any time</span>}
        </div>
      </div>

      <div className="add-prospects">
        <div className="add-prospects-head">
          <div>
            <div className="detail-sub">Add prospects to this campaign</div>
            <div className="tiny muted">
              Pick prospects by hand, including ones in another campaign. Untouched prospects join the research
              queue; contacted ones keep their stage, so nobody is emailed twice.
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setPicking((open) => !open)}
            disabled={busy !== null}
          >
            <UserPlus size={13} />
            <span>{picking ? "Close" : "Choose prospects"}</span>
          </button>
        </div>

        {picking && (
          <div className="add-prospects-body">
            <input
              className="input"
              placeholder="Search business, email, contact, industry or location"
              aria-label="Search prospects to add"
              value={pickQuery}
              onChange={(e) => setPickQuery(e.target.value)}
            />
            <div className="pick-list">
              {candidates.length === 0 ? (
                <div className="tiny" style={{ padding: "10px 12px" }}>
                  Every prospect is already in this campaign. Nothing to add.
                </div>
              ) : (
                candidates.slice(0, 60).map((lead) => {
                  const checked = picked.includes(lead.id);
                  return (
                    <label key={lead.id} className="pick-row" data-checked={checked}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setPicked((prev) =>
                            prev.includes(lead.id)
                              ? prev.filter((id) => id !== lead.id)
                              : [...prev, lead.id],
                          )
                        }
                      />
                      <span className="pick-main">
                        <span className="pick-name">
                          {prospectDisplayName({ business: lead.business, contactName: lead.contact_name, email: lead.email, website: lead.website })}
                        </span>
                        <span className="pick-meta">
                          {[
                            lead.email,
                            lead.industry,
                            label(lead.status),
                            lead.campaign_id ? "in another campaign" : "unassigned",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </span>
                    </label>
                  );
                })
              )}
            </div>
            <div className="row" style={{ marginTop: 10 }}>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={picked.length === 0 || busy !== null}
                onClick={() =>
                  void onAddLeads(c.id, picked).then((ok) => {
                    // Only clear the picker on success; on failure the
                    // selection stays so it can be retried.
                    if (ok) {
                      setPicked([]);
                      setPicking(false);
                    }
                  })
                }
              >
                {busy === `${c.id}:add`
                  ? "Adding…"
                  : picked.length
                    ? `Add ${picked.length} to campaign`
                    : "Add to campaign"}
              </button>
              {picked.length > 0 && (
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setPicked([])}>
                  Clear
                </button>
              )}
              <span className="tiny muted row-end" style={{ fontVariantNumeric: "tabular-nums" }}>
                {picked.length} selected · {candidates.length} available
                {candidates.length > 60 ? " · showing first 60" : ""}
              </span>
            </div>
          </div>
        )}
      </div>

      <div className="detail-links">
        <Link href="/review">
          Email review{c.pending ? ` · ${c.pending} waiting` : ""}
        </Link>
        <Link href="/conversations">
          Conversations{c.replies ? ` · ${c.replies}` : ""}
        </Link>
        <Link href="/followups">Follow-ups</Link>
        <Link href="/leads">All prospects</Link>
        <Link href="/sheets">Sheet sync</Link>
        {prospects.length > 0 && (
          <div className="detail-prospects">
            <div className="detail-sub">
              Prospects in this campaign
              <Link href="/leads" className="detail-sub-link">
                View all {campaign.leads}
              </Link>
            </div>
            <ul className="mini-rows">
              {prospects.slice(0, 6).map((lead) => (
                <li key={lead.id}>
                  <span className="mini-name">{prospectDisplayName({ business: lead.business, contactName: lead.contact_name, email: lead.email, website: lead.website })}</span>
                  <span className="mini-meta">{lead.industry || "—"}</span>
                  <span className="mini-badge" data-tone={statusTone(lead.status)}>
                    {label(lead.status)}
                  </span>
                  <span className="mini-score" style={{ fontVariantNumeric: "tabular-nums" }}>{typeof lead.score === "number" ? lead.score : "—"}</span>
                  <button
                    className="mini-action"
                    type="button"
                    title="Take this prospect out of the campaign"
                    disabled={busy !== null}
                    onClick={() => void onRemoveLeads(c.id, [lead.id])}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <details className="detail-more">
          <summary>Campaign settings</summary>
          <dl className="kv" style={{ marginTop: 10 }}>
            <dt>Target</dt>
            <dd>{c.config.target_industry || "Any industry"}</dd>
            <dt>Objective</dt>
            <dd>{c.config.objective}</dd>
            <dt>Tone</dt>
            <dd>{c.config.tone}</dd>
            <dt>Send limit</dt>
            <dd style={{ fontVariantNumeric: "tabular-nums" }}>{c.config.send_limit} per day</dd>
            <dt>Gap between emails</dt>
            <dd style={{ fontVariantNumeric: "tabular-nums" }}>{c.config.interval_seconds} seconds</dd>
            <dt>Follow-ups</dt>
            <dd>
              {c.config.followup_days.length
                ? `After ${c.config.followup_days.join(", ")} days`
                : "None"}
            </dd>
            <dt>Writes as</dt>
            <dd>{c.config.identity === "personal" ? "You personally" : "The business"}</dd>
          </dl>
          <div className="row" style={{ marginTop: 10 }}>
            <BatchRunner type="research" campaignId={c.id} label="Research a batch" limit={2} disabled={!campaignCanRunBatches(c.status) || busy !== null} onDone={onDone} />
            <BatchRunner type="qualify" campaignId={c.id} label="Qualify a batch" limit={3} disabled={!campaignCanRunBatches(c.status) || busy !== null} onDone={onDone} />
            <BatchRunner type="compose" campaignId={c.id} label="Write next 25 emails" limit={25} disabled={!campaignCanRunBatches(c.status) || busy !== null} onDone={onDone} />
            <BatchRunner
              type="send"
              campaignId={c.id}
              label="Send approved"
              disabled={!campaignCanRunBatches(c.status) || busy !== null}
              confirmText="Send approved emails now from your connected Gmail account? They go to real prospects."
              onDone={onDone}
            />
          </div>
        </details>
      </div>
    </div>
  );
}

function NextAction({
  next,
  campaignId,
  campaign,
  busy,
  onAct,
  onDone,
}: {
  next: NextStep;
  campaignId: string;
  campaign: Campaign;
  busy: string | null;
  onAct: (campaign: Campaign, action: CampaignAction) => Promise<void>;
  onDone: () => void | Promise<void>;
}) {
  if (next.kind === "approve" || next.kind === "resume") {
    return (
      <button
        className="btn btn-primary"
        onClick={() =>
          void onAct(
            campaign,
            next.kind === "resume" ? (campaign.status === "archived" ? "unarchive" : "resume") : "approve",
          )
        }
        disabled={busy !== null}
        type="button"
      >
        {busy ? "Working…" : next.cta}
        <ArrowRight size={14} />
      </button>
    );
  }
  if (next.kind === "link") {
    return (
      <Link className="btn btn-primary" href={next.href}>
        {next.cta}
        <ArrowRight size={14} />
      </Link>
    );
  }
  return (
    <BatchRunner
      type={next.kind}
      campaignId={campaignId}
      label={next.cta}
      variant="primary"
      disabled={busy !== null}
      limit={next.kind === "qualify" ? 3 : 2}
      confirmText={next.kind === "send" ? next.confirmText : undefined}
      onDone={onDone}
    />
  );
}

function nextStepFor(campaign: {
  status: Campaign["status"];
  queued: number;
  toQualify: number;
  toCompose: number;
  pending: number;
  approvedReady: number;
  replies: number;
}): NextStep {
  if (campaign.status === "archived") {
    return {
      kind: "resume",
      title: "This campaign is archived",
      hint: "Batches are disabled while it is archived. Unarchive it to return it to your active list.",
      cta: "Unarchive campaign",
    };
  }
  if (campaign.status === "completed") {
    return {
      kind: "link",
      href: "/conversations",
      title: "This campaign is complete",
      hint: "No batches run for a completed campaign. Replies and history stay available, and you can archive it from Campaign actions.",
      cta: "Open conversations",
    };
  }
  if (campaign.status === "paused") {
    return {
      kind: "resume",
      title: "This campaign is paused",
      hint: "Nothing is researched or sent while it is paused. Resume to continue exactly where you stopped.",
      cta: "Resume campaign",
    };
  }
  if (campaign.status === "draft") {
    return {
      kind: "approve",
      title: "Approve this campaign",
      hint: "Approval unlocks research, writing and sending. Each email still needs your approval before it is sent.",
      cta: "Approve campaign",
    };
  }
  if (campaign.queued > 0) {
    return {
      kind: "research",
      title: `Research ${campaign.queued} prospect${campaign.queued === 1 ? "" : "s"}`,
      hint: "Each website is checked and only verified details are stored, so emails are written from evidence.",
      cta: "Start research",
      count: campaign.queued,
    };
  }
  if (campaign.toQualify > 0) {
    return {
      kind: "qualify",
      title: `Score ${campaign.toQualify} researched prospect${campaign.toQualify === 1 ? "" : "s"}`,
      hint: "Each one is compared with what you sell. Only strong fits move on to an email.",
      cta: "Score them",
      count: campaign.toQualify,
    };
  }
  if (campaign.toCompose > 0) {
    return {
      kind: "compose",
      title: `Write ${campaign.toCompose} email${campaign.toCompose === 1 ? "" : "s"}`,
      hint: "Drafts come from your knowledge base and land in Email review, where nothing is sent without you.",
      cta: "Write emails",
      count: campaign.toCompose,
    };
  }
  if (campaign.pending > 0) {
    return {
      kind: "link",
      href: "/review",
      title: `Review ${campaign.pending} draft${campaign.pending === 1 ? "" : "s"}`,
      hint: "Read it, edit it, approve it. Only approved emails can ever be sent.",
      cta: "Open review",
    };
  }
  if (campaign.approvedReady > 0) {
    return {
      kind: "send",
      title: `Send ${campaign.approvedReady} approved email${campaign.approvedReady === 1 ? "" : "s"}`,
      hint: "Sent from your connected Gmail, spaced out to protect your sender reputation.",
      cta: "Send now",
      count: campaign.approvedReady,
      confirmText: "Send the approved emails now from your connected Gmail account? They go to real prospects.",
    };
  }
  if (campaign.replies > 0) {
    return {
      kind: "link",
      href: "/conversations",
      title: `${campaign.replies} repl${campaign.replies === 1 ? "y" : "ies"} waiting for you`,
      hint: "Each reply is sorted with a suggested answer ready to edit.",
      cta: "Open conversations",
    };
  }
  return {
    kind: "link",
    href: "/leads",
    title: "Nothing is waiting on this campaign",
    hint: "Every prospect here has been handled. Add more prospects, or plan the next campaign above.",
    cta: "Add prospects",
  };
}

function estimateFor(next: NextStep): string | null {
  const perItem: Partial<Record<NextStep["kind"], number>> = {
    research: 12,
    qualify: 8,
    compose: 12,
    send: 6,
  };
  const kind = next.kind;
  const rate = perItem[kind];
  if (!rate || !("count" in next)) return null;
  const capped = next.count > 160;
  const seconds = Math.max(5, Math.min(next.count, 160) * rate);
  if (seconds < 60) return `≈ ${Math.round(seconds / 5) * 5}s`;
  const minutes = Math.round(seconds / 60);
  return `≈ ${minutes} min${capped ? " · 160 per run" : ""}`;
}

function ConfigEditor({
  config,
  onChange,
}: {
  config: CampaignConfig;
  onChange: (config: CampaignConfig) => void;
}) {
  const set = <K extends keyof CampaignConfig>(key: K, value: CampaignConfig[K]) =>
    onChange({ ...config, [key]: value });
  // Local text state for list/number fields: deriving the input value
  // from the parsed config made commas, spaces and clearing impossible.
  const [servicesText, setServicesText] = useState(config.services.join(", "));
  const [followupText, setFollowupText] = useState(config.followup_days.join(", "));
  const [numberText, setNumberText] = useState<Record<string, string>>({});
  const lastServices = useRef(config.services.join(", "));
  const lastFollowup = useRef(config.followup_days.join(", "));
  useEffect(() => {
    const joined = config.services.join(", ");
    if (joined !== lastServices.current) {
      lastServices.current = joined;
      setServicesText(joined);
    }
  }, [config.services]);
  useEffect(() => {
    const joined = config.followup_days.join(", ");
    if (joined !== lastFollowup.current) {
      lastFollowup.current = joined;
      setFollowupText(joined);
    }
  }, [config.followup_days]);
  const numberField = (
    key: "lead_count" | "send_limit" | "interval_seconds" | "min_score",
    min: number,
    max: number,
  ) => ({
    value: numberText[key] ?? String(config[key]),
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
      setNumberText((prev) => ({ ...prev, [key]: e.target.value }));
      const parsed = Number(e.target.value);
      if (e.target.value.trim() !== "" && Number.isFinite(parsed)) {
        set(key, Math.max(min, Math.min(max, Math.round(parsed))));
      }
    },
    onBlur: () =>
      setNumberText((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      }),
  });
  return (
    <div className="grid grid-3">
      <Field label="Campaign objective">
        <input className="input" value={config.objective} onChange={(e) => set("objective", e.target.value)} />
      </Field>
      <Field label="Target industry">
        <select
          className="select"
          value={config.target_industry}
          onChange={(e) => set("target_industry", e.target.value)}
        >
          <option value="">Any industry</option>
          {INDUSTRY_OPTIONS.map((industry) => (
            <option key={industry} value={industry}>
              {industry}
            </option>
          ))}
          {config.target_industry && !INDUSTRY_OPTIONS.includes(config.target_industry) ? (
            <option value={config.target_industry}>{config.target_industry}</option>
          ) : null}
        </select>
      </Field>
      <Field label="Services" hint="Separate with commas.">
        <input
          className="input"
          value={servicesText}
          onChange={(e) => {
            setServicesText(e.target.value);
            const parsed = e.target.value
              .split(",")
              .map((item) => item.trim())
              .filter(Boolean);
            lastServices.current = parsed.join(", ");
            set("services", parsed);
          }}
          onBlur={() => setServicesText(config.services.join(", "))}
        />
      </Field>
      <Field label="Prospects to process" hint="Up to 200.">
        <input
          className="input"
          type="number"
          min={1}
          max={200}
          {...numberField("lead_count", 1, 200)}
        />
      </Field>
      <Field label="Daily send limit" hint="Emails per day, up to 500.">
        <input
          className="input"
          type="number"
          min={1}
          max={500}
          {...numberField("send_limit", 1, 500)}
        />
      </Field>
      <Field label="Gap between emails" hint="Seconds, 30 to 600.">
        <input
          className="input"
          type="number"
          min={30}
          max={600}
          {...numberField("interval_seconds", 30, 600)}
        />
      </Field>
      <Field label="Minimum score" hint="Out of 100. Below this, no email is written.">
        <input
          className="input"
          type="number"
          min={0}
          max={100}
          {...numberField("min_score", 0, 100)}
        />
      </Field>
      <Field label="Follow-up days" hint="Days after the first email, separated with commas.">
        <input
          className="input"
          value={followupText}
          onChange={(e) => {
            setFollowupText(e.target.value);
            const parsed = e.target.value
              .split(",")
              .map((d) => Number(d.trim()))
              .filter((d) => Number.isFinite(d) && d > 0)
              .map((d) => Math.round(d));
            lastFollowup.current = parsed.join(", ");
            set("followup_days", parsed);
          }}
          onBlur={() => setFollowupText(config.followup_days.join(", "))}
        />
      </Field>
      <Field label="Writes as">
        <select
          className="select"
          value={config.identity}
          onChange={(e) => set("identity", e.target.value as CampaignConfig["identity"])}
        >
          <option value="company">The business (&ldquo;we&rdquo;, &ldquo;our team&rdquo;)</option>
          <option value="personal">Me personally (&ldquo;I&rdquo;, &ldquo;my work&rdquo;)</option>
        </select>
      </Field>
      <Field label="Tone">
        <input className="input" value={config.tone} onChange={(e) => set("tone", e.target.value)} />
      </Field>
      <Field label="Extra writing instructions">
        <input
          className="input"
          value={config.extra_instructions}
          onChange={(e) => set("extra_instructions", e.target.value)}
        />
      </Field>
      <div className="stack" style={{ gap: 8, paddingTop: 22 }}>
        <p className="tiny muted" style={{ margin: 0 }}>
          Every email needs your approval before sending. There is no auto-approve option.
        </p>
      </div>
    </div>
  );
}
