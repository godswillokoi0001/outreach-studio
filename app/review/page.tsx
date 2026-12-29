"use client";

import Link from "next/link";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CalendarClock,
  Check,
  ChevronLeft,
  Info,
  Lightbulb,
  Loader2,
  Pencil,
  RotateCcw,
  Save,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  Undo2,
  Wrench,
} from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import {
  SendConfirmModal,
  SendWindowStrip,
  useSendTiming,
  useUserTimeZone,
  type SendSplit,
} from "@/components/SendTimingPanel";
import { Badge, Banner, Card, EmptyState, ErrorBanner, LoadingState, Modal, Pager } from "@/components/ui";
import { ActionSplitButton, MoreActionsMenu } from "@/components/ui/PageActionBar";
import { MobileFeedRow } from "@/components/ui/MobileFeedRow";
import { UnderlineTabs } from "@/components/ui/UnderlineTabs";
import { WorkspaceHeader } from "@/components/ui/WorkspaceHeader";
import { useDialogFocus } from "@/components/ui/useDialogFocus";
import { InlineProgressBar } from "@/components/ui/InlineProgressBar";
import { EmailBodyEditor } from "@/components/EmailBodyEditor";
import { EmailRewriteWorkspace } from "@/components/EmailRewriteWorkspace";
import {
  GatekeeperCheckpoint,
  type GatekeeperRun,
  type GatekeeperRunSummary,
} from "@/components/GatekeeperCheckpoint";
import { gatekeeperCardLabel } from "@/lib/gatekeeper/label";
import { AutopilotMissionStrip } from "@/components/AutopilotMissionStrip";
import { MISSION_TICK_TIMEOUT_MS } from "@/lib/agent-reliability";
import type { AutopilotGoal, AutopilotMission } from "@/lib/autopilot/types";
import { autopilotPollingMode, missionIsActive } from "@/lib/autopilot/plan";
import { ReviewChatPanel } from "@/components/ReviewChatPanel";
import type { ApprovedRewriteMessage, RewriteScope } from "@/lib/email-rewrite";
import { useConfirm, useToast } from "@/components/Feedback";
import { authedGet, authedPost, errorMessage } from "@/lib/client";
import { invalidateDataCache } from "@/lib/db-client";
import type { ComposedEmail } from "@/lib/compose";
import {
  countToastTone,
  deleteConfirmationMessage,
  drawerActionGate,
  hasSendableEmail,
  reviewTabCounts,
  reviewTabForRow,
  MAX_REWRITE_BATCH,
  prospectDisplayName,
  researchBlocksSend,
  RESEARCH_BLOCKS_SEND_REASON,
  QUICK_REWRITE_BATCH,
} from "@/lib/review-queue";
import {
  approveMessages,
  BulkApproveError,
  deleteMessage,
  deleteMessages,
  getLeadDetail,
  getSettings,
  listCampaigns,
  listLeads,
  listMessages,
  revertApprovedMessages,
  updateLeadFields,
  updateMessageContent,
  updateMessageStatus,
} from "@/lib/store";
import { fmtDate, label } from "@/lib/format";
import {
  bulkApprovalSummaryText,
  checkAndApproveSummaryText,
  partitionCheckAndApprove,
  isReadyToApprovePreview,
  singleApproveFeedback,
  type BulkApproveScope,
} from "@/lib/approval";
import { isVerifiedSent } from "@/lib/send-counts";
import { dailyCapState, sentTodayUtcCount, settingsDailyCap } from "@/lib/daily-cap";
import { isFailureUnfixable, readFailureDiagnosisFromMessage } from "@/lib/send-failure";
import { diagnoseHeldMessage, summarizeHeld, type HeldDiagnosis } from "@/lib/held-diagnosis";
import { runFixAndRerunFailed, type FixAndRerunLiveState } from "@/lib/fix-and-rerun-client";
import { scheduleApprovedWithAutoFix, type ScheduleApprovedLiveState } from "@/lib/schedule-approved-client";
import { FixAndRerunReport } from "@/components/ui/FixAndRerunReport";
import { formatEmailHtml, stripTrackingPixels } from "@/lib/email-format";
import { OPT_OUT_FOOTER_LINE, hasOptOutLine } from "@/lib/email-template";
import {
  buildLiveKnowledgeDigest,
  cancelScheduledMessages,
  drainSendQueue,
  processDueScheduledSends,
  sendMessageNow,
} from "@/lib/pipeline-client";
import {
  decideSendCta,
  describeScheduleBatch,
  planEmailSchedule,
  scheduleLabel,
  selectApprovedForScheduling,
  type ScheduleBatchMode,
} from "@/lib/scheduler-plan";
import {
  buildResearchBatchPlan,
  RESEARCH_BATCH_NEXT,
  RESEARCH_BATCH_NEXT_LARGE,
  researchProgressLabel,
  researchQueueDiagnostics,
} from "@/lib/research-batch";
import { runResearchBatch } from "@/lib/research-batch-client";
import { formatInTimeZone, resolveLeadTimezone } from "@/lib/send-timing";
import { isInitialOutreachMessage, type Campaign, type Lead, type Message, type ReResearchResponse } from "@/lib/types";
import { LeadResearchModal } from "@/components/LeadResearchModal";
import {
  clearEmailDraft,
  readEmailDraft,
  usePersistedPageState,
  writeEmailDraft,
} from "@/lib/usePersistedPageState";

interface MessageRow extends Message {
  business: string | null;
  lead_email: string | null;
  contact_name: string | null;
  website: string | null;
  score: number | null;
  industry: string | null;
  lead_timezone: string | null;
  place: string | null;
  displayName: string;
  lead_status: string | null;
  research_ok: boolean;
}

const TABS = [
  ["pending_approval", "Awaiting approval"],
  ["approved", "Approved"],
  ["held", "Held"],
  ["scheduled", "Scheduled"],
  ["sent", "Sent"],
  ["cancelled,failed,bounced", "Failed"],
  ["missing_email", "Missing email"],
  ["all", "All"],
] as const;

/**
 * One plain-language status per email, so the queue reads as a to-do list
 * instead of a status-code table. Gatekeeper detail (reasons, fixes) stays
 * one click away in the drawer; this only chooses the words.
 */
function plainStatus(message: MessageRow): { text: string; tone: "ok" | "warn" | "bad" | "info" | "neutral" } {
  if (message.status === "pending_approval") {
    if (message.gatekeeper_status === "passed") {
      return isReadyToApprovePreview(message)
        ? { text: "Ready to approve", tone: "ok" }
        : { text: "Needs research — not ready", tone: "warn" };
    }
    if (message.gatekeeper_status === "held") return { text: "Needs fixes", tone: "warn" };
    if (message.gatekeeper_status === "blocked") return { text: "Blocked", tone: "bad" };
    return { text: "Not checked yet", tone: "neutral" };
  }
  if (message.gatekeeper_status === "held" && message.status !== "scheduled" && message.status !== "sent") {
    return { text: "Needs fixes", tone: "warn" };
  }
  if (message.gatekeeper_status === "blocked" && message.status !== "scheduled" && message.status !== "sent") {
    return { text: "Blocked", tone: "bad" };
  }
  switch (message.status) {
    case "approved":
      return { text: "Approved", tone: "ok" };
    case "scheduled":
      return { text: "Scheduled", tone: "info" };
    case "sending":
      return { text: "Sending…", tone: "info" };
    case "blocked_auth":
      return { text: "Waiting for Gmail reconnect", tone: "warn" };
    case "send_unknown":
      return { text: "Send unconfirmed — check Gmail", tone: "bad" };
    case "sent":
      return isVerifiedSent(message)
        ? { text: "Sent", tone: "ok" }
        : { text: "Send unconfirmed — check Gmail", tone: "bad" };
    case "failed":
    case "bounced":
      return { text: "Failed", tone: "bad" };
    case "cancelled":
      return { text: "Cancelled", tone: "neutral" };
    case "draft":
      return { text: "Draft", tone: "neutral" };
    case "skipped":
      return { text: "Skipped", tone: "neutral" };
    default:
      return { text: label(message.status), tone: "neutral" };
  }
}

type DrawerPrimary = "approve" | "schedule" | "send" | "recover" | null;

/** The one decision this drawer is asking for, in plain words. */
function drawerDecision(
  message: MessageRow,
  sendFirst: boolean,
): { primary: DrawerPrimary; hint: string } {
  if (message.status === "cancelled") {
    return {
      primary: "recover",
      hint: "This send was cancelled. Move it back to Approved to schedule or send it.",
    };
  }
  if (message.status === "approved") {
    return sendFirst
      ? { primary: "send", hint: "Approved, and now is a good time to send." }
      : {
          primary: "schedule",
          hint: "Approved. Schedule it for their best send time, or send it now.",
        };
  }
  if (message.status === "scheduled") {
    return { primary: null, hint: "Already scheduled. You can reschedule, cancel, or send it now." };
  }
  if (message.status === "sent" || message.status === "sending") {
    return { primary: null, hint: "This email has been sent." };
  }
  if (message.status === "failed" || message.status === "bounced") {
    return { primary: null, hint: "This send failed. What happened, and the fix, are below." };
  }
  if (message.gatekeeper_status === "blocked") {
    return {
      primary: null,
      hint: "Blocked by Gatekeeper. It cannot be approved until the contact is fixed in Leads.",
    };
  }
  if (message.gatekeeper_status === "held") {
    return {
      primary: "approve",
      hint: "Held by Gatekeeper — the reasons are below. Approving checks it again, and only a pass goes through.",
    };
  }
  if (message.gatekeeper_status === "passed") {
    if (!isReadyToApprovePreview(message)) {
      return {
        primary: null,
        hint: "Passed Gatekeeper, but research is incomplete or the identity does not match, so it cannot be approved yet. Next: re-research this prospect in Leads, then check and approve again.",
      };
    }
    return {
      primary: "approve",
      hint: "Passed Gatekeeper. Approving saves your edits — nothing sends yet.",
    };
  }
  return {
    primary: "approve",
    hint: "Gatekeeper checks this first. Only a pass can be approved, and nothing sends yet.",
  };
}

const PAGE_SIZE = 20;

/** One calm strip for every contextual notice above the queue. */
const noticeStrip = (tone: "neutral" | "warn" | "bad" = "neutral") =>
  ({
    justifyContent: "space-between",
    alignItems: "center",
    gap: 10,
    flexWrap: "wrap",
    padding: "10px 14px",
    marginBottom: 12,
    borderRadius: "var(--radius)",
    border: `1px solid ${
      tone === "bad"
        ? "color-mix(in srgb, var(--bad) 30%, var(--line))"
        : tone === "warn"
          ? "color-mix(in srgb, var(--warn) 32%, var(--line))"
          : "var(--line)"
    }`,
    background:
      tone === "bad" ? "var(--bad-soft)" : tone === "warn" ? "var(--warn-soft)" : "var(--surface-2)",
  }) as const;

/** Mobile row actions line up with the row's text column, not the checkbox. */
const mobileActionsStyle = { padding: "0 16px 12px 64px" } as const;
const DISMISSED_MISSIONS_KEY = "knowrevo_dismissed_missions";
const STALE_MISSION_MS = 60 * 60 * 1000;

/**
 * A finished mission is only worth a banner for the first hour. After that it
 * is history: returning to Review must never resurrect an old stopped run.
 */
function isStaleFinishedMission(mission: AutopilotMission): boolean {
  const finished = mission.status === "stopped" || mission.status === "completed";
  if (!finished) return false;
  const at = Date.parse(mission.finished_at ?? mission.updated_at ?? mission.started_at);
  if (Number.isNaN(at)) return true;
  return Date.now() - at > STALE_MISSION_MS;
}

export default function ReviewPage() {
  const { user, workspaceToken, reconnectWorkspace } = useAuth();
  const confirmDialog = useConfirm();
  const toast = useToast();
  const [tab, setTab, resetTab] = usePersistedPageState<string>("review:tab", "pending_approval");
  const [campaign, setCampaign, resetCampaign] = usePersistedPageState<string>("review:campaign", "");
  const [page, setPage, resetPage] = usePersistedPageState<number>("review:page", 1);
  const [query, setQuery] = useState("");
  const [openEmailId, setOpenEmailId] = usePersistedPageState<string | null>("review:open", null);
  const [researchLead, setResearchLead] = useState<Lead | null>(null);
  const [researchMessageId, setResearchMessageId] = useState<string | null>(null);
  const [reviewSnapshot, setReview] = useState<MessageRow | null>(null);
  const [drawerMode, setDrawerMode] = useState<"review" | "rewrite" | null>(null);
  const [drawerPane, setDrawerPane] = useState<"draft" | "assist">("draft");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [subjectIdeas, setSubjectIdeas] = useState<string[]>([]);
  const [subjectBusy, setSubjectBusy] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [autopilotMission, setAutopilotMission] = useState<AutopilotMission | null>(null);
  const [autopilotBusy, setAutopilotBusy] = useState(false);
  const [autopilotError, setAutopilotError] = useState<string | null>(null);
  // A dismissed mission stays dismissed across reloads. The id list lives in
  // localStorage, and a finished mission older than an hour never comes back
  // even on a browser that never dismissed it — a stopped run is history, not
  // a status banner.
  const [dismissedMissionIds, setDismissedMissionIds] = useState<string[]>([]);
  const [autopilotDismissedId, setAutopilotDismissedId] = useState<string | null>(null);
  useEffect(() => {
    // Read after paint, so hydration never disagrees with the server render.
    const frame = requestAnimationFrame(() => {
      try {
        const raw = window.localStorage.getItem(DISMISSED_MISSIONS_KEY);
        const parsed = raw ? (JSON.parse(raw) as unknown) : [];
        if (Array.isArray(parsed)) {
          setDismissedMissionIds(parsed.filter((id): id is string => typeof id === "string"));
        }
      } catch {
        // Storage unavailable: dismissal still works for this page view.
      }
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const dismissMission = useCallback((missionId: string) => {
    setAutopilotDismissedId(missionId);
    setDismissedMissionIds((current) => {
      const next = Array.from(new Set([...current, missionId]));
      try {
        window.localStorage.setItem(DISMISSED_MISSIONS_KEY, JSON.stringify(next));
      } catch {
        // Storage unavailable: the banner still closes for this session.
      }
      return next;
    });
  }, []);
  const autopilotTick = useRef(false);
  const autopilotFatalCount = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [sendOpen, setSendOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [rewriteBusy, setRewriteBusy] = useState(false);
  const [rewriteTrigger, setRewriteTrigger] = useState<{
    scope: RewriteScope;
    selectedIds?: string[];
    campaignBatch?: boolean;
    nonce: number;
  } | null>(null);

  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [emailFooter, setEmailFooter] = useState("");
  const [includeOptOutFooter, setIncludeOptOutFooter] = useState(false);
  const [loading, setLoading] = useState(true);
  const [dailyCap, setDailyCap] = useState<number | null>(null);
  const [capResult, setCapResult] = useState<{ sentToday: number; dailyCap: number; nextEligibleAt: string | null; day: string } | null>(null);
  const [schedulePlan, setSchedulePlan] = useState<{
    ids: string[];
    summary: string;
    requested: number;
    nextAt: string | null;
  } | null>(null);
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const [gatekeeperRun, setGatekeeperRun] = useState<GatekeeperRun | null>(null);
  const [fixProgress, setFixProgress] = useState<string | null>(null);
  const [fixLiveState, setFixLiveState] = useState<FixAndRerunLiveState | null>(null);
  const fixStopRef = useRef(false);
  const [scheduleLiveState, setScheduleLiveState] = useState<ScheduleApprovedLiveState | null>(null);
  const scheduleStopRef = useRef(false);
  const [researchBatch, setResearchBatch] = useState<{
    paused: boolean;
    done: number;
    verified: number;
    skipped: number;
    total: number;
  } | null>(null);
  const researchControl = useRef({ paused: false, stopped: false });

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      // An explicit reload always reads the database. Studio approvals and
      // schedules are written server-side, so the browser cache still holds the
      // pre-write snapshot and would silently revert the row.
      const [c, l, m, settings] = await Promise.all([
        listCampaigns(user.uid),
        listLeads(user.uid),
        listMessages(user.uid, { force: true }),
        getSettings(user.uid),
      ]);
      setCampaigns(c);
      setLeads(l);
      setMessages(m);
      setDailyCap(settingsDailyCap(settings.daily_limit));
      // Sidebar badge + held counts re-verify after every approve/check
      // reload, instead of waiting for the badge poll.
      window.dispatchEvent(new Event("os:counts-refresh"));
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
      getSettings(user.uid),
    ]).then(
      ([c, l, m, settings]) => {
        if (!active) return;
        setCampaigns(c);
        setLeads(l);
        setMessages(m);
        setEmailFooter(settings.email_footer ?? "");
        setIncludeOptOutFooter(settings.include_opt_out_footer === true);
        setDailyCap(settingsDailyCap(settings.daily_limit));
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

  // Hydrate full research on demand for the single lead open in LeadResearchModal.
  useEffect(() => {
    if (!researchLead || researchLead.research) return;
    let active = true;
    void getLeadDetail(user.uid, researchLead.id)
      .then((full) => {
        if (!active || !full) return;
        setResearchLead((prev) => (prev && prev.id === full.id ? full : prev));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [researchLead, user.uid]);

  // Reconcile Sent vs Failed strictly against Gmail once when viewing Sent/Failed tabs
  // (server-throttled at 90s to protect Vercel bandwidth).
  useEffect(() => {
    if (loading) return;
    if (tab !== "sent" && tab !== "cancelled,failed,bounced") return;
    let active = true;
    authedPost<{ bounced?: number; unconfirmedFailed?: number; throttled?: boolean }>(
      "/api/emails/sync-bounces",
      {},
      { silent: true, attachWorkspace: true, timeoutMs: 35_000 },
    )
      .then((res) => {
        if (active && !res.throttled && ((res.bounced ?? 0) > 0 || (res.unconfirmedFailed ?? 0) > 0)) {
          void reload();
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [loading, tab, reload]);

  useEffect(() => {
    const onRefresh = () => void reload();
    window.addEventListener("os:data-refreshed", onRefresh);
    return () => window.removeEventListener("os:data-refreshed", onRefresh);
  }, [reload]);

  /** Deep re-research on demand: refresh verified issues, then redraft this email. */
  const reResearchLead = useCallback(
    async (lead: Lead): Promise<ReResearchResponse> => {
      const messageId = researchMessageId ?? (reviewSnapshot && reviewSnapshot.lead_id === lead.id ? reviewSnapshot.id : null);
      const [settings, knowledge] = await Promise.all([
        getSettings(user.uid),
        buildLiveKnowledgeDigest(user.uid).catch(() => ""),
      ]);
      const message = messageId ? messages.find((m) => m.id === messageId) : undefined;
      const campaign =
        campaigns.find((c) => c.id === (message?.campaign_id ?? lead.campaign_id))?.config ?? null;
      const result = await authedPost<ReResearchResponse>(
        `/api/leads/${lead.id}/re-research`,
        { lead, messageId, campaign, settings, knowledge },
        { timeoutMs: 55_000 },
      );
      if (messageId && result.subject && result.body) {
        setSubject(result.subject);
        setBody(result.body);
      }
      toast.success(
        result.redrafted
          ? "Research refreshed and email redrafted"
          : "Research refreshed",
        result.issues.length > 0
          ? `${result.issues.length} issue${result.issues.length === 1 ? "" : "s"} confirmed on their website.`
          : "No issue could be confirmed on their website.",
      );
      setResearchLead((prev) => (prev && prev.id === lead.id ? { ...prev, research: result.research } : prev));
      await reload();
      return result;
    },
    [campaigns, messages, reload, researchMessageId, reviewSnapshot, toast, user.uid],
  );

  // Direct Studio entry: how many drafts are already sitting in the queue.
  const [studioCount, setStudioCount] = useState(0);
  const refreshStudioCount = useCallback(async () => {
    try {
      const res = await authedGet<{ count: number }>("/api/ai/review-rewrite?count=1");
      setStudioCount(res.count ?? 0);
    } catch {
      /* the badge is cosmetic: never surface a read error here */
    }
  }, [setStudioCount]);

  // One badge read on mount; later updates come from the Studio itself.
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await authedGet<{ count: number }>("/api/ai/review-rewrite?count=1");
        if (active) setStudioCount(res.count ?? 0);
      } catch {
        /* the badge is cosmetic */
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const closeDrawer = useCallback(() => {
    setDrawerMode(null);
    setReview(null);
    setSubjectIdeas([]);
    setOpenEmailId(null);
    // The queue itself is saved server-side; only the one-shot trigger is spent,
    // so reopening the Studio never re-runs a batch the user already queued.
    setRewriteTrigger(null);
    void refreshStudioCount();
  }, [setOpenEmailId, refreshStudioCount]);

  const openStudio = useCallback(() => {
    setReview(null);
    setError(null);
    setRewriteTrigger(null);
    setDrawerMode("rewrite");
  }, []);

  const drawerRef = useRef<HTMLElement | null>(null);
  useDialogFocus({
    open: Boolean(drawerMode),
    onClose: closeDrawer,
    panelRef: drawerRef,
    // While the Studio is rewriting, Back is disabled — Escape and the
    // backdrop must not do what the button is prevented from doing.
    closeDisabled: drawerMode === "rewrite" && rewriteBusy,
  });

  const initialMessages = useMemo(
    () => messages.filter((m) => isInitialOutreachMessage(m)),
    [messages],
  );

  const rows: MessageRow[] = useMemo(() => {
    const leadMap = new Map(leads.map((l) => [l.id, l]));
    // Initial first-touch emails ONLY: follow-ups live exclusively in /follow-ups
    // (`public.scheduled_followups`) and replies live in Conversations.
    return initialMessages
      .map((m) => {
        const lead = leadMap.get(m.lead_id);
        return {
          ...m,
          business: lead?.business ?? null,
          lead_email: lead?.email ?? null,
          contact_name: lead?.contact_name ?? null,
          website: lead?.website ?? null,
          score: lead?.score ?? null,
          industry: lead?.industry ?? null,
          lead_timezone: lead
            ? resolveLeadTimezone(
                lead,
                lead.campaign_id ? campaigns.find((c) => c.id === lead.campaign_id) ?? null : null,
              )
            : null,
          place: lead?.location?.split(",")[0]?.trim() ?? null,
          lead_status: lead?.status ?? null,
          research_ok: Boolean(lead?.research_ok),
          displayName: prospectDisplayName({
            business: lead?.business,
            contactName: lead?.contact_name,
            email: lead?.email,
            website: lead?.website,
          }),
        };
      });
  }, [initialMessages, leads, campaigns]);

  // The drawer derives from the live rows, never from the snapshot taken
  // when it was opened: a send/schedule/approval that lands while the
  // drawer is open must change its status and actions immediately.
  const review: MessageRow | null = reviewSnapshot
    ? rows.find((row) => row.id === reviewSnapshot.id) ?? null
    : null;
  const drawerGate = review ? drawerActionGate(review) : null;
  useEffect(() => {
    if (!reviewSnapshot || loading || drawerMode !== "review" || review) return undefined;
    const timer = window.setTimeout(() => closeDrawer(), 0);
    return () => window.clearTimeout(timer);
  }, [reviewSnapshot, loading, drawerMode, review, closeDrawer]);

  const inCampaign = useMemo(
    () => (campaign ? rows.filter((m) => m.campaign_id === campaign) : rows),
    [rows, campaign],
  );

  const leadMap = useMemo(() => new Map(leads.map((l) => [l.id, l] as const)), [leads]);
  const heldRows = inCampaign.filter((m) => reviewTabForRow(m) === "held");
  // Why each held/blocked email is stuck and what happens next, shown in the
  // list itself — auto-fix scope, banner counts and row actions all read from
  // this one diagnosis so they can never disagree.
  const heldDiagnosisFor = (message: MessageRow): HeldDiagnosis | null => {
    if (message.gatekeeper_status !== "held" && message.gatekeeper_status !== "blocked") {
      return null;
    }
    if (message.status === "scheduled" || message.status === "sent") return null;
    const lead = leadMap.get(message.lead_id);
    return diagnoseHeldMessage({
      gatekeeperStatus: message.gatekeeper_status,
      gatekeeperReport: message.gatekeeper_report,
      leadEmail: message.lead_email,
      leadStatus: lead?.status,
      leadDoNotContact: lead?.do_not_contact,
      leadEmailVerified: lead?.email_verified,
      lastSendError: message.last_send_error,
      error: message.error,
    });
  };
  const heldDiagnosisById = new Map(
    heldRows.map((m) => [m.id, heldDiagnosisFor(m)] as const),
  );
  const heldSummary = summarizeHeld(
    heldRows
      .map((m) => heldDiagnosisById.get(m.id))
      .filter((d): d is HeldDiagnosis => Boolean(d)),
  );
  const autoFixableHeldIds = heldRows
    .filter((m) => heldDiagnosisById.get(m.id)?.autoFixable)
    .map((m) => m.id);

  // One partition for counts AND filtering: every row is in exactly one
  // tab, so the tab counts always sum to All (draft/sending/send_unknown/
  // blocked_auth/bounced/skipped rows used to be hidden between tabs).
  const counts = useMemo(() => reviewTabCounts(inCampaign), [inCampaign]);

  const tabCount = (value: string): number => {
    if (value === "pending_approval") return counts.pending;
    if (value === "approved") return counts.approved;
    if (value === "held") return counts.held;
    if (value === "scheduled") return counts.scheduled;
    if (value === "sent") return counts.sent;
    if (value === "cancelled,failed,bounced") return counts.rejected;
    if (value === "missing_email") return counts.missingEmail;
    return counts.all;
  };

  const filtered = useMemo(() => {
    const result = inCampaign.filter(
      (m) => tab === "all" || reviewTabForRow(m) === tab,
    );
    if (tab === "scheduled") {
      result.sort((a, b) => {
        const aTime = a.scheduled_for ? new Date(a.scheduled_for).getTime() : Number.POSITIVE_INFINITY;
        const bTime = b.scheduled_for ? new Date(b.scheduled_for).getTime() : Number.POSITIVE_INFINITY;
        return aTime - bTime;
      });
    }
    return result;
  }, [inCampaign, tab]);

  // One search box over the active view: prospect, address and subject.
  const searched = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return filtered;
    return filtered.filter((m) =>
      [m.displayName, m.business, m.contact_name, m.lead_email, m.subject]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(q),
    );
  }, [filtered, query]);

  const paged = useMemo(
    () => searched.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    [searched, page],
  );
  // Never strand the user on an empty page when the list shrinks.
  useEffect(() => {
    const maxPage = Math.max(1, Math.ceil(searched.length / PAGE_SIZE));
    if (page > maxPage) setPage(maxPage);
  }, [searched.length, page, setPage]);

  // Live send-window read for exactly what is about to go out (approved only;
  // the scheduled queue already has its own windows).
  const sendTiming = useSendTiming({
    messages: initialMessages,
    leads,
    campaigns,
    campaignId: campaign || undefined,
    statuses: ["approved"],
  });
  const userTimeZone = useUserTimeZone();

  const approvedBatch = useMemo(
    () => inCampaign.filter((m) => m.status === "approved" && hasSendableEmail(m.lead_email)),
    [inCampaign],
  );
  const failedIds = useMemo(
    () => inCampaign.filter((m) => m.status === "failed" || m.status === "bounced").map((m) => m.id),
    [inCampaign],
  );
  const unfixableIds = useMemo(
    () =>
      inCampaign
        .filter((m) => (m.status === "failed" || m.status === "bounced") && isFailureUnfixable(m, m.lead_email))
        .map((m) => m.id),
    [inCampaign],
  );
  const fixableFailedIds = useMemo(() => {
    const unfixableSet = new Set(unfixableIds);
    return failedIds.filter((id) => !unfixableSet.has(id));
  }, [failedIds, unfixableIds]);
  const selectedDeletableIds = selectedIds.filter((id) => {
    const row = inCampaign.find((m) => m.id === id);
    if (!row) return false;
    // A queued or auto-fixable held email is never a delete candidate: deleting
    // it would throw away a valid send. Human-only held rows (disqualified,
    // opted out, exhausted hunt) are exactly the ones a person may clear out.
    if (row.status === "scheduled" || row.status === "sending" || row.status === "sent") {
      return false;
    }
    if (row.gatekeeper_status === "held" || row.gatekeeper_status === "blocked") {
      return heldDiagnosisById.get(row.id)?.category === "human_only";
    }
    return true;
  });
  const cancelledIds = useMemo(
    () => inCampaign.filter((m) => m.status === "cancelled").map((m) => m.id),
    [inCampaign],
  );
  const campaignMap = useMemo(
    () => new Map(campaigns.map((c) => [c.id, c] as const)),
    [campaigns],
  );
  const researchPool = useMemo(
    () => leads.filter((l) => !campaign || l.campaign_id === campaign),
    [leads, campaign],
  );
  const selectedLeadIds = useMemo(() => {
    const checked = new Set(selectedIds);
    const ids = new Set<string>();
    for (const message of messages) {
      if (checked.has(message.id)) ids.add(message.lead_id);
    }
    return Array.from(ids);
  }, [messages, selectedIds]);
  const selectedApprovedIds = useMemo(
    () =>
      selectedIds.filter((id) => rows.find((message) => message.id === id)?.status === "approved"),
    [rows, selectedIds],
  );
  const selectedScheduledIds = useMemo(
    () =>
      selectedIds.filter((id) => rows.find((message) => message.id === id)?.status === "scheduled"),
    [rows, selectedIds],
  );
  // Eligibility preview for bulk-approve labels: only Gatekeeper-passed,
  // awaiting-approval emails can be approved. The server re-checks research,
  // guardrails and protocol and reports every skip with a reason.
  const isApprovablePreview = (m: MessageRow) =>
    isReadyToApprovePreview(m) && hasSendableEmail(m.lead_email);
  const selectedApprovableCount = selectedIds.filter((id) => {
    const row = rows.find((m) => m.id === id);
    return row ? isApprovablePreview(row) : false;
  }).length;
  const viewApprovableCount = searched.filter(isApprovablePreview).length;
  const campaignApprovableCount = inCampaign.filter(isApprovablePreview).length;
  // Unchecked awaiting emails are the bulk-approval dead end: they can never
  // be approved until Gatekeeper has checked them, so the primary action
  // checks them (in chunks) and approves only the passes.
  const checkCandidate = (m: MessageRow) => ({
    ...m,
    sendable: hasSendableEmail(m.lead_email),
    gatekeeper_reasons: m.gatekeeper_report?.reasons ?? [],
  });
  const viewCheckPartition = partitionCheckAndApprove(searched.map(checkCandidate));
  const selectedCheckPartition = partitionCheckAndApprove(
    rows.filter((m) => selectedIds.includes(m.id)).map(checkCandidate),
  );
  const campaignCheckPartition = partitionCheckAndApprove(inCampaign.map(checkCandidate));
  const viewUncheckedCount = viewCheckPartition.checkIds.length;
  const selectedUncheckedCount = selectedCheckPartition.checkIds.length;

  const drawerTiming = useSendTiming({
    messages: review ? [review] : [],
    leads,
    campaigns,
    statuses: review ? [review.status] : [],
  });
  const drawerCta = decideSendCta({
    ready: drawerTiming.status === "avoid" ? 0 : 1,
    offWindow: drawerTiming.status === "avoid" ? 1 : 0,
  });
  const decision = review
    ? drawerDecision(review, drawerCta.primaryAction === "send")
    : null;
  const reviewHeldDiagnosis = review ? heldDiagnosisFor(review) : null;

  const [clockMs, setClockMs] = useState(0);
  useEffect(() => {
    const initial = window.setTimeout(() => setClockMs(Date.now()), 0);
    const timer = window.setInterval(() => setClockMs(Date.now()), 30_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, []);
  const dueScheduled = useMemo(
    () => inCampaign.filter((m) => clockMs > 0 && m.status === "scheduled" && m.scheduled_for && new Date(m.scheduled_for).getTime() <= clockMs),
    [clockMs, inCampaign],
  );
  const sentTodayLocal = useMemo(
    () => (clockMs > 0 ? sentTodayUtcCount(messages, clockMs) : 0),
    [clockMs, messages],
  );
  const capState = useMemo(() => {
    const todayKey = clockMs > 0 ? new Date(clockMs).toISOString().slice(0, 10) : "";
    const resultToday = capResult && capResult.day === todayKey ? capResult : null;
    return dailyCapState({
      sentToday: Math.max(sentTodayLocal, resultToday?.sentToday ?? 0),
      dailyCap: resultToday?.dailyCap ?? dailyCap,
      scheduled: initialMessages,
      nowMs: clockMs,
    });
  }, [capResult, clockMs, dailyCap, initialMessages, sentTodayLocal]);
  const lastDueFlushAt = useRef(0);
  useEffect(() => {
    if (loading || capState.reached || dueScheduled.length === 0 || document.visibilityState !== "visible") return;
    const now = Date.now();
    if (now - lastDueFlushAt.current < 90_000) return;
    lastDueFlushAt.current = now;
    void processDueScheduledSends(user.uid, { limit: 8 })
      .then((result) => {
        if (result.dailyCapReached && result.dailyCap) {
          setCapResult({
            sentToday: result.sentToday ?? result.dailyCap,
            dailyCap: result.dailyCap,
            nextEligibleAt: result.nextEligibleAt ?? result.nextDueAt,
            day: new Date().toISOString().slice(0, 10),
          });
        }
        return reload();
      })
      .catch((err) => setError(errorMessage(err)));
  }, [capState.reached, dueScheduled.length, loading, reload, user.uid]);

  const nextBatchIds = useMemo(
    () =>
      inCampaign
        .filter((m) => m.status === "pending_approval" && hasSendableEmail(m.lead_email))
        .slice(0, QUICK_REWRITE_BATCH)
        .map((m) => m.id),
    [inCampaign],
  );
  const campaignAllRewriteIds = useMemo(
    () =>
      inCampaign
        .filter((m) => m.status !== "sent" && m.status !== "sending" && m.status !== "scheduled")
        .map((m) => m.id),
    [inCampaign],
  );

  // Reopen the email that was being reviewed before the user navigated away.
  useEffect(() => {
    if (loading || review || drawerMode || !openEmailId) return;
    const row = rows.find((item) => item.id === openEmailId);
    if (!row) return;
    // Deferred one tick so restoring the drawer never cascades a render
    // inside the effect that observes freshly loaded messages.
    const timer = window.setTimeout(() => {
      const draft = readEmailDraft(row.id);
      setReview(row);
      setDrawerMode("review");
      setDrawerPane("draft");
      setSubject(draft?.subject ?? row.subject ?? "");
      setBody(draft?.body ?? row.body ?? "");
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loading, review, drawerMode, openEmailId, rows]);

  // Keep unsaved edits per email so leaving and returning never loses them.
  useEffect(() => {
    if (!review || drawerMode !== "review") return;
    const unchanged = subject === (review.subject ?? "") && body === (review.body ?? "");
    if (unchanged) return;
    writeEmailDraft(review.id, { subject, body });
  }, [review, drawerMode, subject, body]);

  const openReview = (message: MessageRow) => {
    const draft = readEmailDraft(message.id);
    setReview(message);
    setDrawerMode("review");
    setDrawerPane("draft");
    setOpenEmailId(message.id);
    setSubject(draft?.subject ?? message.subject ?? "");
    setBody(stripTrackingPixels(draft?.body ?? message.body ?? ""));
    setSubjectIdeas([]);
    setError(null);
  };

  const rewriteNonce = useRef(0);
  const launchRewrite = (ids: string[], options?: { campaignBatch?: boolean }) => {
    if (ids.length === 0) return;
    rewriteNonce.current += 1;
    setRewriteTrigger({
      scope: "selected",
      selectedIds: options?.campaignBatch ? ids : ids.slice(0, MAX_REWRITE_BATCH),
      campaignBatch: options?.campaignBatch,
      nonce: rewriteNonce.current,
    });
    setDrawerMode("rewrite");
    setError(null);
  };

  const suggestSubject = async (message: MessageRow) => {
    if (!body.trim()) {
      setError("Write the email first — subject ideas come from what it says.");
      return;
    }
    setSubjectBusy(true);
    setError(null);
    try {
      const res = await authedPost<{ subjects: string[] }>("/api/ai/subject", {
        kind: message.kind,
        body: body.slice(0, 6000),
        originalSubject: message.subject ?? "",
        business: message.displayName,
      });
      setSubjectIdeas(res.subjects ?? []);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubjectBusy(false);
    }
  };

  /**
   * Approve one email through the server approval service. Edited copy (or a
   * copy that has not passed yet) is saved first — which voids any previous
   * verdict — then sent through the Gatekeeper checkpoint; only a pass is
   * approved. Held/blocked/unchecked copy can never be approved from here.
   */
  const approveMessage = async (message: MessageRow) => {
    setError(null);
    setNotice(null);
    const edited = subject !== (message.subject ?? "") || body !== (message.body ?? "");
    const approvePassed = async (ids: string[]) => {
      const result = await approveMessages(user.uid, { scope: "selected", ids });
      const feedback = singleApproveFeedback(result);
      if (feedback.ok) {
        toast.success(feedback.title, feedback.body);
        closeDrawer();
        await reload();
      } else {
        // Never silent: toast now, banner after reload (reload clears error).
        toast.info(feedback.title, feedback.body);
        await reload();
        setError(feedback.body);
      }
    };
    if (!edited && message.gatekeeper_status === "passed" && message.status === "pending_approval") {
      setBusy(`approve:${message.id}`);
      try {
        await approvePassed([message.id]);
      } catch (err) {
        const messageText = errorMessage(err);
        toast.info("Not approved", messageText);
        await reload();
        setError(messageText);
      } finally {
        setBusy(null);
      }
      return;
    }
    try {
      if (edited) {
        await updateMessageContent(user.uid, message.id, { subject, body });
        clearEmailDraft(message.id);
      }
    } catch (err) {
      setError(errorMessage(err));
      return;
    }
    gate([message.id], "approve", approvePassed);
  };

  /**
   * The Studio already saved AND approved these rows on the server. Merge them
   * into the page immediately (so the Approved tab and its badge update in the
   * same frame) and then re-fetch so the tabs are confirmed by the database.
   */
  const syncApprovedRewrites = async (updated: ApprovedRewriteMessage[]) => {
    if (updated.length > 0) {
      const approvedById = new Map(updated.map((m) => [m.id, m] as const));
      setMessages((prev) =>
        prev.map((m) => {
          const next = approvedById.get(m.id);
          if (!next) return m;
          return {
            ...m,
            subject: next.subject,
            body: next.body,
            status: (next.status === "scheduled" ? "scheduled" : "approved") as Message["status"],
            approved_at: next.approved_at,
            ...(next.status === "scheduled"
              ? {
                  scheduled_for: next.scheduled_for ?? m.scheduled_for,
                  schedule_timezone: next.schedule_timezone ?? m.schedule_timezone,
                }
              : {}),
          };
        }),
      );
      setSelectedIds((prev) => prev.filter((id) => !approvedById.has(id)));
      // Server-side writes never touch the browser read cache, so drop it before
      // the confirming refetch — otherwise the tab snaps back to Awaiting approval.
      invalidateDataCache("messages");

      const leadIds = new Set(
        messages.filter((m) => approvedById.has(m.id)).map((m) => m.lead_id),
      );
      await Promise.all(
        Array.from(leadIds).map((leadId) =>
          updateLeadFields(user.uid, leadId, { status: "approved" }).catch(() => undefined),
        ),
      );
    }
    // The Studio stays open and advances to the next email.
    await reload();
    void refreshStudioCount();
  };

  /**
   * Move approved emails back to Awaiting approval. Only `approved` rows are
   * eligible, so a sent email can never be pulled back into the queue.
   */
  const revertToReview = async (options: {
    ids?: string[];
    scope: "single" | "selected" | "all";
  }) => {
    const approvedIds = new Set(
      rows.filter((m) => m.status === "approved" && (!campaign || m.campaign_id === campaign)).map((m) => m.id),
    );
    const count =
      options.scope === "all"
        ? approvedIds.size
        : (options.ids ?? []).filter((id) => approvedIds.has(id)).length;
    if (count === 0) {
      toast.info("Nothing to move back", "Only approved emails can return to Awaiting approval.");
      return;
    }
    const campaignName = campaigns.find((c) => c.id === campaign)?.name;
    const ok = await confirmDialog({
      title:
        options.scope === "single"
          ? "Move this email back to review?"
          : `Move ${count} approved email${count === 1 ? "" : "s"} back to Awaiting approval?`,
      message: `${
        campaignName && options.scope === "all" ? `In ${campaignName}. ` : ""
      }Nothing will be deleted or sent. The emails return to Awaiting approval so you can edit them again.`,
      confirmLabel: options.scope === "single" ? "Move back to review" : `Move ${count} back`,
    });
    if (!ok) return;
    setBusy("revert");
    setError(null);
    setNotice(null);
    try {
      const changed = await revertApprovedMessages(
        user.uid,
        options.scope === "all"
          ? { campaignId: campaign || null }
          : { ids: options.ids },
      );
      setSelectedIds((prev) => prev.filter((id) => !(options.ids ?? []).includes(id)));
      closeDrawer();
      await reload();
      if (countToastTone(changed) === "success") {
        toast.success(
          `${changed} email${changed === 1 ? "" : "s"} moved back to Awaiting approval`,
          "Nothing was sent or deleted. Edit and approve again when ready.",
        );
      } else {
        toast.info("Nothing moved back", "Those emails were no longer approved, so nothing changed.");
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const saveDraftOnly = async (message: MessageRow) => {
    setBusy(`save:${message.id}`);
    setError(null);
    try {
      await updateMessageContent(user.uid, message.id, { subject, body });
      clearEmailDraft(message.id);
      toast.success("Changes saved", "It stays under Awaiting approval.");
      setReview({ ...message, subject, body });
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  /**
   * Every send and schedule goes through here first: the passing emails
   * continue immediately, the failing ones are held aside with a fix.
   */
  const gate = useCallback(
    (
      ids: string[],
      intent: "send" | "schedule" | "approve",
      onProceed: (
        passing: string[],
        summary: GatekeeperRunSummary,
      ) => Promise<number | void> | number | void,
      repairOnly = false,
    ) => {
      const unique = Array.from(new Set(ids.filter(Boolean)));
      if (unique.length === 0) {
        toast.info("Nothing to check", "Select at least one email first.");
        return;
      }
      setGatekeeperRun({
        ids: unique,
        intent,
        onProceed,
        repairOnly,
        labelFor: (id) => {
          const row = rows.find((item) => item.id === id);
          return gatekeeperCardLabel({
            company: row?.business,
            contactName: row?.contact_name,
            email: row?.lead_email,
          });
        },
      });
    },
    [rows, toast],
  );

  const sendNow = async (message: MessageRow) => {
    // Save the visible draft first so the Gatekeeper checks exactly what sends.
    try {
      if (subject !== (message.subject ?? "") || body !== (message.body ?? "")) {
        await updateMessageContent(user.uid, message.id, { subject, body });
        clearEmailDraft(message.id);
      }
    } catch (err) {
      setError(errorMessage(err));
      return;
    }
    gate([message.id], "send", () => performSendNow(message));
  };

  const performSendNow = async (message: MessageRow) => {
    setBusy(`send:${message.id}`);
    setError(null);
    setNotice(null);
    try {
      if (!workspaceToken) {
        const ok = await reconnectWorkspace();
        if (!ok) throw new Error("Connect Google before sending emails.");
      }
      if (subject !== (message.subject ?? "") || body !== (message.body ?? "")) {
        // Edited copy voids the verdict; the checkpoint already passed the
        // saved copy, so re-approve through the server service only.
        await updateMessageContent(user.uid, message.id, { subject, body });
        clearEmailDraft(message.id);
      }
      if (message.status !== "approved") {
        const approval = await approveMessages(user.uid, { scope: "selected", ids: [message.id] });
        if (approval.counts.approved === 0) {
          throw new Error(approval.skipped[0]?.reason ?? "This email could not be approved, so it was not sent.");
        }
      }
      const result = await sendMessageNow(user.uid, message.id);
      setNotice(result.info);
      closeDrawer();
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const ensureWorkspace = async () => {
    if (workspaceToken) return;
    const ok = await reconnectWorkspace();
    if (!ok) throw new Error("Connect Google before sending emails.");
  };

  /** Send the whole approved queue now, whatever the clock says. */
  const performSendAllNow = async () => {
    setBusy("send");
    setError(null);
    setNotice(null);
    try {
      await ensureWorkspace();
      const result = await drainSendQueue(user.uid, { campaignId: campaign || undefined, limit: 2 });
      setSendOpen(false);
      await reload();
      if (result.processed > 0) {
        toast.success(
          `Sent ${result.processed} email${result.processed === 1 ? "" : "s"}`,
          result.errors[0] ?? "Gmail confirmed every send.",
        );
      } else {
        const message = result.info ?? result.errors[0] ?? "Nothing was sent.";
        setNotice(message);
        toast.info("Nothing sent", message);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  /** Send an explicit subset now (the in-window half of a mixed batch). */
  const sendChosenNow = async (ids: string[]) => {
    await ensureWorkspace();
    let sent = 0;
    const failures: string[] = [];
    for (const id of ids) {
      try {
        await sendMessageNow(user.uid, id);
        sent += 1;
      } catch (err) {
        failures.push(errorMessage(err));
      }
    }
    return { sent, failures };
  };

  /**
   * Autonomous 1-by-1 "Fix until pass, then schedule" engine for Approved / Held
   * emails — never stops with a passive "held on the Approved tab" dead end.
   */
  const runScheduleApprovedAutoFix = async (targets: string[]) => {
    const unique = Array.from(new Set(targets.filter(Boolean)));
    if (unique.length === 0) return;
    scheduleStopRef.current = false;
    const businessById: Record<string, string> = {};
    for (const row of rows) {
      businessById[row.id] = row.displayName;
    }
    setBusy("schedule");
    setScheduleBusy(true);
    setError(null);
    setNotice(null);
    setSendOpen(false);
    setSchedulePlan(null);
    try {
      const outcome = await scheduleApprovedWithAutoFix({
        messageIds: unique,
        businessById,
        stopRef: scheduleStopRef,
        onLiveState: (state) => setScheduleLiveState(state),
      });
      await reload();
      if (outcome.scheduledIds.length > 0) {
        toast.success(
          `Scheduled ${outcome.scheduledIds.length} email${outcome.scheduledIds.length === 1 ? "" : "s"}`,
          outcome.nextAt
            ? `First one goes out ${formatInTimeZone(outcome.nextAt, userTimeZone)} your time.${
                outcome.heldItems.length > 0 ? ` ${outcome.heldItems.length} moved to Held by Gatekeeper.` : ""
              }`
            : outcome.summary,
        );
      } else if (outcome.heldItems.length > 0) {
        setNotice(
          `${outcome.heldItems.length} email${outcome.heldItems.length === 1 ? "" : "s"} could not pass (${outcome.heldItems[0]?.reason}). Review or delete them on Held by Gatekeeper.`,
        );
      } else {
        setNotice(outcome.summary);
        toast.info("Nothing scheduled", outcome.summary);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setScheduleBusy(false);
      setBusy(null);
    }
  };

  /** Queue approved emails with autonomous auto-fix & 1-by-1 scheduling. */
  const scheduleAll = async (ids?: string[]) => {
    const targets = ids && ids.length > 0 ? ids : approvedBatch.map((message) => message.id);
    await runScheduleApprovedAutoFix(targets);
  };

  /**
   * Batch research: plan the chunked run once, then send 2–3 leads per request
   * so a long campaign never times out. Progress is saved after every chunk.
   */
  const startBatchResearch = async (
    mode: "next" | "selected" | "campaign",
    limit?: number,
  ) => {
    if (researchBatch) return;
    const pool = mode === "selected" ? leads.filter((l) => selectedLeadIds.includes(l.id)) : researchPool;
    const plan = buildResearchBatchPlan({
      leads: pool,
      mode,
      limit,
      selectedIds: selectedLeadIds,
    });
    if (plan.leadIds.length === 0) {
      toast.info("Nothing to research", plan.diagnostics.summary);
      return;
    }
    researchControl.current = { paused: false, stopped: false };
    setError(null);
    setResearchBatch({
      paused: false,
      done: 0,
      verified: 0,
      skipped: plan.skipped.length,
      total: plan.leadIds.length,
    });
    try {
      const outcome = await runResearchBatch({
        chunks: plan.chunks,
        control: researchControl.current,
        onProgress: (progress) =>
          setResearchBatch({
            paused: researchControl.current.paused,
            done: progress.done,
            verified: progress.verified,
            skipped: progress.skipped + plan.skipped.length,
            total: progress.total,
          }),
      });
      await reload();
      const researchSummary = `${outcome.verified} verified · ${outcome.skipped + plan.skipped.length} skipped.${outcome.verified > 0 ? " Rewrite now uses this proof." : ""}`;
      if (outcome.verified > 0 && !outcome.stopped) {
        toast.success("Batch research finished", researchSummary);
      } else {
        toast.info(outcome.stopped ? "Research stopped" : "Batch research finished", researchSummary);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setResearchBatch(null);
    }
  };

  /** Build the human preview for a batch schedule before anything is written. */
  const openScheduleBatch = (mode: ScheduleBatchMode) => {
    const selection = selectApprovedForScheduling({
      approved: approvedBatch.map((message) => ({ id: message.id, leadId: message.lead_id })),
      leads: leadMap,
      mode,
      selectedIds,
    });
    if (selection.ids.length === 0) {
      toast.info(
        "Nothing to schedule",
        selection.excluded.length > 0
          ? "Every selected contact has bounced, replied, stopped or is suppressed."
          : "Approve an email first, then schedule the batch.",
      );
      return;
    }
    const wanted = new Set(selection.ids);
    const targets = approvedBatch.filter((message) => wanted.has(message.id));
    const plan = planEmailSchedule({
      candidates: targets.map((message) => ({
        id: message.id,
        lead: leadMap.get(message.lead_id) ?? null,
        campaign: message.campaign_id ? campaignMap.get(message.campaign_id) ?? null : null,
        kind: message.kind,
        step: message.step,
      })),
      capacity: { usedToday: capState.sentToday, dailyCap: capState.dailyCap },
      bookedSlots: initialMessages
        .filter((m) => m.status === "scheduled" && m.scheduled_for)
        .map((m) => m.scheduled_for),
    });
    setSchedulePlan({
      ids: selection.ids,
      requested: targets.length,
      nextAt: plan.nextAt,
      summary: describeScheduleBatch({
        plan,
        dailyCap: capState.dailyCap,
        requested: targets.length,
        excludedCount: selection.excluded.length,
      }),
    });
  };

  const confirmScheduleBatch = async () => {
    if (!schedulePlan) return;
    const ids = schedulePlan.ids;
    await runScheduleApprovedAutoFix(ids);
  };

  /**
   * The dialog's primary action. "Send" on a mixed batch sends only the
   * in-window emails and queues the rest; off-window it schedules instead.
   */
  const handlePrimarySend = async (split: SendSplit) => {
    if (split.scheduleAll && !split.sendIds) {
      await scheduleAll();
      return;
    }
    const targets = split.sendIds?.length ? split.sendIds : approvedBatch.map((message) => message.id);
    gate(targets, "send", (passing) => performPrimarySend(split, passing));
  };

  const performPrimarySend = async (split: SendSplit, passing: string[]) => {
    if (passing.length === 0 && split.scheduleIds.length === 0) {
      toast.info("Nothing sent", "No email passed Gatekeeper, so nothing was sent.");
      return;
    }
    setBusy("send");
    setError(null);
    setNotice(null);
    try {
      await ensureWorkspace();
      let sent = 0;
      let failures: string[] = [];
      {
        const result = await sendChosenNow(passing);
        sent = result.sent;
        failures = result.failures;
      }
      let scheduled = 0;
      let heldCount = 0;
      let scheduleSummary = "";
      if (split.scheduleIds.length > 0) {
        const outcome = await scheduleApprovedWithAutoFix({
          messageIds: split.scheduleIds,
          stopRef: scheduleStopRef,
          onLiveState: (state) => setScheduleLiveState(state),
        });
        scheduled = outcome.scheduledIds.length;
        heldCount = outcome.heldItems.length;
        scheduleSummary = outcome.summary;
      }
      setSendOpen(false);
      await reload();
      if (sent > 0 || scheduled > 0) {
        const parts = [
          sent > 0 ? `Sent ${sent} email${sent === 1 ? "" : "s"}` : null,
          scheduled > 0 ? `scheduled ${scheduled}` : null,
          heldCount > 0 ? `${heldCount} held by Gatekeeper` : null,
          failures.length > 0 ? `${failures.length} failed` : null,
        ].filter(Boolean);
        const title = parts.join(", ");
        const detail =
          failures[0] ??
          (heldCount > 0 ? scheduleSummary : sent > 0 ? "Gmail confirmed every send." : scheduleSummary);
        if (failures.length > 0 || heldCount > 0) toast.info(title, detail);
        else toast.success(title, detail);
      } else {
        const message =
          failures[0] ??
          (heldCount > 0 ? scheduleSummary : "Nothing was sent or scheduled.");
        setNotice(message);
        toast.info("Nothing sent", message);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  /** Force send every approved email, even outside the window. */
  const forceSendAll = async () => {
    gate(approvedBatch.map((message) => message.id), "send", () => performSendAllNow());
  };

  const scheduleOne = async (messageId: string) => {
    await scheduleAll([messageId]);
  };

  /** Send one queued email right now without waiting for its window. */
  const sendScheduledNow = async (messageId: string) => {
    gate([messageId], "send", () => performSendScheduledNow(messageId));
  };

  const performSendScheduledNow = async (messageId: string) => {
    setBusy(`send:${messageId}`);
    setError(null);
    setNotice(null);
    try {
      await ensureWorkspace();
      const result = await sendMessageNow(user.uid, messageId);
      toast.success("Sent now", result.info);
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  /** Cancel one or more queued sends (or recover canceled rows) cleanly back to Approved. */
  const cancelSchedulesBulk = async (ids: string[], opts?: { mode?: "cancel" | "recover" }) => {
    const unique = Array.from(new Set(ids.filter(Boolean)));
    if (unique.length === 0) return;
    const mode = opts?.mode ?? "cancel";
    setBusy(unique.length === 1 ? `cancel-schedule:${unique[0]}` : "cancel_schedules_bulk");
    setError(null);
    try {
      const res = await cancelScheduledMessages(user.uid, { messageIds: unique });
      const updatedSet = new Set(res.updatedIds);
      const nowIso = new Date().toISOString();
      if (updatedSet.size > 0) {
        setMessages((prev) =>
          prev.map((m) =>
            updatedSet.has(m.id)
              ? {
                  ...m,
                  status: "approved",
                  scheduled_for: null,
                  schedule_timezone: null,
                  schedule_reason: null,
                  processing_started_at: null,
                  approved_at: m.approved_at || nowIso,
                }
              : m,
          ),
        );
        setSelectedIds((prev) => prev.filter((id) => !updatedSet.has(id)));
      }
      if (res.updatedIds.length === 0) {
        toast.info(
          "Nothing changed",
          mode === "recover"
            ? "Those emails were no longer cancelled, so nothing moved back to Approved."
            : "Those emails were no longer scheduled, so no schedule was cancelled.",
        );
      } else if (mode === "recover") {
        toast.success(
          res.updatedIds.length === 1
            ? "Moved back to Approved."
            : `Moved ${res.updatedIds.length} cancelled emails back to Approved.`,
          "You can send now, or schedule for their best send time.",
        );
      } else {
        toast.success(
          res.updatedIds.length <= 1
            ? "Schedule cancelled — moved back to Approved."
            : `${res.updatedIds.length} schedules cancelled — moved back to Approved.`,
          "Wording unchanged. Send now or schedule whenever you are ready.",
        );
      }
      if (review && updatedSet.has(review.id)) {
        setReview((prev) =>
          prev
            ? {
                ...prev,
                status: "approved",
                scheduled_for: null,
                schedule_timezone: null,
                schedule_reason: null,
                processing_started_at: null,
              }
            : prev,
        );
      }
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const cancelSchedule = async (messageId: string) => {
    await cancelSchedulesBulk([messageId], { mode: "cancel" });
  };

  const repackScheduled = async () => {
    const unsentCount = messages.filter(
      (m) => m.status === "scheduled" && !m.gmail_id,
    ).length;
    if (unsentCount === 0) {
      toast.info("Nothing to tighten", "There are no unsent scheduled emails right now.");
      return;
    }
    const ok = await confirmDialog({
      title: "Tighten scheduled queue gaps?",
      message: `Checks ${unsentCount} unsent scheduled email${campaign ? " across ALL campaigns (not just the selected one)" : ""} and separates any that share the same minute into 1-minute gaps. No email is ever moved earlier than its scheduled prime-window time. Anything already sent is skipped.`,
      confirmLabel: `Re-pack ${unsentCount} Email${unsentCount === 1 ? "" : "s"}`,
    });
    if (!ok) return;
    setBusy("repack");
    setError(null);
    try {
      const res = await authedPost<{
        ok: boolean;
        repacked: number;
        firstSendAt: string | null;
        lastSendAt: string | null;
      }>("/api/emails/repack-scheduled", {});
      if (res.repacked > 0) {
        toast.success(
          `Tightened ${res.repacked} email${res.repacked === 1 ? "" : "s"} into 1-min gaps`,
          "No email was moved earlier than its scheduled time.",
        );
      } else {
        toast.info("Already tight", "No scheduled email needed moving, and none was moved earlier.");
      }
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const sendCancelledNow = async (messageId: string) => {
    setBusy(`send:${messageId}`);
    setError(null);
    try {
      await cancelScheduledMessages(user.uid, { messageIds: [messageId] });
      await reload();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(null);
      return;
    }
    setBusy(null);
    gate([messageId], "send", () => performSendScheduledNow(messageId));
  };

  const rescheduleCancelled = async (messageId: string) => {
    setBusy(`schedule:${messageId}`);
    setError(null);
    try {
      await cancelScheduledMessages(user.uid, { messageIds: [messageId] });
      await reload();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(null);
      return;
    }
    setBusy(null);
    await scheduleAll([messageId]);
  };

  /**
   * Three distinct bulk-approve scopes. Selected and current-view never
   * require a campaign; campaign scope is derived on the server. Counts in
   * the confirmation and the result come from the database response, and
   * every skipped email is explained.
   */
  const bulkApprove = async (scope: BulkApproveScope) => {
    const ids =
      scope === "selected" ? selectedIds : scope === "view" ? searched.map((m) => m.id) : [];
    const eligiblePreview =
      scope === "selected"
        ? selectedApprovableCount
        : scope === "view"
          ? viewApprovableCount
          : campaignApprovableCount;
    const scopeLabel =
      scope === "selected"
        ? `${selectedIds.length} selected email${selectedIds.length === 1 ? "" : "s"}`
        : scope === "view"
          ? `the current filtered view (${searched.length} email${searched.length === 1 ? "" : "s"})`
          : `this campaign`;
    if (scope !== "campaign" && ids.length === 0) {
      setNotice(scope === "selected" ? "Select at least one email first." : "No emails in the current view.");
      return;
    }
    if (scope === "campaign" && !campaign) {
      setError("Pick a campaign first, or approve the selected emails or everything in this view instead.");
      return;
    }
    const ok = await confirmDialog({
      title: `Approve eligible emails in ${scopeLabel}?`,
      message: `${eligiblePreview} look eligible (Gatekeeper-passed and awaiting approval). Greeting-only held emails are repaired to “Hello team,” and Gatekeeper-rechecked first — only a pass is approved. Other held, blocked, unchecked or incompletely researched emails will be skipped and explained — never approved. Nothing will be sent.`,
      confirmLabel: "Approve eligible",
    });
    if (!ok) return;
    setBusy(`bulk-approve:${scope}`);
    setError(null);
    setNotice(null);
    try {
      const result = await approveMessages(user.uid, {
        scope,
        ids,
        campaignId: scope === "campaign" ? campaign : null,
      });
      const summary = bulkApprovalSummaryText(result);
      const reasons = result.skipped.slice(0, 3).map((skip) => skip.reason);
      setNotice(reasons.length ? `${summary} ${reasons.join(" ")}` : summary);
      if (result.counts.approved > 0) {
        toast.success(`Approved ${result.counts.approved} email${result.counts.approved === 1 ? "" : "s"}`, summary);
        const approvedSet = new Set(result.approvedIds);
        setSelectedIds((prev) => prev.filter((selected) => !approvedSet.has(selected)));
      } else {
        toast.info("Nothing approved", summary);
      }
    } catch (err) {
      setError(err instanceof BulkApproveError ? err.message : errorMessage(err));
    } finally {
      setBusy(null);
      await reload();
    }
  };

  /**
   * Check & approve: run Gatekeeper over every unchecked email in scope
   * (chunked, cancellable, honest progress in the checkpoint), then approve
   * only the passes plus any already-passed emails in scope. Held/blocked
   * are never approved; final counts come from the server responses.
   */
  const checkAndApprove = async (scope: "selected" | "view") => {
    const partition = scope === "selected" ? selectedCheckPartition : viewCheckPartition;
    const scopeLabel =
      scope === "selected"
        ? `${selectedIds.length} selected email${selectedIds.length === 1 ? "" : "s"}`
        : `the current filtered view (${searched.length} email${searched.length === 1 ? "" : "s"})`;
    if (partition.checkIds.length === 0) {
      // Nothing to check: fall back to plain bulk approval of the passes.
      await bulkApprove(scope);
      return;
    }
    const ok = await confirmDialog({
      title: `Check & approve emails in ${scopeLabel}?`,
      message:
        `${partition.checkIds.length} email${partition.checkIds.length === 1 ? "" : "s"} will be checked by the Gatekeeper one at a time` +
        (partition.passedIds.length
          ? `, and ${partition.passedIds.length} already-passed email${partition.passedIds.length === 1 ? "" : "s"} will be approved with the new passes`
          : "") +
        `. Only Gatekeeper-passed emails are approved; held or blocked emails stay in review with their reasons` +
        (partition.skipped.length
          ? `, and ${partition.skipped.length} ineligible email${partition.skipped.length === 1 ? "" : "s"} will be skipped with a reason`
          : "") +
        `. Checking ${partition.checkIds.length} emails can take a while — you can cancel and keep the passes recorded so far. Nothing will be sent.`,
      confirmLabel: `Check & approve (${partition.checkIds.length + partition.passedIds.length})`,
    });
    if (!ok) return;
    setError(null);
    setNotice(null);
    // The checkpoint may call back twice (initial passes, then fixed held
    // emails); accumulate so the final counts describe the whole run.
    let totalApproved = 0;
    let totalApprovalSkipped = 0;
    let firstCall = true;
    gate(partition.checkIds, "approve", async (passingIds, summary) => {
      const approveIds = Array.from(
        new Set([...(firstCall ? partition.passedIds : []), ...passingIds]),
      );
      firstCall = false;
      let approved = 0;
      let approvalSkipped = 0;
      const skipReasons: string[] = [];
      if (approveIds.length > 0) {
        const result = await approveMessages(user.uid, { scope: "selected", ids: approveIds });
        approved = result.counts.approved;
        approvalSkipped = result.counts.skipped;
        skipReasons.push(...result.skipped.slice(0, 3).map((skip) => skip.reason));
        const approvedSet = new Set(result.approvedIds);
        setSelectedIds((prev) => prev.filter((selected) => !approvedSet.has(selected)));
      }
      totalApproved += approved;
      totalApprovalSkipped += approvalSkipped;
      const text = checkAndApproveSummaryText({
        checked: summary.checked,
        approved: totalApproved,
        held: summary.held,
        blocked: summary.blocked,
        skipped: partition.skipped.length + totalApprovalSkipped,
      });
      setNotice(skipReasons.length ? `${text} ${skipReasons.join(" ")}` : text);
      if (totalApproved > 0) {
        toast.success(`Approved ${totalApproved} email${totalApproved === 1 ? "" : "s"}`, text);
      } else {
        toast.info("Nothing approved", text);
      }
      await reload();
      return totalApproved;
    });
  };

  /**
   * Approve a single Gatekeeper-passed email straight from its row, through
   * the same server approval service as bulk approval. The server re-checks
   * everything; a skip comes back with its reason instead of a fake success.
   */
  const approveRow = async (message: MessageRow) => {
    setBusy(`approve:${message.id}`);
    setError(null);
    setNotice(null);
    try {
      const result = await approveMessages(user.uid, { scope: "selected", ids: [message.id] });
      const feedback = singleApproveFeedback(result);
      if (feedback.ok) {
        toast.success("Approved", `${message.displayName} is ready to schedule. Nothing was sent.`);
        setSelectedIds((prev) => prev.filter((id) => id !== message.id));
        await reload();
      } else {
        toast.info(feedback.title, feedback.body);
        await reload();
        setError(feedback.body);
      }
    } catch (err) {
      const messageText = err instanceof BulkApproveError ? err.message : errorMessage(err);
      toast.info("Not approved", messageText);
      await reload();
      setError(messageText);
    } finally {
      setBusy(null);
    }
  };

  const act = async (action: "approve_all" | "reject" | "regenerate", id?: string) => {
    setBusy(action);
    setError(null);
    setNotice(null);
    try {
      if (action === "approve_all") {
        // Legacy entry point = approve eligible emails in the current
        // filtered view. No campaign selection is required.
        await bulkApprove("view");
      } else if (id) {
        const currentMsg = messages.find((m) => m.id === id);
        if (!currentMsg) throw new Error("Message not found.");

        if (action === "reject") {
          await updateMessageStatus(user.uid, id, "cancelled");
          toast.info("Rejected", "This email will never be sent.");
          closeDrawer();
        } else if (action === "regenerate") {
          const lead = leads.find((l) => l.id === currentMsg.lead_id);
          const camp = campaigns.find((c) => c.id === currentMsg.campaign_id);
          if (!lead || !camp) throw new Error("Lead or campaign record is missing.");
          const [settings, knowledge] = await Promise.all([
            getSettings(user.uid),
            buildLiveKnowledgeDigest(user.uid),
          ]);
          const originalSent =
            currentMsg.kind === "followup"
              ? messages.find((m) => m.lead_id === lead.id && m.status === "sent")
              : undefined;

          const { composed } = await authedPost<{ composed: ComposedEmail }>("/api/ai/compose", {
            kind: currentMsg.kind,
            lead,
            research: lead.research,
            campaign: camp.config,
            settings,
            knowledge,
            original: originalSent,
            step: currentMsg.step,
            model: settings.model,
          });
          await updateMessageContent(user.uid, id, {
            subject: composed.subject,
            body: composed.body,
            angle: composed.angle,
            rationale: composed.rationale,
            service: composed.service,
          });
          setSubject(composed.subject);
          setBody(composed.body);
          setNotice("Draft rewritten.");
        }
      }
      await reload();
    } catch (err) {
      setError(
        err instanceof BulkApproveError
          ? err.message
          : errorMessage(err),
      );
    } finally {
      setBusy(null);
    }
  };

  /** Remove one email record that will never be sent. */
  const removeMessage = async (message: MessageRow) => {
    const ok = await confirmDialog({
      title: "Delete this email?",
      message:
        "The email record is deleted from your account. The prospect stays in Leads, and nothing is sent.",
      confirmLabel: "Delete email",
      tone: "bad",
    });
    if (!ok) return;
    setBusy(`delete:${message.id}`);
    setError(null);
    try {
      await deleteMessage(user.uid, message.id);
      closeDrawer();
      await reload();
      toast.success("Email deleted", "It has been removed from the queue.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  /**
   * Repair and re-queue the rows a manual "Retry" used to be needed for:
   * failed rows with no recorded attempt and rows held by the Gatekeeper.
   */
  const autoFixFailed = async () => {
    const ok = await confirmDialog({
      title: "Fix failed emails in all campaigns?",
      message: "This repairs and re-queues failed emails across every campaign, not just the selected one. Anything that still cannot pass Gatekeeper stays held for a person.",
      confirmLabel: "Fix all failed",
      tone: "info",
    });
    if (!ok) return;
    setBusy("auto_fix_failed");
    setError(null);
    setNotice(null);
    try {
      const result = await authedPost<{
        examined: number;
        repaired: number;
        held: number;
        scheduled: number;
      }>("/api/emails/requeue-failed", {}, { timeoutMs: 35_000 });
      await reload();
      const autoFixSummary = `${result.repaired} repaired \u00b7 ${result.scheduled} re-queued${
        result.held ? ` \u00b7 ${result.held} still need a human` : ""
      }.`;
      if (result.repaired > 0 || result.scheduled > 0) {
        toast.success("Auto-fix finished", autoFixSummary);
      } else {
        toast.info("Auto-fix checked", autoFixSummary);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const fixAndRerun = async (ids: string[]) => {
    if (ids.length === 0) return;
    fixStopRef.current = false;
    const businessById: Record<string, string> = {};
    for (const row of rows) {
      businessById[row.id] = row.displayName;
    }
    setBusy(ids.length === 1 ? `fix:${ids[0]}` : "fix_all_failed");
    setError(null);
    setNotice(null);
    setFixProgress(
      ids.length === 1
        ? `Fixing ${businessById[ids[0]] ?? "email"}: verifying address & scheduling…`
        : `Fixing 1 of ${ids.length}: finding valid email & scheduling…`,
    );
    try {
      const outcome = await runFixAndRerunFailed({
        messageIds: ids,
        businessById,
        stopRef: fixStopRef,
        onProgress: (msg) => setFixProgress(msg),
        onLiveState: (state) => setFixLiveState(state),
      });
      await reload();
      if (outcome.sentNowIds.length > 0 || outcome.scheduledIds.length > 0) {
        toast.success("Fix complete", outcome.summary);
      } else {
        toast.info("Fix checked", outcome.summary);
      }
      if (review && ids.includes(review.id)) {
        closeDrawer();
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setFixProgress(null);
      setBusy(null);
    }
  };

  const deleteUnfixableFailed = async (
    ids: string[],
    options?: { isBatchUnfixable?: boolean; deleteUncontactableLead?: boolean },
  ) => {
    if (ids.length === 0) return;
    // Every delete confirms, and the copy discloses when an uncontactable
    // lead may be deleted with the email.
    const isPlural = ids.length > 1;
    const ok = await confirmDialog({
      title: options?.isBatchUnfixable
        ? `Permanently delete ${ids.length} unfixable failed email${ids.length === 1 ? "" : "s"} from the system?`
        : isPlural
          ? `Permanently delete ${ids.length} selected emails?`
          : "Permanently delete this email?",
      message: deleteConfirmationMessage({
        count: ids.length,
        deleteUncontactableLead: options?.deleteUncontactableLead,
      }),
      confirmLabel: options?.isBatchUnfixable ? "Delete All Unfixable" : isPlural ? "Delete Selected" : "Delete email",
      tone: "bad",
    });
    if (!ok) return;
    const idSet = new Set(ids);
    setBusy(ids.length === 1 ? `delete:${ids[0]}` : "delete_unfixable");
    setError(null);
    try {
      const removed = await deleteMessages(user.uid, ids, {
        deleteUncontactableLead: Boolean(options?.deleteUncontactableLead),
      });
      setMessages((prev) => prev.filter((m) => !idSet.has(m.id)));
      setSelectedIds((prev) => prev.filter((sid) => !idSet.has(sid)));
      await reload();
      if (review && idSet.has(review.id)) closeDrawer();
      if (removed > 0) {
        toast.success(
          removed === 1 ? "Email permanently deleted" : `Permanently deleted ${removed} emails`,
          "Removed from the system.",
        );
      } else {
        toast.info("Nothing deleted", "Those emails were already gone, so nothing changed.");
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  /** Clear the whole rejected/failed pile in one confirmed action. */
  const removeRejected = async () => {
    const ids = inCampaign
      .filter((m) => m.status === "cancelled" || m.status === "failed")
      .map((m) => m.id);
    if (ids.length === 0) return;
    const ok = await confirmDialog({
      title: `Delete ${ids.length} rejected and failed email${ids.length === 1 ? "" : "s"}?`,
      message:
        `${campaign ? "Only emails in the selected campaign are deleted. " : "Emails in all campaigns are deleted. "}These records and their open history are removed. Prospects stay in Leads, and nothing is sent. This cannot be undone.`,
      confirmLabel: "Delete them",
      tone: "bad",
    });
    if (!ok) return;
    setBusy("delete_rejected");
    setError(null);
    setNotice(null);
    try {
      const removed = await deleteMessages(user.uid, ids);
      await reload();
      if (removed > 0) {
        toast.success(
          "Rejected and failed emails deleted",
          `${removed} record${removed === 1 ? "" : "s"} removed from your account.`,
        );
      } else {
        toast.info("Nothing deleted", "Those records were already gone, so nothing changed.");
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const refreshAutopilot = useCallback(async (): Promise<AutopilotMission | null> => {
    try {
      const res = await authedGet<{ missions: AutopilotMission[] }>("/api/autopilot/missions");
      const mission = res.missions[0] ?? null;
      setAutopilotMission(mission);
      if (mission?.status !== "paused") setAutopilotError(null);
      return mission;
    } catch {
      // The strip is a convenience; a failed poll leaves the last known truth.
      return null;
    }
  }, []);

  useEffect(() => {
    // Deferred one tick so the initial read never sets state inside the effect.
    const boot = window.setTimeout(() => void refreshAutopilot(), 0);
    return () => window.clearTimeout(boot);
  }, [refreshAutopilot]);

  const autopilotMode = autopilotMission ? autopilotPollingMode(autopilotMission.status) : "idle";
  const autopilotMissionId = autopilotMission?.id ?? null;

  // Browser driver: nudge the mission while it is genuinely running. The cron
  // driver keeps the same mission moving when the tab is closed.
  //
  // A stopped, paused, finished or cooling-down mission starts no timer at all,
  // so nothing keeps loading at "0 of N" after the row is stopped in Supabase.
  useEffect(() => {
    if (autopilotMode !== "tick" || !autopilotMissionId) return undefined;
    const missionId = autopilotMissionId;
    let cancelled = false;
    const run = async () => {
      // A background tab must not keep loading the mission: every tick loads a
      // full owner context on the server and streams it back.
      if (cancelled || autopilotTick.current) return;
      if (typeof document !== "undefined" && document.hidden) return;
      autopilotTick.current = true;
      try {
        // Watchdog: one hung tick must never block the driver forever.
        const result = await authedPost<{ ok?: boolean; error?: string; paused?: boolean; mission?: AutopilotMission | null }>(
          "/api/autopilot/tick",
          { missionId, maxItems: 2 },
          { silent: true, timeoutMs: MISSION_TICK_TIMEOUT_MS },
        );
        if (cancelled) return;
        if (result?.ok === false && result.error) {
          autopilotFatalCount.current += 1;
          setAutopilotError(result.error);
        } else {
          autopilotFatalCount.current = 0;
        }
        // The tick response carries the mission: a second GET after every
        // tick doubled mission invocations (tick + refresh every 8s).
        if (result?.mission) {
          setAutopilotMission(result.mission);
          if (result.mission.status === "paused" && result.mission.last_error) {
            setAutopilotError(result.mission.last_error);
          }
        } else {
          const refreshed = await refreshAutopilot();
          if (refreshed?.status === "paused" && refreshed.last_error) setAutopilotError(refreshed.last_error);
        }
      } catch (err) {
        if (cancelled) return;
        // Inline only — a polling tick never opens a toast.
        autopilotFatalCount.current += 1;
        setAutopilotError(errorMessage(err));
        if (autopilotFatalCount.current >= 2) await refreshAutopilot();
      } finally {
        autopilotTick.current = false;
      }
    };
    const first = window.setTimeout(() => void run(), 800);
    const timer = window.setInterval(() => void run(), 12_000);
    // Resume immediately when the tab becomes visible or the network
    // returns, instead of waiting for the next interval after a hang.
    const wake = () => { if (!document.hidden) void run(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => {
      cancelled = true;
      window.clearTimeout(first);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [autopilotMode, autopilotMissionId, refreshAutopilot]);

  // Cooling-down wake-up: the tick effect above only runs while "running",
  // so without this a mission that naps would never resume from the browser
  // driver (only an external cron could wake it). Schedule one tick for
  // when the nap ends; the server wakes the mission and work continues.
  const autopilotPausedUntil = autopilotMission?.paused_until ?? null;
  const autopilotStatus = autopilotMission?.status ?? null;
  useEffect(() => {
    if (autopilotStatus !== "cooling_down" || !autopilotMissionId) return undefined;
    const until = autopilotPausedUntil ? Date.parse(autopilotPausedUntil) : NaN;
    const delay = Number.isFinite(until)
      ? Math.min(Math.max(until - Date.now() + 500, 1_000), 11 * 60_000)
      : 60_000;
    const missionId = autopilotMissionId;
    const timer = window.setTimeout(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void authedPost("/api/autopilot/tick", { missionId, maxItems: 1 }, { silent: true })
        .catch(() => undefined)
        .then(() => refreshAutopilot());
    }, delay);
    return () => window.clearTimeout(timer);
  }, [autopilotStatus, autopilotPausedUntil, autopilotMissionId, refreshAutopilot]);

  const startAutopilot = async (goal: AutopilotGoal) => {
    if (autopilotBusy) return;
    const scopeLabel = selectedIds.length > 0
      ? `the ${selectedIds.length} selected email${selectedIds.length === 1 ? "" : "s"}`
      : campaign
        ? "all waiting emails in the selected campaign"
        : "all waiting emails in every campaign";
    const proceed = await confirmDialog({
      title: "Start autopilot?",
      message: `Autopilot will work on ${scopeLabel}. Gatekeeper still decides what can be approved or scheduled; held emails stay held.`,
      confirmLabel: "Start autopilot",
      tone: "info",
    });
    if (!proceed) return;
    setAutopilotBusy(true);
    setError(null);
    setAutopilotError(null);
    autopilotFatalCount.current = 0;
    try {
      const res = await authedPost<{ mission: AutopilotMission; itemCount: number; message: string }>(
        "/api/autopilot/missions",
        {
          goal,
          sourceStatus: "pending_approval",
          campaignId: campaign || undefined,
          messageIds: selectedIds.length > 0 ? selectedIds : undefined,
        },
      );
      setAutopilotMission(res.mission);
      setNotice(res.message);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setAutopilotBusy(false);
    }
  };

  const controlAutopilot = async (action: "pause" | "resume" | "stop") => {
    const mission = autopilotMission;
    if (!mission || autopilotBusy) return;
    setAutopilotBusy(true);
    try {
      const res = await authedPost<{ mission: AutopilotMission }>(
        `/api/autopilot/missions/${mission.id}`,
        { action },
      );
      setAutopilotMission(res.mission);
      autopilotFatalCount.current = 0;
      if (action === "resume") setAutopilotError(null);
      if (action === "stop") setNotice("Mission stopped. Everything finished so far is saved.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setAutopilotBusy(false);
    }
  };

  const allOnPageSelected = paged.length > 0 && paged.every((m) => selectedIds.includes(m.id));

  return (
    <main className="page">
      <WorkspaceHeader
        eyebrow="Initial emails"
        title="Email Review"
        summary="Approve the drafts that pass Gatekeeper, then schedule them. Follow-ups are under Follow-ups."
        moreLabel="More tools"
        primary={
            tab === "cancelled,failed,bounced" && fixableFailedIds.length > 0 ? (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={busy !== null}
                onClick={() => void fixAndRerun(fixableFailedIds)}
              >
                {busy === "fix_all_failed" ? "Fixing…" : `Fix failed emails (${fixableFailedIds.length})`}
              </button>
            ) : tab === "held" ? (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={autoFixableHeldIds.length === 0 || busy !== null}
                title={
                  heldSummary.humanOnly > 0
                    ? `Auto-fix attempts only the ${heldSummary.autoFixable} it can fix. The ${heldSummary.humanOnly} that need a person (${heldSummary.humanOnlyLabels.join(", ")}) are left for you.`
                    : undefined
                }
                onClick={() =>
                  gate(
                    autoFixableHeldIds,
                    "schedule",
                    () => undefined,
                    true,
                  )
                }
              >
                {autoFixableHeldIds.length > 0
                  ? `Fix held emails (${autoFixableHeldIds.length})`
                  : "No held emails can be auto-fixed"}
              </button>
            ) : tab === "approved" || tab === "scheduled" || tab === "sent" ? (
              <ActionSplitButton
                label={
                  counts.approved > 10
                    ? "Schedule next 10"
                    : `Schedule approved (${counts.approved})`
                }
                icon={<CalendarClock size={13} aria-hidden="true" />}
                disabled={counts.approved === 0 || busy !== null}
                busy={scheduleBusy}
                onClick={() => openScheduleBatch("next10")}
                title="Queue approved emails for each prospect's best send time. Nothing sends straight away."
                options={[
                  {
                    label: "Next 10 approved",
                    section: "Schedule",
                    icon: <CalendarClock size={14} aria-hidden="true" />,
                    hint: String(Math.min(10, counts.approved)),
                    onSelect: () => openScheduleBatch("next10"),
                    disabled: counts.approved === 0,
                  },
                  {
                    label: "Next 25 approved",
                    section: "Schedule",
                    icon: <CalendarClock size={14} aria-hidden="true" />,
                    hint: String(Math.min(25, counts.approved)),
                    onSelect: () => openScheduleBatch("next25"),
                    disabled: counts.approved === 0,
                  },
                  {
                    label: "All approved",
                    section: "Schedule",
                    icon: <CalendarClock size={14} aria-hidden="true" />,
                    hint: String(counts.approved),
                    onSelect: () => openScheduleBatch("all"),
                    disabled: counts.approved === 0,
                  },
                  {
                    label: "Selected emails",
                    section: "Selected",
                    icon: <Check size={14} aria-hidden="true" />,
                    hint:
                      selectedApprovedIds.length > 0
                        ? String(selectedApprovedIds.length)
                        : "none selected",
                    onSelect: () => openScheduleBatch("selected"),
                    disabled: selectedApprovedIds.length === 0,
                  },
                  {
                    label: "Send now instead…",
                    section: "Send",
                    icon: <Send size={14} aria-hidden="true" />,
                    hint: String(counts.approved),
                    onSelect: () => setSendOpen(true),
                    disabled: counts.approved === 0,
                  },
                ]}
              />
            ) : (
              <ActionSplitButton
                label={
                  loading
                    ? "Loading emails…"
                    : viewUncheckedCount > 0
                      ? `Check & approve (${viewUncheckedCount + viewApprovableCount})`
                      : `Approve eligible (${viewApprovableCount})`
                }
                icon={<Check size={13} aria-hidden="true" />}
                disabled={
                  (viewUncheckedCount === 0 &&
                    viewApprovableCount === 0 &&
                    selectedApprovableCount === 0 &&
                    selectedUncheckedCount === 0) ||
                  busy !== null
                }
                busy={busy !== null && busy.startsWith("bulk-approve")}
                onClick={() =>
                  void (viewUncheckedCount > 0 ? checkAndApprove("view") : bulkApprove("view"))
                }
                title={
                  viewUncheckedCount > 0
                    ? `Gatekeeper-check the ${viewUncheckedCount} unchecked emails in this view and approve only the passes. Nothing is sent.`
                    : "Approve every Gatekeeper-passed email in the current view. Nothing is sent."
                }
                options={[
                  ...(selectedUncheckedCount > 0
                    ? [
                        {
                          label: "Selected emails",
                          section: "Check, then approve passes",
                          icon: <ShieldCheck size={14} aria-hidden="true" />,
                          hint: `${selectedUncheckedCount} unchecked`,
                          onSelect: () => void checkAndApprove("selected"),
                          disabled: busy !== null,
                        },
                      ]
                    : []),
                  ...(viewUncheckedCount > 0
                    ? [
                        {
                          label: "Everything in this view",
                          section: "Check, then approve passes",
                          icon: <ShieldCheck size={14} aria-hidden="true" />,
                          hint: `${viewUncheckedCount} unchecked`,
                          onSelect: () => void checkAndApprove("view"),
                          disabled: busy !== null,
                        },
                      ]
                    : []),
                  {
                    label: "Selected emails",
                    section: "Approve already passed",
                    icon: <Check size={14} aria-hidden="true" />,
                    hint:
                      selectedIds.length > 0
                        ? `${selectedApprovableCount} of ${selectedIds.length} ready`
                        : "none selected",
                    onSelect: () => void bulkApprove("selected"),
                    disabled: selectedApprovableCount === 0 || busy !== null,
                  },
                  {
                    label: "Everything in this view",
                    section: "Approve already passed",
                    icon: <Check size={14} aria-hidden="true" />,
                    hint: `${viewApprovableCount} of ${searched.length} ready`,
                    onSelect: () => void bulkApprove("view"),
                    disabled: viewApprovableCount === 0 || busy !== null,
                  },
                  {
                    label: "Whole campaign",
                    section: "Approve already passed",
                    icon: <Check size={14} aria-hidden="true" />,
                    hint: campaign
                      ? `${campaignApprovableCount} ready${campaignCheckPartition.checkIds.length ? ` · ${campaignCheckPartition.checkIds.length} to check` : ""}`
                      : "pick a campaign",
                    onSelect: () => void bulkApprove("campaign"),
                    disabled:
                      !campaign ||
                      (campaignApprovableCount === 0 && campaignCheckPartition.checkIds.length === 0) ||
                      busy !== null,
                  },
                ]}
              />
            )
          }
          secondary={
            <button type="button" className="btn btn-sm" onClick={openStudio} title="Open the Rewrite Studio queue">
              Rewrite Studio{studioCount > 0 ? ` (${studioCount})` : ""}
            </button>
          }
          more={[
            {
              label: selectedIds.length > 0 ? `Fix & approve selected (${selectedIds.length})` : "Fix & approve all waiting",
              section: "Automate",
              icon: <Sparkles size={14} aria-hidden="true" />,
              hint: "checked first",
              onSelect: () => void startAutopilot("full_to_approved"),
              disabled: autopilotBusy || (autopilotMission !== null && missionIsActive(autopilotMission.status)),
            },
            {
              label: selectedIds.length > 0 ? `Fix, approve and schedule selected (${selectedIds.length})` : "Fix, approve and schedule all",
              section: "Automate",
              icon: <Sparkles size={14} aria-hidden="true" />,
              onSelect: () => void startAutopilot("full_to_scheduled"),
              disabled: autopilotBusy || (autopilotMission !== null && missionIsActive(autopilotMission.status)),
            },
            {
              label: selectedIds.length > 0 ? `Research & rewrite selected (${selectedIds.length})` : "Research & rewrite all waiting",
              section: "Automate",
              icon: <Sparkles size={14} aria-hidden="true" />,
              hint: "in review",
              onSelect: () => void startAutopilot("research_and_rewrite"),
              disabled: autopilotBusy || (autopilotMission !== null && missionIsActive(autopilotMission.status)),
            },
            {
              label: `Research next ${RESEARCH_BATCH_NEXT} prospects`,
              section: "Research",
              icon: <Search size={14} aria-hidden="true" />,
              onSelect: () => void startBatchResearch("next", RESEARCH_BATCH_NEXT),
              disabled: researchBatch !== null || (autopilotMission !== null && missionIsActive(autopilotMission.status)),
            },
            {
              label: `Research next ${RESEARCH_BATCH_NEXT_LARGE} prospects`,
              section: "Research",
              icon: <Search size={14} aria-hidden="true" />,
              onSelect: () => void startBatchResearch("next", RESEARCH_BATCH_NEXT_LARGE),
              disabled: researchBatch !== null || (autopilotMission !== null && missionIsActive(autopilotMission.status)),
            },
            ...(selectedLeadIds.length > 0
              ? [
                  {
                    label: "Research selected prospects",
                    section: "Research",
                    icon: <Search size={14} aria-hidden="true" />,
                    hint: String(selectedLeadIds.length),
                    onSelect: () => void startBatchResearch("selected"),
                    disabled: researchBatch !== null || (autopilotMission !== null && missionIsActive(autopilotMission.status)),
                  },
                ]
              : []),
            {
              label: "Research whole campaign",
              section: "Research",
              icon: <Search size={14} aria-hidden="true" />,
              hint: String(researchQueueDiagnostics(researchPool).eligible),
              onSelect: () => void startBatchResearch("campaign"),
              disabled: researchBatch !== null || (autopilotMission !== null && missionIsActive(autopilotMission.status)),
            },
            {
              label: "Rewrite selected",
              section: "Rewrite",
              icon: <Pencil size={14} aria-hidden="true" />,
              hint: String(Math.min(selectedIds.length, MAX_REWRITE_BATCH)),
              onSelect: () => launchRewrite(selectedIds),
              disabled: selectedIds.length === 0 || busy !== null,
            },
            ...(campaign
              ? [
                  {
                    label: "Rewrite whole campaign",
                    section: "Rewrite",
                    icon: <Pencil size={14} aria-hidden="true" />,
                    hint: String(campaignAllRewriteIds.length),
                    onSelect: () => launchRewrite(campaignAllRewriteIds, { campaignBatch: true }),
                    disabled: campaignAllRewriteIds.length === 0 || busy !== null,
                  },
                ]
              : []),
            ...(selectedApprovedIds.length > 0
              ? [
                  {
                    label: "Send selected now",
                    section: "Selected",
                    icon: <Send size={14} aria-hidden="true" />,
                    hint: String(selectedApprovedIds.length),
                    onSelect: () =>
                      gate(selectedApprovedIds, "send", (passing) =>
                        performPrimarySend({ sendIds: passing, scheduleIds: [], scheduleAll: false }, passing),
                      ),
                    disabled: busy !== null,
                  },
                  {
                    label: `Schedule selected (${selectedApprovedIds.length})`,
                    section: "Selected",
                    icon: <CalendarClock size={14} aria-hidden="true" />,
                    onSelect: () => openScheduleBatch("selected"),
                    disabled: busy !== null,
                  },
                  {
                    label: "Move selected back to review",
                    section: "Selected",
                    icon: <Undo2 size={14} aria-hidden="true" />,
                    hint: String(selectedApprovedIds.length),
                    onSelect: () =>
                      void revertToReview({ scope: "selected", ids: selectedApprovedIds }),
                    disabled: busy !== null,
                  },
                ]
              : []),
            ...(selectedScheduledIds.length > 0
              ? [
                  {
                    label: "Cancel selected sends",
                    section: "Selected",
                    icon: <Undo2 size={14} aria-hidden="true" />,
                    hint: String(selectedScheduledIds.length),
                    onSelect: () => void cancelSchedulesBulk(selectedScheduledIds, { mode: "cancel" }),
                    disabled: busy !== null,
                  },
                ]
              : []),
            {
              label: "Move approved back to review",
              section: "Manage",
              icon: <Undo2 size={14} aria-hidden="true" />,
              hint: String(counts.approved),
              onSelect: () => void revertToReview({ scope: "all" }),
              disabled: counts.approved === 0 || busy !== null,
            },
            {
              label: "Fix failed emails (all campaigns)",
              section: "Manage",
              icon: <Wrench size={14} aria-hidden="true" />,
              onSelect: () => void autoFixFailed(),
              disabled: busy !== null,
            },
            ...(counts.rejected > 0
              ? [
                  {
                    label: "Delete failed and cancelled",
                    section: "Danger zone",
                    icon: <Trash2 size={14} aria-hidden="true" />,
                    hint: String(counts.rejected),
                    onSelect: () => void removeRejected(),
                    disabled: busy !== null,
                    tone: "danger" as const,
                  },
                ]
              : []),
            {
              label: "Reset filters",
              section: "View",
              icon: <RotateCcw size={14} aria-hidden="true" />,
              onSelect: () => {
                resetTab();
                resetCampaign();
                resetPage();
                setQuery("");
                setSelectedIds([]);
                closeDrawer();
              },
            },
          ]}
        meta={
          <>
            <strong>{viewApprovableCount} ready to approve</strong>
            {viewUncheckedCount > 0 ? (
              <span className="wk-meta-line">{viewUncheckedCount} not checked yet</span>
            ) : null}
            <span className="wk-meta-line">
              {counts.approved > 0
                ? `${counts.approved} approved · ready to schedule`
                : "Nothing waiting to schedule"}
            </span>
          </>
        }
      />

      <div className="stack">
        {error && <ErrorBanner onRetry={() => void reload()}>{error}</ErrorBanner>}
        {notice && <Banner tone="info">{notice}</Banner>}

        {autopilotMission &&
          autopilotDismissedId !== autopilotMission.id &&
          !dismissedMissionIds.includes(autopilotMission.id) &&
          !isStaleFinishedMission(autopilotMission) && (
            <AutopilotMissionStrip
              mission={autopilotMission}
              busy={autopilotBusy}
              error={autopilotError}
              onControl={(action) => void controlAutopilot(action)}
              onDismiss={() => dismissMission(autopilotMission.id)}
            />
          )}

        {researchBatch && (
          <InlineProgressBar
            title={researchProgressLabel({
              verified: researchBatch.verified,
              skipped: researchBatch.skipped,
              total: researchBatch.total,
            })}
            detail="One prospect at a time, so every finding is verified before it is saved."
            done={researchBatch.done}
            total={researchBatch.total}
            paused={researchBatch.paused}
            counts={[
              { label: "Verified", value: researchBatch.verified, tone: "ok" },
              { label: "Skipped", value: researchBatch.skipped, tone: "muted" },
            ]}
            onPause={() => {
              researchControl.current.paused = !researchControl.current.paused;
              setResearchBatch((prev) =>
                prev ? { ...prev, paused: researchControl.current.paused } : prev,
              );
            }}
            onStop={() => {
              researchControl.current.stopped = true;
              researchControl.current.paused = false;
              setResearchBatch(null);
            }}
          />
        )}

        {(loading || busy !== null) && (
          <div className="progress-track" role="progressbar" aria-label="Working" aria-busy="true" aria-valuemin={0} aria-valuemax={100} aria-valuetext={loading ? "Loading emails" : "Working"}>
            <span />
          </div>
        )}

        <UnderlineTabs
          ariaLabel="Email review filters"
          value={tab}
          onChange={(next) => {
            setTab(next);
            setPage(1);
            setSelectedIds([]);
          }}
          options={TABS.map(([value, label]) => ({
            value,
            label,
            count: loading ? null : tabCount(value),
          }))}
        />

        <Card tight>
          <div style={{ padding: "12px 16px 0" }}>
            {(tab === "approved" || tab === "scheduled") && (
            <SendWindowStrip
              messages={initialMessages}
              leads={leads}
              campaigns={campaigns}
              campaignId={campaign || undefined}
              scheduled={initialMessages.filter((message) => message.status === "scheduled")}
            />
            )}
            {tab === "scheduled" && counts.scheduled > 0 && (
              <div className="row" style={noticeStrip(dueScheduled.length > 0 ? "warn" : "neutral")}>
                <span className="tiny muted">
                  {capState.reached ? (
                    <strong style={{ color: "var(--bad)" }}>{capState.banner} </strong>
                  ) : dueScheduled.length > 0 ? (
                    <strong style={{ color: "var(--bad)" }}>
                      {dueScheduled.length} due now ·{" "}
                    </strong>
                  ) : null}
                  {counts.scheduled} scheduled, one minute apart{capState.reached ? "" : ` · ${capState.banner}`}
                </span>
                <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy !== null}
                    onClick={() => void repackScheduled()}
                    title="Separate same-minute scheduled emails into one-minute gaps — never earlier than their scheduled prime-window time"
                  >
                    <CalendarClock size={12} aria-hidden="true" />
                    {busy === "repack" ? "Tightening…" : "Tighten schedule"}
                  </button>
                  {dueScheduled.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={busy !== null || capState.reached}
                      title={capState.reached ? capState.banner : undefined}
                      onClick={() => {
                        if (busy !== null || capState.reached) return;
                        lastDueFlushAt.current = Date.now();
                        setBusy("send_due");
                        setError(null);
                        void processDueScheduledSends(user.uid, { limit: 5 })
                          .then(async (result) => {
                            if (result.dailyCapReached && result.dailyCap) {
                              setCapResult({
                                sentToday: result.sentToday ?? result.dailyCap,
                                dailyCap: result.dailyCap,
                                nextEligibleAt: result.nextEligibleAt ?? result.nextDueAt,
                                day: new Date().toISOString().slice(0, 10),
                              });
                            }
                            await reload();
                            if (result.sentCount > 0) {
                              toast.success(
                                `Sent ${result.sentCount} due email${result.sentCount === 1 ? "" : "s"}`,
                                result.errors[0] ?? "Gmail confirmed the send.",
                              );
                            } else {
                              const reason =
                                result.blockedReason ||
                                result.skippedReason ||
                                result.errors[0] ||
                                "Nothing was due to send.";
                              if (!result.ok && (result.blockedReason || result.skippedReason)) {
                                setError(reason);
                              }
                              toast.info("Nothing sent", reason);
                            }
                          })
                          .catch((err) => setError(errorMessage(err)))
                          .finally(() => setBusy(null));
                      }}
                    >
                      {busy === "send_due" ? "Sending due…" : capState.reached ? "Daily cap reached" : `Send due now (${dueScheduled.length})`}
                    </button>
                  )}
                </div>
              </div>
            )}
            <div className="filter-strip" style={{ paddingBottom: 14 }}>
              <select
                aria-label="Campaign"
                className="select"
                style={{ maxWidth: 320, flex: "1 1 200px" }}
                value={campaign}
                onChange={(e) => {
                  setCampaign(e.target.value);
                  setPage(1);
                  setSelectedIds([]);
                }}
              >
                <option value="">All campaigns</option>
                {campaigns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              <div className="search-field" style={{ flex: "1 1 240px", maxWidth: 420 }}>
                <Search size={14} aria-hidden="true" />
                <input
                  className="input"
                  style={{ width: "100%" }}
                  type="search"
                  aria-label="Search this queue"
                  placeholder="Search prospect, email or subject…"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setPage(1);
                    setSelectedIds([]);
                  }}
                />
              </div>
              <span className="filter-note" style={{ marginLeft: "auto" }}>
                {searched.length} email{searched.length === 1 ? "" : "s"}
              </span>
              {(query.trim() || campaign) && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => {
                    setQuery("");
                    resetCampaign();
                    resetPage();
                    setSelectedIds([]);
                  }}
                >
                  Clear filters
                </button>
              )}
            </div>
            {selectedIds.length > 0 && (
              <div className="selection-bar review-selection-bar" role="status">
                <span>
                  <strong>{selectedIds.length} selected</strong>
                  <span className="muted">
                    {selectedApprovableCount > 0
                      ? ` · ${selectedApprovableCount} ready to approve`
                      : ""}
                    {selectedUncheckedCount > 0
                      ? ` · ${selectedUncheckedCount} not checked yet`
                      : ""}
                    {selectedApprovedIds.length > 0
                      ? ` · ${selectedApprovedIds.length} approved`
                      : ""}
                    {selectedScheduledIds.length > 0
                      ? ` · ${selectedScheduledIds.length} scheduled`
                      : ""}
                    {selectedApprovableCount === 0 &&
                    selectedUncheckedCount === 0 &&
                    selectedApprovedIds.length === 0 &&
                    selectedScheduledIds.length === 0
                      ? " · nothing to approve here yet"
                      : ""}
                    {selectedCheckPartition.skipped.length > 0
                      ? ` · ${selectedCheckPartition.skipped.length} will be skipped, with a reason`
                      : ""}
                  </span>
                </span>
                <span className="row" style={{ gap: 8, flexWrap: "wrap", marginLeft: "auto" }}>
                  {selectedUncheckedCount > 0 ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={busy !== null}
                      onClick={() => void checkAndApprove("selected")}
                    >
                      {`Check & approve selected (${selectedUncheckedCount + selectedApprovableCount})`}
                    </button>
                  ) : selectedApprovableCount > 0 ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={busy !== null}
                      onClick={() => void bulkApprove("selected")}
                    >
                      {busy === "bulk-approve:selected" ? "Approving…" : `Approve selected (${selectedApprovableCount})`}
                    </button>
                  ) : selectedApprovedIds.length > 0 ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={busy !== null}
                      onClick={() => openScheduleBatch("selected")}
                    >
                      <CalendarClock size={12} aria-hidden="true" />
                      {`Schedule selected (${selectedApprovedIds.length})`}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={busy !== null}
                    onClick={() => setSelectedIds([])}
                  >
                    Clear selection
                  </button>
                </span>
              </div>
            )}
            {(tab === "approved" || tab === "held") && scheduleLiveState && (
              <FixAndRerunReport
                variant="schedule"
                state={scheduleLiveState}
                busy={busy !== null}
                onStop={() => {
                  scheduleStopRef.current = true;
                }}
                onDismiss={() => setScheduleLiveState(null)}
                onDeleteMessage={(id) =>
                  void deleteUnfixableFailed([id], {
                    deleteUncontactableLead: true,
                  })
                }
              />
            )}
            {tab === "held" && heldRows.length > 0 && (
              <div
                className="row"
                style={noticeStrip()}
              >
                <div className="stack" style={{ gap: 2, minWidth: 0 }}>
                  <span className="strong" style={{ fontSize: 13 }}>
                    {heldRows.length} held back by Gatekeeper
                    {heldSummary.text ? ` — ${heldSummary.text}` : ""}
                  </span>
                  <span className="tiny muted">
                    {heldSummary.autoFixable > 0
                      ? `Auto-fix rewrites copy, refreshes research and hunts for a verified address, then schedules only Gatekeeper passes.${
                          heldSummary.humanOnly > 0
                            ? ` It won't attempt the ${heldSummary.humanOnly} that need${heldSummary.humanOnly === 1 ? "s" : ""} a person — fix those contacts in Leads or delete them.`
                            : ""
                        }`
                      : "None of these can be fixed automatically. Fix the contacts in Leads, then check them again, or delete them."}
                  </span>
                </div>
                {heldSummary.autoFixable > 0 && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={busy !== null}
                    onClick={() => void scheduleAll(autoFixableHeldIds)}
                  >
                    {busy === "schedule" ? (
                      <>
                        <Loader2 size={12} className="spin" aria-hidden="true" />
                        Fixing…
                      </>
                    ) : (
                      `Auto-fix & schedule (${heldSummary.autoFixable})`
                    )}
                  </button>
                )}
              </div>
            )}
            {selectedDeletableIds.length > 0 && (
              <div
                className="row"
                style={noticeStrip("bad")}
              >
                <span className="tiny strong">
                  {selectedDeletableIds.length} selected email{selectedDeletableIds.length === 1 ? "" : "s"} can be deleted
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={busy !== null}
                  onClick={() =>
                    void deleteUnfixableFailed(selectedDeletableIds, {
                      deleteUncontactableLead: tab === "cancelled,failed,bounced",
                    })
                  }
                >
                  <Trash2 size={12} aria-hidden="true" />
                  {busy === "delete_unfixable"
                    ? "Deleting…"
                    : `Delete selected (${selectedDeletableIds.length})`}
                </button>
              </div>
            )}
            {tab === "scheduled" && selectedScheduledIds.length > 0 && (
              <div
                className="row"
                style={noticeStrip()}
              >
                <span className="tiny strong">
                  {selectedScheduledIds.length} scheduled selected
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy !== null}
                  onClick={() => void cancelSchedulesBulk(selectedScheduledIds, { mode: "cancel" })}
                >
                  <Undo2 size={12} aria-hidden="true" />
                  {busy === "cancel_schedules_bulk" ? "Cancelling…" : `Cancel schedule (${selectedScheduledIds.length})`}
                </button>
              </div>
            )}
            {tab === "cancelled,failed,bounced" && cancelledIds.length > 0 && (
              <div
                className="row"
                style={noticeStrip()}
              >
                <div className="stack" style={{ gap: 2 }}>
                  <span className="strong" style={{ fontSize: 13 }}>
                    {cancelledIds.length} cancelled email{cancelledIds.length === 1 ? "" : "s"}
                  </span>
                  <span className="tiny muted">
                    Move them back to Approved, wording unchanged, to send or schedule again.
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={busy !== null}
                  onClick={() => void cancelSchedulesBulk(cancelledIds, { mode: "recover" })}
                >
                  {busy === "cancel_schedules_bulk"
                    ? "Moving…"
                    : `Move to Approved (${cancelledIds.length})`}
                </button>
              </div>
            )}
            {tab === "cancelled,failed,bounced" && (failedIds.length > 0 || fixProgress || fixLiveState) && (
              <>
                <div
                  className="row"
                  style={noticeStrip()}
                >
                  <div className="stack" style={{ gap: 2 }}>
                    <span className="strong" style={{ fontSize: 13 }}>
                      {fixProgress ??
                        (fixableFailedIds.length > 0
                          ? `${fixableFailedIds.length} failed email${fixableFailedIds.length === 1 ? "" : "s"} can be fixed${
                              unfixableIds.length > 0 ? ` · ${unfixableIds.length} can't be fixed` : ""
                            }`
                          : `${unfixableIds.length} failed email${unfixableIds.length === 1 ? "" : "s"} can't be fixed`)}
                    </span>
                    <span className="tiny muted">
                      {fixableFailedIds.length > 0
                        ? `Fix & retry hunts for a verified address, repairs the wording and subject, re-checks Gatekeeper, then resends or schedules.${
                            unfixableIds.length > 0
                              ? ` It won't attempt the ${unfixableIds.length} that can't be fixed automatically (disqualified/not qualified, opted out or replied, or no valid address after searching) — delete those or fix the contact in Leads.`
                              : ""
                          }`
                        : "None of these can be fixed automatically (disqualified/not qualified, opted out or replied, or no valid address after searching). Delete them, or fix the contact in Leads and check again."}
                    </span>
                  </div>
                  <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                    {unfixableIds.length > 0 && (
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        disabled={busy !== null}
                        onClick={() =>
                          void deleteUnfixableFailed(unfixableIds, {
                            isBatchUnfixable: true,
                            deleteUncontactableLead: true,
                          })
                        }
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        {busy === "delete_unfixable"
                          ? "Deleting…"
                          : `Delete ones that can't be fixed (${unfixableIds.length})`}
                      </button>
                    )}
                    {fixableFailedIds.length > 0 && (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={busy !== null}
                        onClick={() => void fixAndRerun(fixableFailedIds)}
                      >
                        {busy === "fix_all_failed" ? (
                          <>
                            <Loader2 size={12} className="spin" aria-hidden="true" />
                            Fixing…
                          </>
                        ) : (
                          `Fix & retry (${fixableFailedIds.length})`
                        )}
                      </button>
                    )}
                  </div>
                </div>
                <FixAndRerunReport
                  state={fixLiveState}
                  busy={busy !== null}
                  onStop={() => {
                    fixStopRef.current = true;
                  }}
                  onDismiss={() => setFixLiveState(null)}
                  onDeleteMessage={(id) =>
                    void deleteUnfixableFailed([id], {
                      deleteUncontactableLead: true,
                    })
                  }
                />
              </>
            )}
          </div>

          {loading && messages.length === 0 ? (
            <LoadingState label="Loading emails…" lines={3} />
          ) : paged.length === 0 ? (
            <EmptyState
              title={
                tab === "missing_email"
                  ? "No missing addresses"
                  : query.trim() || campaign
                    ? "No emails match"
                    : tab === "pending_approval"
                      ? "All caught up"
                      : "Nothing here yet"
              }
              actions={
                query.trim() || campaign ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      setQuery("");
                      resetCampaign();
                      resetPage();
                      setSelectedIds([]);
                    }}
                  >
                    Clear filters
                  </button>
                ) : tab === "missing_email" ? undefined : (
                  <Link className="btn btn-sm" href="/research">
                    Research prospects
                  </Link>
                )
              }
            >
              {tab === "missing_email"
                ? "Every draft here has an address it can be sent to."
                : query.trim() || campaign
                  ? "Try a different search, or clear the filters to see everything."
                  : tab === "pending_approval"
                    ? "No drafts are waiting. New ones appear here after research."
                    : "Emails will appear here as they reach this stage."}
            </EmptyState>
          ) : (
            <>
            <div className="m-feed mobile-only">
              {paged.map((message) => {
                const isFailed = message.status === "failed" || message.status === "bounced";
                const diagnosis = isFailed
                  ? readFailureDiagnosisFromMessage(message, message.lead_email)
                  : null;
                const heldDiag = diagnosis ? null : heldDiagnosisFor(message);
                const isUnfixable = Boolean(
                  diagnosis && (diagnosis.cantBeFixed || isFailureUnfixable(message, message.lead_email)),
                );
                return (
                  <div
                    key={message.id}
                    className="stack"
                    style={{ gap: 0, borderBottom: "1px solid var(--line-soft)" }}
                  >
                    <MobileFeedRow
                      leading={
                        <input
                          type="checkbox"
                          aria-label={`Select email for ${message.displayName}`}
                          checked={selectedIds.includes(message.id)}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) =>
                            setSelectedIds((prev) =>
                              e.target.checked
                                ? Array.from(new Set([...prev, message.id]))
                                : prev.filter((id) => id !== message.id),
                            )
                          }
                        />
                      }
                      title={message.displayName}
                      subtitle={
                        diagnosis
                          ? diagnosis.cantBeFixedReason || diagnosis.failureReason
                          : heldDiag
                            ? heldDiag.reason
                            : message.subject ?? "No subject yet"
                      }
                      meta={
                        diagnosis
                          ? diagnosis.recommendedAction
                          : heldDiag
                            ? heldDiag.nextAction
                            : `${hasSendableEmail(message.lead_email) ? message.lead_email : "No email address"} · ${fmtDate(message.created_at)}`
                      }
                      status={
                        isUnfixable
                          ? "Can't be fixed"
                          : heldDiag?.category === "human_only"
                            ? "Needs a person"
                            : heldDiag?.category === "needs_research_or_contact"
                              ? "Needs research/contact"
                              : plainStatus(message).text
                      }
                      statusTone={
                        isUnfixable || heldDiag?.category === "human_only"
                          ? "bad"
                          : heldDiag?.category === "needs_research_or_contact"
                            ? "warn"
                            : plainStatus(message).tone
                      }
                      onClick={() => openReview(message)}
                    />
                    {isApprovablePreview(message) && (
                      <div className="mobile-row-actions" style={mobileActionsStyle}>
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy !== null}
                          onClick={() => void approveRow(message)}
                        >
                          <Check size={12} aria-hidden="true" />
                          {busy === `approve:${message.id}` ? "Approving…" : "Approve"}
                        </button>
                      </div>
                    )}
                    {message.status === "cancelled" && (
                      <div className="mobile-row-actions" style={mobileActionsStyle}>
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy !== null}
                          onClick={() => void cancelSchedulesBulk([message.id], { mode: "recover" })}
                        >
                          Move to Approved
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy !== null || !hasSendableEmail(message.lead_email) || researchBlocksSend(message)}
                          onClick={() => void sendCancelledNow(message.id)}
                        >
                          Send now
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy !== null || !hasSendableEmail(message.lead_email) || researchBlocksSend(message)}
                          onClick={() => void rescheduleCancelled(message.id)}
                        >
                          Reschedule
                        </button>
                      </div>
                    )}
                    {message.status === "approved" && (
                      <div className="mobile-row-actions" style={mobileActionsStyle}>
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy !== null || !hasSendableEmail(message.lead_email) || researchBlocksSend(message)}
                          onClick={() => void sendScheduledNow(message.id)}
                        >
                          Send now
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy !== null || !hasSendableEmail(message.lead_email) || researchBlocksSend(message)}
                          onClick={() => void scheduleOne(message.id)}
                        >
                          Reschedule
                        </button>
                      </div>
                    )}
                    {diagnosis && (
                      <div className="mobile-row-actions" style={mobileActionsStyle}>
                        {isUnfixable ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={busy !== null}
                              onClick={() =>
                                void deleteUnfixableFailed([message.id], {
                                  deleteUncontactableLead: true,
                                })
                              }
                            >
                              <Trash2 size={12} aria-hidden="true" />
                              Delete
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost btn-icon"
                              title="Try fixing it anyway"
                              aria-label={`Retry fix for ${message.displayName}`}
                              disabled={busy !== null}
                              onClick={() => void fixAndRerun([message.id])}
                            >
                              <RotateCcw size={12} aria-hidden="true" />
                            </button>
                          </>
                        ) : diagnosis.failureCategory === "gmail_auth" ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={busy !== null}
                              onClick={() => void reconnectWorkspace(true)}
                            >
                              Reconnect Google
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger btn-icon"
                              title="Permanently delete this failed email"
                              aria-label={`Delete ${message.displayName}`}
                              disabled={busy !== null}
                              onClick={() =>
                                void deleteUnfixableFailed([message.id], {
                                })
                              }
                            >
                              <Trash2 size={12} aria-hidden="true" />
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={busy !== null}
                              onClick={() => void fixAndRerun([message.id])}
                            >
                              {busy === `fix:${message.id}` ? "Fixing…" : "Fix & retry"}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger btn-icon"
                              title="Permanently delete this failed email"
                              aria-label={`Delete ${message.displayName}`}
                              disabled={busy !== null}
                              onClick={() =>
                                void deleteUnfixableFailed([message.id], {
                                })
                              }
                            >
                              <Trash2 size={12} aria-hidden="true" />
                            </button>
                          </>
                        )}
                      </div>
                    )}
                    {heldDiag && (
                      <div className="mobile-row-actions" style={mobileActionsStyle}>
                        {heldDiag.autoFixable ? (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={busy !== null}
                            onClick={() => void scheduleAll([message.id])}
                          >
                            Fix &amp; schedule
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busy !== null}
                            onClick={() => openReview(message)}
                          >
                            Review
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          disabled={busy !== null}
                          onClick={() => void deleteUnfixableFailed([message.id])}
                        >
                          <Trash2 size={12} aria-hidden="true" />
                          Delete
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="table-wrap desktop-only">
              <table className="review-table">
                <thead>
                  <tr>
                    <th style={{ width: 36 }}>
                      <input
                        type="checkbox"
                        aria-label="Select page emails"
                        checked={allOnPageSelected}
                        onChange={(e) =>
                          setSelectedIds((prev) =>
                            e.target.checked
                              ? Array.from(new Set([...prev, ...paged.map((m) => m.id)]))
                              : prev.filter((id) => !paged.some((m) => m.id === id)),
                          )
                        }
                      />
                    </th>
                    <th style={{ width: "22%" }}>Prospect</th>
                    <th style={{ width: "34%" }}>Subject</th>
                    <th style={{ width: "15%" }}>Status</th>
                    <th className="actions-head" style={{ width: "26%" }}>
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {paged.map((message) => {
                    const isFailed = message.status === "failed" || message.status === "bounced";
                    const diagnosis = isFailed
                      ? readFailureDiagnosisFromMessage(message, message.lead_email)
                      : null;
                    const heldDiag = diagnosis ? null : heldDiagnosisFor(message);
                    const rowUnfixable = Boolean(
                      diagnosis && (diagnosis.cantBeFixed || isFailureUnfixable(message, message.lead_email)),
                    );
                    return (
                    <tr
                      key={message.id}
                      className="clickable"
                      style={
                        selectedIds.includes(message.id)
                          ? { background: "var(--accent-soft)" }
                          : undefined
                      }
                      onClick={() => openReview(message)}
                    >
                      <td onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`Select email for ${message.displayName}`}
                          checked={selectedIds.includes(message.id)}
                          onChange={(e) =>
                            setSelectedIds((prev) =>
                              e.target.checked
                                ? Array.from(new Set([...prev, message.id]))
                                : prev.filter((id) => id !== message.id),
                            )
                          }
                        />
                      </td>
                      <td>
                        <button
                          type="button"
                          className="review-row-open strong"
                          title={message.displayName}
                          onClick={(e) => {
                            e.stopPropagation();
                            openReview(message);
                          }}
                        >
                          {message.displayName}
                        </button>
                        <div className="tiny muted truncate">
                          {hasSendableEmail(message.lead_email) ? message.lead_email : "No email address"}
                        </div>
                      </td>
                      <td style={{ minWidth: 0 }}>
                        <div
                          className="truncate"
                          style={{ color: "var(--ink)", fontWeight: 550 }}
                          title={message.subject ?? undefined}
                        >
                          {message.subject ?? "No subject yet"}
                        </div>
                        {message.status === "scheduled" && message.scheduled_for && (
                          <div className="tiny muted truncate">
                            {scheduleLabel(
                              message.scheduled_for,
                              userTimeZone,
                              message.lead_timezone,
                              message.place,
                            )}
                          </div>
                        )}
                        {message.opened_at && message.status === "sent" && (
                          <div className="tiny muted truncate">
                            Opened ·{" "}
                            {new Date(message.opened_at).toLocaleTimeString([], {
                              hour: "numeric",
                              minute: "2-digit",
                            })}
                          </div>
                        )}
                        {diagnosis && (
                          <div className="stack" style={{ gap: 2, marginTop: 4 }}>
                            <div className="tiny" style={{ color: "var(--bad)", fontWeight: 600 }}>
                              {diagnosis.failureReason}
                            </div>
                            <div className="tiny muted">
                              {diagnosis.recommendedAction}
                            </div>
                          </div>
                        )}
                        {heldDiag && (
                          <div className="stack" style={{ gap: 2, marginTop: 4 }}>
                            <div
                              className="tiny"
                              style={{
                                color:
                                  heldDiag.category === "human_only"
                                    ? "var(--bad)"
                                    : "var(--warn)",
                                fontWeight: 600,
                              }}
                            >
                              {heldDiag.reason}
                            </div>
                            <div className="tiny muted">{heldDiag.nextAction}</div>
                          </div>
                        )}
                      </td>
                      <td style={{ minWidth: 0 }}>
                        {diagnosis && (diagnosis.cantBeFixed || isFailureUnfixable(message, message.lead_email)) ? (
                          <Badge tone="bad">Can&apos;t be fixed</Badge>
                        ) : heldDiag?.category === "human_only" ? (
                          <Badge tone="bad">Needs a person</Badge>
                        ) : heldDiag?.category === "needs_research_or_contact" ? (
                          <Badge tone="warn">Needs research/contact</Badge>
                        ) : (
                          <Badge tone={plainStatus(message).tone}>{plainStatus(message).text}</Badge>
                        )}
                      </td>
                      <td className="actions-cell" onClick={(e) => e.stopPropagation()}>
                        <div className="row-actions">
                        {isApprovablePreview(message) && (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={busy !== null}
                            onClick={() => void approveRow(message)}
                          >
                            <Check size={12} aria-hidden="true" />
                            {busy === `approve:${message.id}` ? "Approving…" : "Approve"}
                          </button>
                        )}
                        {diagnosis ? (
                          rowUnfixable ? (
                            <>
                              <button
                                type="button"
                                className="btn btn-sm btn-danger"
                                disabled={busy !== null}
                                onClick={() =>
                                  void deleteUnfixableFailed([message.id], {
                                    deleteUncontactableLead: true,
                                  })
                                }
                              >
                                <Trash2 size={12} aria-hidden="true" />
                                {busy === `delete:${message.id}` ? "Deleting…" : "Delete"}
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost btn-icon"
                                title="Try fixing it anyway"
                                aria-label={`Retry fix for ${message.displayName}`}
                                disabled={busy !== null}
                                onClick={() => void fixAndRerun([message.id])}
                              >
                                <RotateCcw size={12} aria-hidden="true" />
                              </button>
                            </>
                          ) : diagnosis.failureCategory === "gmail_auth" ? (
                            <>
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                disabled={busy !== null}
                                onClick={() => void reconnectWorkspace(true)}
                              >
                                Reconnect Google
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-danger btn-icon"
                                title="Permanently delete this failed email"
                                aria-label={`Delete ${message.displayName}`}
                                disabled={busy !== null}
                                onClick={() =>
                                  void deleteUnfixableFailed([message.id], {
                                  })
                                }
                              >
                                <Trash2 size={12} aria-hidden="true" />
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                disabled={busy !== null}
                                onClick={() => void fixAndRerun([message.id])}
                              >
                                {busy === `fix:${message.id}` ? "Fixing…" : "Fix & retry"}
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-danger btn-icon"
                                title="Permanently delete this failed email"
                                aria-label={`Delete ${message.displayName}`}
                                disabled={busy !== null}
                                onClick={() =>
                                  void deleteUnfixableFailed([message.id], {
                                  })
                                }
                              >
                                <Trash2 size={12} aria-hidden="true" />
                              </button>
                            </>
                          )
                        ) : null}
                        {heldDiag && (
                          <>
                            {heldDiag.autoFixable ? (
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                title="Fix what Gatekeeper flagged, check again, then schedule"
                                disabled={busy !== null}
                                onClick={() => void scheduleAll([message.id])}
                              >
                                Fix &amp; schedule
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="btn btn-sm"
                                title="Auto-fix cannot clear this one — review the email and contact"
                                disabled={busy !== null}
                                onClick={() => openReview(message)}
                              >
                                Review
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-sm btn-danger btn-icon"
                              title="Permanently delete this held email"
                              aria-label={`Delete ${message.displayName}`}
                              disabled={busy !== null}
                              onClick={() =>
                                void deleteUnfixableFailed([message.id], {
                                })
                              }
                            >
                              <Trash2 size={12} aria-hidden="true" />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost btn-icon"
                          title="Research and contact details"
                          aria-label={`View research and contact for ${message.displayName}`}
                          onClick={() => {
                            const lead = leads.find((item) => item.id === message.lead_id);
                            if (lead) {
                              setResearchLead(lead);
                              setResearchMessageId(message.id);
                            }
                          }}
                        >
                          <Info size={12} aria-hidden="true" />
                        </button>
                        {message.status !== "sent" && message.status !== "sending" && (
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost btn-icon"
                            title="Rewrite this email"
                            aria-label={`Rewrite the email for ${message.displayName}`}
                            onClick={() => launchRewrite([message.id])}
                          >
                            <Pencil size={12} aria-hidden="true" />
                          </button>
                        )}
                        {message.status === "scheduled" && (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost btn-icon"
                              title={researchBlocksSend(message) ? RESEARCH_BLOCKS_SEND_REASON : "Send now, ahead of its scheduled time"}
                              aria-label={`Send ${message.displayName} now, outside its window`}
                              disabled={busy !== null || researchBlocksSend(message)}
                              onClick={() => void sendScheduledNow(message.id)}
                            >
                              <Send size={12} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost btn-icon"
                              title="Cancel the scheduled send"
                              aria-label={`Cancel the scheduled send for ${message.displayName}`}
                              disabled={busy !== null}
                              onClick={() => void cancelSchedule(message.id)}
                            >
                              <Undo2 size={12} aria-hidden="true" />
                            </button>
                          </>
                        )}
                        {message.status === "approved" && (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary btn-icon"
                              title="Send this approved email right now"
                              aria-label={`Send ${message.displayName} now`}
                              disabled={busy !== null || !hasSendableEmail(message.lead_email) || researchBlocksSend(message)}
                              onClick={() => void sendScheduledNow(message.id)}
                            >
                              <Send size={12} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost btn-icon"
                              title={researchBlocksSend(message) ? RESEARCH_BLOCKS_SEND_REASON : "Schedule for their best send time"}
                              aria-label={`Schedule ${message.displayName} for their best send time`}
                              disabled={busy !== null || !hasSendableEmail(message.lead_email) || researchBlocksSend(message)}
                              onClick={() => void scheduleOne(message.id)}
                            >
                              <CalendarClock size={12} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost btn-icon"
                              title="Move back to Awaiting approval"
                              aria-label={`Move ${message.displayName} back to review`}
                              disabled={busy !== null}
                              onClick={() => void revertToReview({ scope: "single", ids: [message.id] })}
                            >
                              <Undo2 size={12} aria-hidden="true" />
                            </button>
                          </>
                        )}
                        {message.status === "cancelled" && (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={busy !== null}
                              onClick={() => void cancelSchedulesBulk([message.id], { mode: "recover" })}
                            >
                              {busy === `cancel-schedule:${message.id}` ? "Moving…" : "Move to Approved"}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost btn-icon"
                              title="Send now"
                              aria-label={`Send ${message.displayName} now`}
                              disabled={busy !== null || !hasSendableEmail(message.lead_email) || researchBlocksSend(message)}
                              onClick={() => void sendCancelledNow(message.id)}
                            >
                              <Send size={12} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost btn-icon"
                              title="Reschedule"
                              aria-label={`Reschedule ${message.displayName}`}
                              disabled={busy !== null || !hasSendableEmail(message.lead_email) || researchBlocksSend(message)}
                              onClick={() => void rescheduleCancelled(message.id)}
                            >
                              <CalendarClock size={12} aria-hidden="true" />
                            </button>
                          </>
                        )}
                        </div>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            </>
          )}
          <div style={{ padding: "0 16px 14px" }}>
            <Pager page={page} pageSize={PAGE_SIZE} total={searched.length} onPage={setPage} />
          </div>
        </Card>
      </div>

      {drawerMode && (
        <div
          onClick={() => {
            if (!(drawerMode === "rewrite" && rewriteBusy)) closeDrawer();
          }}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(13, 18, 15, 0.44)",
            zIndex: 60,
            display: "flex",
            justifyContent: "flex-end",
          }}
        >
          <aside
            ref={drawerRef}
            tabIndex={-1}
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Email review panel"
            className="review-drawer"
            style={{
              width:
                drawerMode === "rewrite"
                  ? "min(1080px, 94vw)"
                  : drawerPane === "assist"
                    ? "min(1120px, 100vw)"
                    : "min(760px, 100vw)",
              height: "100%",
              overflowY: "auto",
              background: "var(--surface)",
              borderLeft: "1px solid var(--line)",
              boxShadow: "var(--shadow-lg)",
              padding: "16px 20px 24px",
              scrollPaddingBottom: 140,
            }}
          >
            <div
              className="row"
              style={{
                justifyContent: "space-between",
                alignItems: "center",
                gap: 10,
                flexWrap: "wrap",
                marginBottom: 14,
              }}
            >
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={closeDrawer}
                disabled={drawerMode === "rewrite" && rewriteBusy}
                title={rewriteBusy ? "Rewriting is still running" : "Back to the email list"}
              >
                <ChevronLeft size={13} aria-hidden="true" />
                {rewriteBusy ? "Rewriting…" : "Back to list"}
              </button>
              {drawerMode === "review" && review && (
              <div className="segmented" role="tablist" aria-label="Email review view">
                <button
                  type="button"
                  role="tab"
                  aria-selected={drawerPane === "draft"}
                  className={drawerPane === "draft" ? "btn btn-sm segmented-on" : "btn btn-sm"}
                  onClick={() => setDrawerPane("draft")}
                >
                  Draft
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={drawerPane === "assist"}
                  className={drawerPane === "assist" ? "btn btn-sm segmented-on" : "btn btn-sm"}
                  onClick={() => setDrawerPane("assist")}
                >
                  Ask
                </button>
              </div>
              )}
            </div>

            {drawerMode === "rewrite" ? (
              <>
                <EmailRewriteWorkspace
                  selectedIds={selectedIds}
                  preflightTrigger={rewriteTrigger}
                  nextBatchIds={nextBatchIds}
                  onAcceptedChanges={reload}
                  onApprovedMessages={syncApprovedRewrites}
                  onQueueCountChange={setStudioCount}
                  onBusyChange={setRewriteBusy}
                  onOpenHeldByGatekeeper={() => {
                    setDrawerMode(null);
                    setTab("held");
                    setPage(1);
                  }}
                />
              </>
            ) : review ? (
              <div className="stack" style={{ gap: 12 }}>
                {drawerPane === "draft" && (
                  <>
                <div className="stack" style={{ gap: 4 }}>
                  <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                    <span
                      className="strong"
                      style={{ fontSize: 18, fontFamily: "var(--font-display)", letterSpacing: "-0.02em" }}
                    >
                      {review.displayName}
                    </span>
                    <Badge tone={plainStatus(review).tone}>{plainStatus(review).text}</Badge>
                  </div>
                  {(review.service || review.angle) && (
                    <span className="tiny muted">
                      {[review.service, review.angle].filter(Boolean).join(" · ")}
                    </span>
                  )}
                </div>

                <div
                  className="row"
                  style={{
                    gap: 10,
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    padding: "8px 12px",
                    borderRadius: "var(--radius)",
                    background: "var(--surface-2)",
                    border: "1px solid var(--line-soft)",
                  }}
                >
                  <div className="tiny">
                    <span className="muted">To</span>{" "}
                    <strong>
                      {hasSendableEmail(review.lead_email) ? review.lead_email : "No email address"}
                    </strong>
                    {review.contact_name ? <span className="muted"> · {review.contact_name}</span> : ""}
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      const lead = leads.find((item) => item.id === review.lead_id);
                      if (lead) {
                        setResearchLead(lead);
                        setResearchMessageId(review.id);
                      } else {
                        setError("No research is saved for this prospect yet.");
                      }
                    }}
                  >
                    <Info size={12} aria-hidden="true" />
                    Research
                  </button>
                </div>

                {!hasSendableEmail(review.lead_email) && (
                  <Banner tone="warn">
                    No email address for this prospect, so this draft cannot be sent. Add one in
                    Leads first.
                  </Banner>
                )}

                {drawerGate?.readOnly && (
                  <Banner tone="info">
                    {review.status === "sent" || review.status === "sending"
                      ? "This email has been sent, so its copy is read-only."
                      : review.status === "scheduled"
                        ? "This email is scheduled, so its copy is read-only. Cancel the schedule to edit it."
                        : "This email is blocked by Gatekeeper, so its copy is read-only until the contact is fixed in Leads."}
                  </Banner>
                )}

                <div className="field">
                  <label className="label" htmlFor="review-subject">Subject</label>
                  <div className="row reply-subject-row">
                    <input
                      id="review-subject"
                      className="input"
                      value={drawerGate?.readOnly ? review.subject ?? "" : subject}
                      readOnly={Boolean(drawerGate?.readOnly)}
                      aria-readonly={drawerGate?.readOnly || undefined}
                      onChange={(e) => {
                        if (!drawerGate?.readOnly) setSubject(e.target.value);
                      }}
                    />
                    <button
                      className="btn btn-sm btn-ghost"
                      onClick={() => void suggestSubject(review)}
                      disabled={subjectBusy || busy !== null || Boolean(drawerGate?.readOnly)}
                      type="button"
                      title="Suggest subject lines for this email"
                    >
                      <Lightbulb size={12} aria-hidden="true" />
                      {subjectBusy ? "Thinking…" : "Suggest subjects"}
                    </button>
                  </div>
                  {subjectIdeas.length > 0 && (
                    <div className="row refine-tones" style={{ marginTop: 6 }}>
                      {subjectIdeas.map((idea) => (
                        <button
                          key={idea}
                          className="btn btn-sm"
                          type="button"
                          title="Use this subject"
                          disabled={Boolean(drawerGate?.readOnly)}
                          onClick={() => {
                            if (!drawerGate?.readOnly) setSubject(idea);
                          }}
                        >
                          {idea}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <EmailBodyEditor value={drawerGate?.readOnly ? review.body ?? "" : body} onChange={setBody} minHeight={260} readOnly={Boolean(drawerGate?.readOnly)} />

                {(emailFooter.trim() || includeOptOutFooter) && (
                  <div className="footer-preview">
                    <div className="tiny strong" style={{ marginBottom: 6 }}>
                      Footer added when this is sent
                    </div>
                    <div dangerouslySetInnerHTML={{ __html: formatEmailHtml([emailFooter.trim(), includeOptOutFooter && !hasOptOutLine(`${body}\n${emailFooter}`) ? OPT_OUT_FOOTER_LINE : ""].filter(Boolean).join("\n\n")) }} />
                  </div>
                )}

                <div className="row review-drawer-actions">
                  {decision && (
                    <div
                      className="tiny muted"
                      style={{ flexBasis: "100%", order: 0, lineHeight: 1.5 }}
                      role="status"
                    >
                      {decision.hint}
                      {review.status === "scheduled" && review.scheduled_for
                        ? ` Queued for ${scheduleLabel(
                            review.scheduled_for,
                            userTimeZone,
                            review.lead_timezone,
                            review.place,
                          )}${review.schedule_reason ? ` — ${review.schedule_reason}` : ""}.`
                        : ""}
                    </div>
                  )}
                  <button
                    className={decision?.primary === "approve" ? "btn btn-sm btn-primary" : "btn btn-sm"}
                    style={{ order: decision?.primary === "approve" ? 1 : 2 }}
                    onClick={() => void approveMessage(review)}
                    disabled={
                      busy !== null ||
                      !drawerGate?.canApprove ||
                      !hasSendableEmail(review.lead_email) ||
                      (review.gatekeeper_status === "passed" && !isReadyToApprovePreview(review)) ||
                      review.gatekeeper_status === "blocked"
                    }
                    title={
                      review.gatekeeper_status === "passed" && !isReadyToApprovePreview(review)
                        ? "Research is incomplete or identity does not match — re-research in Leads first"
                        : undefined
                    }
                    type="button"
                  >
                    {busy === `approve:${review.id}` ? (
                      <>
                        <Loader2 size={12} className="spin" aria-hidden="true" />
                        Approving…
                      </>
                    ) : (
                      <>
                        <Check size={12} aria-hidden="true" />
                        Approve &amp; save
                      </>
                    )}
                  </button>
                  <button
                    className="btn btn-sm"
                    style={{ order: 3 }}
                    onClick={() => void saveDraftOnly(review)}
                    disabled={busy !== null || !drawerGate?.canSave}
                    type="button"
                  >
                    <Save size={12} aria-hidden="true" />
                    {busy === `save:${review.id}` ? "Saving…" : "Save changes"}
                  </button>
                  {review.status === "approved" && (
                    <button
                      className="btn btn-sm"
                      style={{ order: 5 }}
                      onClick={() => void revertToReview({ scope: "single", ids: [review.id] })}
                      disabled={busy !== null}
                      type="button"
                      title="Move this email back to Awaiting approval"
                    >
                      <Undo2 size={12} aria-hidden="true" />
                      Move back
                    </button>
                  )}
                  <button
                    className="btn btn-sm"
                    style={{ order: 4 }}
                    onClick={() => void act("regenerate", review.id)}
                    disabled={busy !== null || !drawerGate?.canRewrite}
                    type="button"
                    title="Write a fresh version of this draft"
                  >
                    <Pencil size={12} aria-hidden="true" />
                    {busy === "regenerate" ? "Rewriting…" : "Rewrite"}
                  </button>
                  {review.status === "scheduled" && (
                    <button
                      className="btn btn-sm"
                      style={{ order: 5 }}
                      onClick={() => void cancelSchedule(review.id)}
                      disabled={busy !== null}
                      type="button"
                    >
                      <Undo2 size={12} aria-hidden="true" />
                      {busy === `cancel-schedule:${review.id}` ? "Cancelling…" : "Cancel schedule"}
                    </button>
                  )}
                  {review.status === "cancelled" && (
                    <button
                      className="btn btn-sm btn-primary"
                      style={{ order: 1 }}
                      onClick={() => void cancelSchedulesBulk([review.id], { mode: "recover" })}
                      disabled={busy !== null}
                      type="button"
                    >
                      {busy === `cancel-schedule:${review.id}` ? "Moving…" : "Move to Approved"}
                    </button>
                  )}
                  <button
                    className={decision?.primary === "schedule" ? "btn btn-sm btn-primary" : "btn btn-sm"}
                    style={{ order: decision?.primary === "schedule" ? 1 : 2 }}
                    onClick={() =>
                      review.status === "cancelled"
                        ? void rescheduleCancelled(review.id)
                        : void scheduleOne(review.id)
                    }
                    disabled={
                      busy !== null ||
                      !drawerGate?.canSchedule ||
                      !hasSendableEmail(review.lead_email)
                    }
                    type="button"
                    title={researchBlocksSend(review) ? RESEARCH_BLOCKS_SEND_REASON : "Schedule for their best send time"}
                  >
                    <CalendarClock size={12} aria-hidden="true" />
                    {review.status === "cancelled" || review.status === "scheduled"
                      ? "Reschedule"
                      : "Schedule"}
                  </button>
                  <button
                    className={decision?.primary === "send" ? "btn btn-sm btn-primary" : "btn btn-sm"}
                    style={{ order: decision?.primary === "send" ? 1 : 2 }}
                    onClick={() =>
                      review.status === "cancelled"
                        ? void sendCancelledNow(review.id)
                        : review.status === "scheduled"
                          ? void sendScheduledNow(review.id)
                          : void sendNow(review)
                    }
                    disabled={
                      busy !== null ||
                      !(drawerGate?.canSend || drawerGate?.canSendScheduledNow) ||
                      !hasSendableEmail(review.lead_email)
                    }
                    type="button"
                    title={
                      researchBlocksSend(review)
                        ? RESEARCH_BLOCKS_SEND_REASON
                        : drawerCta.primaryAction === "schedule" && review.status !== "cancelled"
                          ? "Send right now, outside the usual send window"
                          : "Send this email right now"
                    }
                  >
                    <Send size={12} aria-hidden="true" />
                    {busy === `send:${review.id}`
                      ? "Sending…"
                      : drawerCta.primaryAction === "schedule" &&
                          review.status !== "cancelled" &&
                          review.status !== "pending_approval"
                        ? "Send now anyway"
                        : "Send now"}
                  </button>
                  <span style={{ order: 6 }}>
                    <MoreActionsMenu
                      label="More"
                      items={[
                        {
                          label: "Reject this draft",
                          section: "Danger zone",
                          icon: <Undo2 size={14} aria-hidden="true" />,
                          hint: "never send",
                          onSelect: () => void act("reject", review.id),
                          disabled: busy !== null || !drawerGate?.canReject,
                          tone: "danger" as const,
                        },
                        {
                          label: busy === `delete:${review.id}` ? "Deleting…" : "Delete draft",
                          section: "Danger zone",
                          icon: <Trash2 size={14} aria-hidden="true" />,
                          onSelect: () => void removeMessage(review),
                          disabled: busy !== null || !drawerGate?.canDelete,
                          tone: "danger" as const,
                        },
                      ]}
                    />
                  </span>
                </div>

                {(review.status === "failed" || review.status === "bounced") && (
                  <div
                    className="stack"
                    style={{
                      gap: 8,
                      padding: 14,
                      borderRadius: "var(--radius)",
                      border: "1px solid color-mix(in srgb, var(--bad) 30%, var(--line))",
                      background: "var(--bad-soft)",
                      fontSize: 13,
                      lineHeight: 1.55,
                    }}
                  >
                    {(() => {
                      const diag = readFailureDiagnosisFromMessage(review, review.lead_email);
                      const unfixable = diag.cantBeFixed || isFailureUnfixable(review, review.lead_email);
                      return (
                        <>
                          <div className="row" style={{ gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                            {unfixable && <Badge tone="bad">Can&apos;t be fixed</Badge>}
                            <span className="strong" style={{ color: "var(--bad)" }}>
                              {diag.cantBeFixedReason || diag.failureReason}
                            </span>
                          </div>
                          <span className="muted">{diag.recommendedAction}</span>
                          <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                            {unfixable ? (
                              <>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-danger"
                                  disabled={busy !== null}
                                  onClick={() =>
                                    void deleteUnfixableFailed([review.id], {
                                      deleteUncontactableLead: true,
                                    })
                                  }
                                >
                                  <Trash2 size={12} aria-hidden="true" />
                                  Delete
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-ghost"
                                  disabled={busy !== null}
                                  onClick={() => void fixAndRerun([review.id])}
                                >
                                  <RotateCcw size={12} aria-hidden="true" />
                                  Try fixing anyway
                                </button>
                              </>
                            ) : diag.failureCategory === "gmail_auth" ? (
                              <>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-primary"
                                  disabled={busy !== null}
                                  onClick={() => void reconnectWorkspace(true)}
                                >
                                  Reconnect Google
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-danger"
                                  disabled={busy !== null}
                                  onClick={() =>
                                    void deleteUnfixableFailed([review.id])
                                  }
                                >
                                  <Trash2 size={12} aria-hidden="true" />
                                  Delete
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-primary"
                                  disabled={busy !== null}
                                  onClick={() => void fixAndRerun([review.id])}
                                >
                                  {busy === `fix:${review.id}` ? "Fixing…" : "Fix & retry"}
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-danger"
                                  disabled={busy !== null}
                                  onClick={() =>
                                    void deleteUnfixableFailed([review.id])
                                  }
                                >
                                  <Trash2 size={12} aria-hidden="true" />
                                  Delete
                                </button>
                              </>
                            )}
                          </div>
                        </>
                      );
                    })()}
                  </div>
                )}

                {(review.gatekeeper_status === "held" || review.gatekeeper_status === "blocked") &&
                  review.status !== "scheduled" &&
                  review.status !== "sent" && (
                    <div
                      className="stack"
                      style={{
                        gap: 8,
                        padding: 14,
                        borderRadius: "var(--radius)",
                        border: `1px solid color-mix(in srgb, ${
                          review.gatekeeper_status === "blocked" ? "var(--bad)" : "var(--warn)"
                        } 32%, var(--line))`,
                        background:
                          review.gatekeeper_status === "blocked"
                            ? "var(--bad-soft)"
                            : "var(--warn-soft)",
                        fontSize: 13,
                        lineHeight: 1.55,
                      }}
                    >
                      <div className="row" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                        <ShieldCheck size={14} aria-hidden="true" />
                        <span className="strong">
                          {review.gatekeeper_status === "blocked"
                            ? "Blocked by Gatekeeper"
                            : "Held by Gatekeeper"}
                        </span>
                        <Badge tone={review.gatekeeper_status === "blocked" ? "bad" : "warn"}>
                          {review.gatekeeper_status === "blocked" ? "Blocked" : "Needs fixes"}
                        </Badge>
                        {reviewHeldDiagnosis && (
                          <Badge
                            tone={
                              reviewHeldDiagnosis.category === "human_only"
                                ? "bad"
                                : reviewHeldDiagnosis.category === "needs_research_or_contact"
                                  ? "warn"
                                  : "info"
                            }
                          >
                            {reviewHeldDiagnosis.category === "human_only"
                              ? "Needs a person"
                              : reviewHeldDiagnosis.category === "needs_research_or_contact"
                                ? "Needs research/contact"
                                : "Can be auto-fixed"}
                          </Badge>
                        )}
                      </div>
                      {(review.gatekeeper_report?.reasons ?? []).length > 0 ? (
                        <ul style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4 }}>
                          {(review.gatekeeper_report?.reasons ?? []).slice(0, 4).map((reason) => (
                            <li key={reason}>{reason}</li>
                          ))}
                        </ul>
                      ) : (
                        <span className="muted">
                          {review.gatekeeper_status === "blocked"
                            ? "This contact cannot be emailed as things stand."
                            : "This draft needs fixes before it can be approved."}
                        </span>
                      )}
                      {reviewHeldDiagnosis && (
                        <span className="muted">{reviewHeldDiagnosis.nextAction}</span>
                      )}
                      {review.gatekeeper_status === "blocked" && (
                        <span className="muted">
                          It cannot be approved or sent while blocked.
                        </span>
                      )}
                      {reviewHeldDiagnosis && !reviewHeldDiagnosis.autoFixable ? (
                        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={busy !== null}
                            onClick={() =>
                              void deleteUnfixableFailed([review.id])
                            }
                          >
                            <Trash2 size={12} aria-hidden="true" />
                            Delete
                          </button>
                          <span className="tiny muted" style={{ alignSelf: "center" }}>
                            Auto-fix won&apos;t attempt this one.
                          </span>
                        </div>
                      ) : (
                        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={busy !== null}
                            onClick={() => gate([review.id], "schedule", () => undefined, true)}
                          >
                            <Wrench size={12} aria-hidden="true" />
                            Fix it for me
                          </button>
                          <span className="tiny muted" style={{ alignSelf: "center" }}>
                            Repairs the draft, then checks it again. Nothing sends.
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                {review.rationale && (
                  <details>
                    <summary className="tiny strong" style={{ cursor: "pointer" }}>
                      Why this draft was written
                    </summary>
                    <p className="tiny muted" style={{ whiteSpace: "pre-wrap", marginTop: 6, lineHeight: 1.6 }}>
                      {review.rationale}
                    </p>
                  </details>
                )}

                <details>
                  <summary className="tiny strong" style={{ cursor: "pointer" }}>
                    Original draft
                  </summary>
                  <div
                    className="tiny muted"
                    style={{
                      whiteSpace: "pre-wrap",
                      marginTop: 6,
                      lineHeight: 1.6,
                      padding: 12,
                      borderRadius: "var(--radius)",
                      border: "1px solid var(--line-soft)",
                      background: "var(--surface-2)",
                    }}
                  >
                    {review.body || "No original draft was saved."}
                  </div>
                </details>
                  </>
                )}

                {drawerPane === "assist" && (
                  <div className="review-assist">
                    <div className="review-assist-preview">
                      <div className="tiny muted" style={{ marginBottom: 4 }}>
                        Your current draft. Suggested edits change nothing until you use them.
                      </div>
                      <div className="strong" style={{ marginBottom: 6 }}>
                        {subject || "(no subject)"}
                      </div>
                      <div className="tiny" style={{ whiteSpace: "pre-wrap" }}>
                        {body || "(no body)"}
                      </div>
                    </div>
                    <ReviewChatPanel
                      key={review.id}
                      emailId={review.id}
                      subject={subject}
                      body={body}
                      onApplyDraft={(nextSubject, nextBody) => {
                        if (drawerGate?.readOnly) return;
                        setSubject(nextSubject);
                        setBody(nextBody);
                        writeEmailDraft(review.id, { subject: nextSubject, body: nextBody });
                        setDrawerPane("draft");
                        setNotice("Edit applied to the draft. Check it over, then save or approve.");
                      }}
                    />
                  </div>
                )}
              </div>
            ) : null}
          </aside>
        </div>
      )}

      <Modal
        open={schedulePlan !== null}
        onClose={() => {
          if (!scheduleBusy) setSchedulePlan(null);
        }}
        title="Schedule approved emails"
      >
        <div className="stack" style={{ gap: 12 }}>
          <p style={{ margin: 0 }}>{schedulePlan?.summary}</p>
          {schedulePlan?.nextAt && (
            <p className="tiny muted" style={{ margin: 0 }}>
              First one leaves {formatInTimeZone(schedulePlan.nextAt, userTimeZone)} your time.
              Anyone who bounced, replied, or asked to stop is skipped.
            </p>
          )}
          <p className="tiny muted" style={{ margin: 0 }}>
            Nothing sends yet. Each email is queued for that prospect&apos;s best send time,
            spaced out, and anything past the daily limit moves to the next good day.
          </p>
          <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
            <button
              type="button"
              className="btn"
              onClick={() => setSchedulePlan(null)}
              disabled={scheduleBusy}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void confirmScheduleBatch()}
              disabled={scheduleBusy}
            >
              {scheduleBusy
                ? `Scheduling ${schedulePlan?.ids.length ?? 0} emails…`
                : "Confirm schedule"}
            </button>
          </div>
        </div>
      </Modal>

      <GatekeeperCheckpoint
        run={gatekeeperRun}
        onClose={() => setGatekeeperRun(null)}
        onHeld={() => void reload()}
      />

      <SendConfirmModal
        open={sendOpen}
        count={counts.approved}
        timing={sendTiming}
        messages={approvedBatch}
        busy={busy === "send" || busy === "schedule" || gatekeeperRun !== null}
        onPrimary={(split) => void handlePrimarySend(split)}
        onForceSend={() => void forceSendAll()}
        onClose={() => setSendOpen(false)}
      />

      {researchLead && (
        <LeadResearchModal
          key={researchLead.id}
          lead={researchLead}
          onClose={() => {
            setResearchLead(null);
            setResearchMessageId(null);
          }}
          onReResearch={reResearchLead}
        />
      )}
    </main>
  );
}
