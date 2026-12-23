import { createHmac, timingSafeEqual } from "node:crypto";
import { Type, type Schema } from "@google/genai";
import { buildOrchestratedSystemPrompt, stripUnresolvedPlaceholders } from "./ai/orchestrator";
import { slimListRow } from "./data-write";
import { EgressCache, probeSignature } from "./egress-cache";
import { evaluateGreetingName, isTeamGreetingName, safeGreeting } from "./contact-name";
import { replaceJargon } from "./copy-quality";
import { normalizeEmailGreeting } from "./outreach-utils";
import {
  buildHumanFallbackSubject,
  enforceSingleCanonicalSignOff,
  validateAndNormalizeSubject,
} from "./outreach-rules";
import { inspectEmailDeterministically } from "./gatekeeper/inspect";
import { runDraftPreflight } from "./preflight";
import type { GatekeeperLead, GatekeeperReport } from "./gatekeeper/types";
import {
  advanceBackgroundJobStep,
  completeBackgroundJob,
  createOrReuseBackgroundJob,
  deriveBackgroundJobScopeKey,
  failBackgroundJob,
  failStalledBackgroundJob,
  getBackgroundJobForOwner,
  getLatestBackgroundJobForOwner,
  JOB_HEARTBEAT_MS,
  touchBackgroundJob,
  type BackgroundJobRecord,
  type BackgroundJobStep,
} from "./background-jobs";
import { getRegionalComplianceGuidance } from "./compliance/regionalRules";
import {
  balanceRewritePronouns,
  deriveRewriteJobOutcome,
  enforceRewriteLength,
  ensureOptOutFooter,
  filterReviewableMessageIds,
  rewriteContactBlocker,
  runDeterministicRewriteAudit,
  stripTruncatedRewriteTail,
  type CrossLeadPatternSummary,
  type ApprovedRewriteMessage,
  type EmailRewriteItem,
  type EmailRewriteWorkspaceState,
  type KnowledgeGapItem,
  type KnowledgeSectionStatus,
  type LeadRewriteAnalysis,
  type RewriteOutcome,
  type RewritePreflightSummary,
  type RewriteProofReceipt,
  type RewriteScope,
  type RewriteVersionEntry,
} from "./email-rewrite";
import { loadUserContextServer, type LoadedUserContext } from "./global-knowledge/user-context";
import { LLMGateway, LLMGatewayError } from "./llm/gateway";
import {
  classifyProcessFailure,
  createAiCircuitBreaker,
  isAiBillingOrAuthFailure,
} from "./resilience/policy";
import { assembleRewritePrompt, isSurgicalRewriteInstruction } from "./rewrite-budget";
import {
  confirmLeadResearchLive,
  ensureFreshResearchForDraft,
  researchNeedsDeepRefresh,
  strongestVerifiedIssue,
  type LiveResearchConfirmation,
} from "./research";
import { assessResearchCompleteness } from "./research-completeness";
import { validateEmailQuality } from "./compose";
import { inspectGatekeeperBatch, verifyTrustedCopy } from "./gatekeeper/server";
import { scheduleEmailsForBestWindows } from "./scheduler-server";
import { verifyOrRecoverRealEmail, type VerifyLeadLike } from "./email-verification/verifyAndRecover";
import { getLeadBouncedEmails } from "./send-failure";
import {
  evidenceIsOnOwnDomain,
  receiptReasons,
  runProtocol,
  scopeIds,
  type ProtocolLead,
} from "./protocol/pipeline";
import { splitSenderName } from "./signoff";
import type { OnboardingState, StructuredKnowledgeBase } from "./onboarding";
import { supabaseServer } from "./supabase-server";
import type { Campaign, EmailOpen, Lead, Message, Reply, Settings } from "./types";

/**
 * One draft plus at most one corrective pass. Every attempt is a single fast
 * LLM call now that quality checks are deterministic.
 */
const MAX_SELF_CHECK_ATTEMPTS = 2;
export const REWRITE_JOB_STALL_MS = 90_000;

export interface RewriteOwnerSnapshot {
  messages: Message[];
  leads: Lead[];
  campaigns: Campaign[];
  replies: Reply[];
  opens: EmailOpen[];
  userContext: LoadedUserContext;
  onboarding: OnboardingState | null;
  structuredKb: StructuredKnowledgeBase | null;
  settings: Settings;
}

/** The verified row returned after a write, so callers never fake a success. */
export interface UpdatedMessageRow {
  id: string;
  status: Message["status"];
  /** Read back with the write, so the UI shows exactly what the database kept. */
  subject?: string | null;
  body?: string | null;
  approved_at?: string | null;
}

export interface EmailRewriteStoreAdapter {
  loadOwnerSnapshot: (ownerId: string) => Promise<RewriteOwnerSnapshot>;
  loadWorkspace: (ownerId: string) => Promise<EmailRewriteWorkspaceState | null>;
  saveWorkspace: (ownerId: string, state: EmailRewriteWorkspaceState) => Promise<void>;
  updateMessageFields: (
    ownerId: string,
    messageId: string,
    patch: {
      subject?: string;
      body?: string;
      angle?: string | null;
      rationale?: string | null;
      status?: Message["status"];
      approved_at?: string | null;
      gatekeeper_status?: Message["gatekeeper_status"];
      gatekeeper_score?: number | null;
      gatekeeper_report?: GatekeeperReport | null;
      gatekeeper_checked_at?: string | null;
      last_send_error?: string | null;
      rewrite_proof_receipt?: RewriteProofReceipt | null;
    },
  ) => Promise<UpdatedMessageRow | null>;
  /**
   * Owner-scoped status read for just these ids. Lets the Studio prune stale
   * cards without loading a whole owner snapshot. Optional so older adapters
   * (and tests) fall back to the snapshot below.
   */
  loadMessageStatuses?: (
    ownerId: string,
    messageIds: string[],
  ) => Promise<
    Array<{
      id: string;
      status: Message["status"];
      sent_at?: string | null;
      gatekeeper_status?: string | null;
      gatekeeper_reason?: string | null;
    }>
  >;
  /**
   * Slim owner-scoped lead read for just these ids, so Studio cards can be
   * labelled with live contact blockers without a full owner snapshot.
   */
  loadLeadBlockers?: (
    ownerId: string,
    leadIds: string[],
  ) => Promise<Array<{
    id: string;
    email: string | null;
    status: string | null;
    do_not_contact: boolean | null;
    email_verified?: boolean | null;
    score: number | null;
    score_reason: {
      category?: string | null;
      tier?: string | null;
      disqualify_reason?: string | null;
      disqualification_reason?: string | null;
    } | null;
  }>>;
}

let testStoreOverride: EmailRewriteStoreAdapter | null = null;
let testVerifyOverride: typeof verifyOrRecoverRealEmail | null = null;
const memoryWorkspaceMirror = new Map<string, EmailRewriteWorkspaceState>();

export function __configureEmailRewriteStoreForTests(adapter: EmailRewriteStoreAdapter | null): void {
  testStoreOverride = adapter;
  memoryWorkspaceMirror.clear();
}

export function __configureEmailRewriteVerifyForTests(fn: typeof verifyOrRecoverRealEmail | null): void {
  testVerifyOverride = fn;
}

async function verifyLeadEmailForRewrite(
  ownerId: string,
  lead: Lead,
  currentEmail?: string | null,
): Promise<Lead> {
  const verifier = testVerifyOverride ?? verifyOrRecoverRealEmail;
  const offlineTestMode = Boolean(testStoreOverride && !testVerifyOverride);
  const res = await verifier({
    ownerId,
    lead: lead as unknown as VerifyLeadLike,
    currentEmail: currentEmail ?? lead.email,
    excludedEmails: getLeadBouncedEmails(lead),
    timeoutMs: 6_000,
    ...(offlineTestMode ? { skipDns: true, skipSiteFetch: true, skipWebSearch: true, persist: false } : {}),
  }).catch((err) => {
    console.warn(
      "[email-rewrite] email verification failed; continuing with stored address",
      err instanceof Error ? err.message : err,
    );
    return null;
  });
  if (res?.ok && res.email) {
    return {
      ...lead,
      email: res.email,
      email_norm: res.email,
      email_verified: true,
      ...(lead.status === "bounced" ? { status: "approved", do_not_contact: false } : {}),
    };
  }
  return lead;
}

function defaultEmptyWorkspace(ownerId: string): EmailRewriteWorkspaceState {
  return {
    ownerId,
    activeJobId: null,
    lastScope: "all",
    pausedForQuota: false,
    pausedMessage: null,
    kbSectionsUsed: [],
    kbGaps: [],
    crossLeadSummary: null,
    itemsByMessageId: {},
    autoDeleted: [],
    updatedAt: new Date().toISOString(),
  };
}

function mapSqlMessage(row: Record<string, unknown>): Message {
  return {
    id: String(row.id ?? ""),
    ownerId: String(row.owner_id ?? ""),
    lead_id: String(row.lead_id ?? ""),
    campaign_id: row.campaign_id ? String(row.campaign_id) : null,
    step: Number(row.step ?? 1),
    kind: (row.kind as Message["kind"]) ?? "initial",
    subject: row.subject ? String(row.subject) : null,
    body: row.body ? String(row.body) : null,
    angle: row.angle ? String(row.angle) : null,
    rationale: row.rationale ? String(row.rationale) : null,
    service: row.service ? String(row.service) : null,
    status: (row.status as Message["status"]) ?? "draft",
    gmail_id: row.gmail_id ? String(row.gmail_id) : null,
    thread_id: row.thread_id ? String(row.thread_id) : null,
    rfc_message_id: row.rfc_message_id ? String(row.rfc_message_id) : null,
    sent_at: row.sent_at ? String(row.sent_at) : null,
    error: row.error ? String(row.error) : null,
    approved_at: row.approved_at ? String(row.approved_at) : null,
    gatekeeper_status: (row.gatekeeper_status as Message["gatekeeper_status"]) ?? null,
    gatekeeper_score: typeof row.gatekeeper_score === "number" ? row.gatekeeper_score : null,
    gatekeeper_report: (row.gatekeeper_report as Message["gatekeeper_report"]) ?? null,
    gatekeeper_checked_at: row.gatekeeper_checked_at ? String(row.gatekeeper_checked_at) : null,
    gatekeeper_verified_hash: row.gatekeeper_verified_hash ? String(row.gatekeeper_verified_hash) : null,
    scheduled_for: row.scheduled_for ? String(row.scheduled_for) : null,
    to_email: row.to_email ? String(row.to_email) : null,
    created_at: String(row.created_at ?? ""),
    updated_at: String(row.updated_at ?? ""),
  };
}

function mapSqlLead(row: Record<string, unknown>): Lead {
  const research = (row.research as Lead["research"]) ?? null;
  return {
    id: String(row.id ?? ""),
    ownerId: String(row.owner_id ?? ""),
    campaign_id: row.campaign_id ? String(row.campaign_id) : null,
    business: row.business ? String(row.business) : null,
    contact_name: row.contact_name ? String(row.contact_name) : null,
    contact_name_verified:
      typeof row.contact_name_verified === "boolean"
        ? row.contact_name_verified
        : research?.contact_name_verified === true
          ? true
          : undefined,
    contact_name_evidence:
      (row.contact_name_evidence as Lead["contact_name_evidence"]) ??
      research?.contact_name_evidence ??
      null,
    role: row.role ? String(row.role) : null,
    email: row.email ? String(row.email) : null,
    email_norm: row.email_norm ? String(row.email_norm) : null,
    email_source: row.email_source ? String(row.email_source) : null,
    email_verified: typeof row.email_verified === "boolean" ? row.email_verified : undefined,
    email_evidence_url: row.email_evidence_url ? String(row.email_evidence_url) : null,
    email_verified_at: row.email_verified_at ? String(row.email_verified_at) : null,
    do_not_contact: typeof row.do_not_contact === "boolean" ? row.do_not_contact : undefined,
    website: row.website ? String(row.website) : null,
    phone: row.phone ? String(row.phone) : null,
    location: row.location ? String(row.location) : null,
    industry: row.industry ? String(row.industry) : null,
    notes: row.notes ? String(row.notes) : null,
    extra: row.extra ? String(row.extra) : null,
    source: row.source ? String(row.source) : null,
    source_ref: row.source_ref ? String(row.source_ref) : null,
    sheet_row: typeof row.sheet_row === "number" ? row.sheet_row : null,
    status: (row.status as Lead["status"]) ?? "new",
    score: typeof row.score === "number" ? row.score : null,
    priority: (row.priority as Lead["priority"]) ?? null,
    score_reason: (row.score_reason as Lead["score_reason"]) ?? null,
    research,
    research_at: row.research_at ? String(row.research_at) : null,
    research_ok: Boolean(row.research_ok),
    manual_research: row.manual_research ? String(row.manual_research) : null,
    last_contacted_at: row.last_contacted_at ? String(row.last_contacted_at) : null,
    created_at: String(row.created_at ?? ""),
    updated_at: String(row.updated_at ?? ""),
  };
}

const snapshotCache = new EgressCache<RewriteOwnerSnapshot>(8);

/** Tiny probe: count + newest updated_at per snapshot table (~100B/table). */
async function probeSnapshotSignature(ownerId: string): Promise<string | null> {
  if (!supabaseServer) return null;
  const tables: Array<[string, string]> = [
    ["messages", "updated_at"], ["leads", "updated_at"], ["campaigns", "updated_at"],
    ["replies", "updated_at"], ["email_opens", "opened_at"], ["knowledge", "updated_at"],
  ];
  try {
    const parts = await Promise.all(tables.map(async ([table, ts]) => {
      const [countRes, newestRes] = await Promise.all([
        supabaseServer!.from(table as never).select("id", { count: "exact", head: true }).eq("owner_id", ownerId),
        supabaseServer!.from(table as never).select(ts).eq("owner_id", ownerId).order(ts, { ascending: false }).limit(1).maybeSingle(),
      ]);
      if (countRes.error || newestRes.error) throw new Error("probe failed");
      const newest = (newestRes.data as Record<string, unknown> | null)?.[ts];
      return `${table}:${probeSignature(countRes.count ?? 0, typeof newest === "string" ? newest : null)}`;
    }));
    return parts.join(";");
  } catch {
    return null;
  }
}

/**
 * Snapshot cache (egress emergency): this snapshot downloads every lead
 * incl. research JSON + every message body — megabytes per Studio action.
 * Unchanged probe signature reuses the in-memory snapshot instead.
 */
async function loadOwnerSnapshotFromSupabase(ownerId: string): Promise<RewriteOwnerSnapshot> {
  const signature = await probeSnapshotSignature(ownerId);
  if (signature) {
    const cached = snapshotCache.get(ownerId, signature);
    if (cached) return cached;
  }
  const snapshot = await loadOwnerSnapshotUncached(ownerId);
  if (signature) snapshotCache.set(ownerId, signature, snapshot, 1024);
  return snapshot;
}

async function loadOwnerSnapshotUncached(ownerId: string): Promise<RewriteOwnerSnapshot> {
  if (!supabaseServer) {
    throw new Error("Supabase server client is not configured.");
  }

  const [msgRes, leadRes, campRes, repRes, openRes, kbMetaRes, userContext] = await Promise.all([
    supabaseServer
      .from("messages")
      .select(
        "id, owner_id, lead_id, campaign_id, step, kind, subject, body, angle, rationale, service, status, gmail_id, thread_id, rfc_message_id, sent_at, error, approved_at, gatekeeper_status, gatekeeper_score, gatekeeper_report, gatekeeper_checked_at, gatekeeper_verified_hash, scheduled_for, schedule_timezone, schedule_reason, to_email, created_at, updated_at",
      )
      .eq("owner_id", ownerId)
      .neq("kind", "followup")
      .lte("step", 1)
      .order("created_at", { ascending: false })
      .limit(1000),
    supabaseServer
      .from("leads")
      .select(
        "id, owner_id, campaign_id, business, contact_name, contact_name_verified, contact_name_evidence, role, email, email_norm, website, phone, location, industry, notes, extra, email_source, email_verified, email_evidence_url, email_verified_at, do_not_contact, source, source_ref, sheet_row, status, score, priority, score_reason, research, research_at, research_ok, manual_research, last_contacted_at, created_at, updated_at",
      )
      .eq("owner_id", ownerId)
      .limit(1000),
    supabaseServer
      .from("campaigns")
      .select("id, owner_id, name, instruction, config, status, sheet_source, approved_at, created_at, updated_at")
      .eq("owner_id", ownerId),
    supabaseServer
      .from("replies")
      .select("id, owner_id, lead_id, thread_id, gmail_id, from_email, subject, received_at, classification, handled, created_at, updated_at")
      .eq("owner_id", ownerId),
    supabaseServer
      .from("email_opens")
      .select("id, owner_id, message_id, lead_id, opened_at")
      .eq("owner_id", ownerId),
    supabaseServer
      .from("knowledge")
      .select("id, category, content")
      .eq("owner_id", ownerId)
      .in("category", ["system_onboarding_state", "system_kb_structured"]),
    loadUserContextServer(ownerId),
  ]);

  let onboarding: OnboardingState | null = null;
  let structuredKb: StructuredKnowledgeBase | null = null;
  for (const row of (kbMetaRes.data ?? []) as Record<string, unknown>[]) {
    try {
      if (row.category === "system_onboarding_state" || row.id === `system_onboarding_${ownerId}`) {
        onboarding = JSON.parse(String(row.content ?? "null")) as OnboardingState | null;
      } else if (row.category === "system_kb_structured" || row.id === `system_kb_structured_${ownerId}`) {
        structuredKb = JSON.parse(String(row.content ?? "null")) as StructuredKnowledgeBase | null;
      }
    } catch {
      console.warn("[email-rewrite] ignoring corrupt onboarding/KB metadata row");
    }
  }

  for (const [label, res] of [["emails", msgRes], ["prospects", leadRes], ["campaigns", campRes]] as const) {
    if (res.error) throw new Error(`Could not load ${label} for Rewrite Studio: ${res.error.message}`);
  }
  const settings = (userContext.settings ?? {}) as Settings;
  return {
    messages: ((msgRes.data ?? []) as Record<string, unknown>[]).map(mapSqlMessage),
    leads: ((leadRes.data ?? []) as Record<string, unknown>[]).map((row) =>
      mapSqlLead(slimListRow("leads", row)),
    ),
    campaigns: (campRes.data ?? []) as Campaign[],
    replies: (repRes.data ?? []) as Reply[],
    opens: (openRes.data ?? []) as EmailOpen[],
    userContext,
    onboarding,
    structuredKb,
    settings,
  };
}

async function loadMessageStatusesFromSupabase(
  ownerId: string,
  messageIds: string[],
): Promise<
  Array<{
    id: string;
    status: Message["status"];
    sent_at: string | null;
    gatekeeper_status: string | null;
    gatekeeper_reason: string | null;
  }>
> {
  if (!supabaseServer || messageIds.length === 0) return [];
  const { data, error } = await supabaseServer
    .from("messages")
    .select("id, status, sent_at, gatekeeper_status, gatekeeper_report, last_send_error")
    .eq("owner_id", ownerId)
    .in("id", messageIds);
  if (error) {
    throw new Error(`Could not read message statuses: ${error.message}`);
  }
  return ((data ?? []) as Record<string, unknown>[]).map((row) => {
    const report = row.gatekeeper_report as { reasons?: unknown[] } | null;
    const reason =
      (Array.isArray(report?.reasons) && typeof report.reasons[0] === "string"
        ? report.reasons[0]
        : null) ?? (row.last_send_error ? String(row.last_send_error) : null);
    return {
      id: String(row.id ?? ""),
      status: (row.status as Message["status"]) ?? "draft",
      sent_at: row.sent_at ? String(row.sent_at) : null,
      gatekeeper_status: row.gatekeeper_status ? String(row.gatekeeper_status) : null,
      gatekeeper_reason: reason,
    };
  });
}

async function loadLeadBlockersFromSupabase(ownerId: string, leadIds: string[]) {
  if (!supabaseServer || leadIds.length === 0) return [];
  const { data, error } = await supabaseServer
    .from("leads")
    .select("id, email, status, do_not_contact, email_verified, score, score_reason")
    .eq("owner_id", ownerId)
    .in("id", leadIds);
  if (error) {
    throw new Error(`Could not read lead statuses: ${error.message}`);
  }
  return ((data ?? []) as Record<string, unknown>[]).map((row) => ({
    id: String(row.id ?? ""),
    email: row.email ? String(row.email) : null,
    status: row.status ? String(row.status) : null,
    do_not_contact: typeof row.do_not_contact === "boolean" ? row.do_not_contact : null,
    email_verified: typeof row.email_verified === "boolean" ? row.email_verified : null,
    score: typeof row.score === "number" ? row.score : null,
    score_reason: (row.score_reason as {
      category?: string | null;
      tier?: string | null;
      disqualify_reason?: string | null;
      disqualification_reason?: string | null;
    } | null) ?? null,
  }));
}

async function loadWorkspaceFromSupabase(ownerId: string): Promise<EmailRewriteWorkspaceState | null> {
  const mem = memoryWorkspaceMirror.get(ownerId);
  if (!supabaseServer) return mem ?? null;

  let workspaceError: string | null = null;
  try {
    // Egress diet: the workspace JSON can exceed 1 MB and was downloaded on
    // every load (many per bulk run). Probe updated_at first; only fetch
    // state_json when it changed since this instance last saw it.
    const probe = await supabaseServer
      .from("email_rewrite_workspaces")
      .select("updated_at")
      .eq("owner_id", ownerId)
      .maybeSingle();
    if (probe.error) workspaceError = probe.error.message;
    else if (probe.data) {
      const remoteUpdatedAt = String((probe.data as { updated_at?: string }).updated_at ?? "");
      if (mem && remoteUpdatedAt && Date.parse(mem.updatedAt) === Date.parse(remoteUpdatedAt)) return mem;
      const { data, error } = await supabaseServer
        .from("email_rewrite_workspaces")
        .select("state_json")
        .eq("owner_id", ownerId)
        .maybeSingle();
      if (error) workspaceError = error.message;
      else if (data) {
        const parsed = (data as { state_json?: EmailRewriteWorkspaceState }).state_json;
        if (parsed && parsed.ownerId === ownerId) {
          memoryWorkspaceMirror.set(ownerId, parsed);
          return parsed;
        }
      }
    }
  } catch (err) {
    workspaceError = err instanceof Error ? err.message : String(err);
  }

  const { data: kbRow, error: kbError } = await supabaseServer
    .from("knowledge")
    .select("content")
    .eq("id", `system_email_rewrites_${ownerId}`)
    .eq("owner_id", ownerId)
    .maybeSingle();
  if (workspaceError && kbError && !mem) {
    // Both stores failed: returning null would let a caller overwrite the
    // real workspace with an empty one and report success.
    throw new Error(
      `Could not load the rewrite workspace (${workspaceError}; fallback: ${kbError.message}). Nothing was changed.`,
    );
  }
  const raw = (kbRow as { content?: string } | null)?.content;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as EmailRewriteWorkspaceState;
      if (parsed.ownerId === ownerId) {
        memoryWorkspaceMirror.set(ownerId, parsed);
        return parsed;
      }
    } catch {
      console.warn("[email-rewrite] ignoring corrupt fallback workspace row");
    }
  }
  return mem ?? null;
}

async function saveWorkspaceToSupabase(ownerId: string, state: EmailRewriteWorkspaceState): Promise<void> {
  const next: EmailRewriteWorkspaceState = { ...state, ownerId, updatedAt: new Date().toISOString() };
  memoryWorkspaceMirror.set(ownerId, next);
  snapshotCache.invalidate(ownerId);
  if (!supabaseServer) return;

  let workspaceError: string | null = null;
  try {
    const { error } = await supabaseServer.from("email_rewrite_workspaces").upsert(
      {
        owner_id: ownerId,
        state_json: next,
        updated_at: next.updatedAt,
      } as never,
      { onConflict: "owner_id" },
    );
    if (!error) return;
    workspaceError = error.message;
  } catch (err) {
    workspaceError = err instanceof Error ? err.message : String(err);
  }

  const { error: kbError } = await supabaseServer.from("knowledge").upsert(
    {
      id: `system_email_rewrites_${ownerId}`,
      owner_id: ownerId,
      category: "system_email_rewrites",
      title: "Email Review Rewrite Workspace",
      content: JSON.stringify(next),
      sort: 999,
      is_master: false,
      updated_at: next.updatedAt,
    } as never,
    { onConflict: "id" },
  );
  if (kbError) {
    throw new Error(
      `Could not save the rewrite workspace (${workspaceError ?? "workspace table unavailable"}; fallback: ${kbError.message}).`,
    );
  }
}

async function updateMessageInSupabase(
  ownerId: string,
  messageId: string,
  patch: {
    subject?: string;
    body?: string;
    angle?: string | null;
    rationale?: string | null;
    status?: Message["status"];
    approved_at?: string | null;
    gatekeeper_status?: Message["gatekeeper_status"];
    gatekeeper_score?: number | null;
    gatekeeper_report?: GatekeeperReport | null;
    gatekeeper_checked_at?: string | null;
    last_send_error?: string | null;
    rewrite_proof_receipt?: RewriteProofReceipt | null;
  },
): Promise<UpdatedMessageRow | null> {
  if (!supabaseServer) return null;
  const payload: Record<string, unknown> = {
    ...(patch.subject !== undefined ? { subject: patch.subject.slice(0, 200) } : {}),
    ...(patch.body !== undefined ? { body: patch.body.slice(0, 12_000) } : {}),
    ...(patch.angle !== undefined ? { angle: patch.angle } : {}),
    ...(patch.rationale !== undefined ? { rationale: patch.rationale } : {}),
    ...(patch.status !== undefined ? { status: patch.status } : {}),
    ...(patch.approved_at !== undefined ? { approved_at: patch.approved_at } : {}),
    ...(patch.gatekeeper_status !== undefined ? { gatekeeper_status: patch.gatekeeper_status } : {}),
    ...(patch.gatekeeper_score !== undefined ? { gatekeeper_score: patch.gatekeeper_score } : {}),
    ...(patch.gatekeeper_report !== undefined ? { gatekeeper_report: patch.gatekeeper_report } : {}),
    ...(patch.gatekeeper_checked_at !== undefined ? { gatekeeper_checked_at: patch.gatekeeper_checked_at } : {}),
    ...(patch.last_send_error !== undefined ? { last_send_error: patch.last_send_error } : {}),
    updated_at: new Date().toISOString(),
  };

  let data: unknown = null;
  let error: { message: string } | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = await supabaseServer
      .from("messages")
      .update(payload as never)
      .eq("id", messageId)
      .eq("owner_id", ownerId)
      .select("id, status, subject, body, approved_at");
    data = res.data;
    error = res.error;
    if (!error) break;
    if (/gatekeeper_report|gatekeeper_score|gatekeeper_checked_at|last_send_error/.test(error.message)) {
      delete payload.gatekeeper_report;
      delete payload.gatekeeper_score;
      delete payload.gatekeeper_checked_at;
      delete payload.last_send_error;
      continue;
    }
    break;
  }
  if (error) {
    throw new Error(`Could not update message ${messageId}: ${error.message}`);
  }
  const row = Array.isArray(data)
    ? (data[0] as
        | { id?: unknown; status?: unknown; subject?: unknown; body?: unknown; approved_at?: unknown }
        | undefined)
    : undefined;
  if (!row?.id) return null;
  snapshotCache.invalidate(ownerId);
  return {
    id: String(row.id),
    status: (row.status as Message["status"]) ?? "draft",
    subject: row.subject === null || row.subject === undefined ? null : String(row.subject),
    body: row.body === null || row.body === undefined ? null : String(row.body),
    approved_at:
      row.approved_at === null || row.approved_at === undefined ? null : String(row.approved_at),
  };
}

/** Shared store for the resolve-and-promote engine (same test override too). */
export function getRewriteStore(): EmailRewriteStoreAdapter {
  return getStore();
}

function getStore(): EmailRewriteStoreAdapter {
  if (testStoreOverride) return testStoreOverride;
  return {
    loadOwnerSnapshot: loadOwnerSnapshotFromSupabase,
    loadWorkspace: loadWorkspaceFromSupabase,
    saveWorkspace: saveWorkspaceToSupabase,
    updateMessageFields: updateMessageInSupabase,
    loadMessageStatuses: loadMessageStatusesFromSupabase,
    loadLeadBlockers: loadLeadBlockersFromSupabase,
  };
}

// ---------------------------------------------------------------------------
// Knowledge Base Extractor & Preflight Analyzer (Strict User KB Truth)
// ---------------------------------------------------------------------------

export interface ExtractedKnowledgeForRewrite {
  sectionsUsed: KnowledgeSectionStatus[];
  gaps: KnowledgeGapItem[];
  sampleEmails: string[];
  groundedKbDossier: string;
  kbEmpty: boolean;
}

function firstNonEmpty(...vals: Array<string | undefined | null>): string {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function extractSampleSectionFromMarkdown(markdown: string): string {
  if (!markdown.trim()) return "";
  const m = markdown.match(
    /(?:^|\n)#{1,4}\s*[^\n]*(?:sample\s*email|example\s*(?:email|message|outreach)|email\s*template)[^\n]*\n([\s\S]{10,2000}?)(?=\n#{1,4}\s|$)/i,
  );
  return m?.[1]?.trim() ?? "";
}

export function extractKnowledgeForRewrite(snap: RewriteOwnerSnapshot): ExtractedKnowledgeForRewrite {
  const { userContext, onboarding, structuredKb } = snap;
  const secList = structuredKb?.sections ?? [];
  const findSec = (key: string) => secList.find((s) => s.key === key)?.content?.trim() ?? "";
  const a = onboarding?.answers;
  const p = userContext.profile;

  const businessOverview = [
    findSec("business_overview"),
    a?.businessDescription,
    p.user_company && p.user_offer ? `${p.user_company}: ${p.user_offer}` : "",
    userContext.masterKnowledge ? userContext.masterKnowledge.slice(0, 700) : "",
  ]
    .map((x) => (x ?? "").trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, 800);

  const offerPricing = [
    findSec("offer_pricing"),
    findSec("products_services"),
    p.user_offer,
    a?.mainServices?.length ? `Services: ${a.mainServices.join(", ")}` : "",
    a?.mainProblemSolved ? `Solves: ${a.mainProblemSolved}` : "",
    a?.priceRange ? `Price range: ${a.priceRange}` : "",
    a?.differentiators ? `Differentiators: ${a.differentiators}` : "",
    a?.hasGuarantee && a?.guaranteeDetails ? `Guarantee: ${a.guaranteeDetails}` : "",
  ]
    .map((x) => (x ?? "").trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, 900);

  const proofCredibility = [
    findSec("proof_credibility"),
    p.user_proof,
    a?.proof,
  ]
    .map((x) => (x ?? "").trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, 800);

  const idealCustomer = [
    findSec("ideal_customer"),
    p.user_icp,
    a?.idealCustomerSummary,
    a?.icpIndustries?.length ? `Industries: ${a.icpIndustries.join(", ")}` : "",
    a?.icpRoles?.length ? `Decision makers: ${a.icpRoles.join(", ")}` : "",
    a?.icpCompanySize ? `Company size: ${a.icpCompanySize}` : "",
    a?.icpPainPoints ? `Pain points: ${a.icpPainPoints}` : "",
    a?.icpExclusions || p.user_exclusions ? `Exclusions: ${firstNonEmpty(a?.icpExclusions, p.user_exclusions)}` : "",
  ]
    .map((x) => (x ?? "").trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, 900);

  const brandVoice = [
    findSec("brand_voice"),
    p.user_tone,
    a?.brandTones?.length ? `Tone: ${a.brandTones.join(", ")}` : "",
    a?.wordsToUse ? `Words to use: ${a.wordsToUse}` : "",
    a?.wordsToAvoid ? `Words to avoid: ${a.wordsToAvoid}` : "",
  ]
    .map((x) => (x ?? "").trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, 700);

  const messagingNotesAndSources = [
    p.user_custom_rules,
    ...userContext.notes
      .filter((n) => !/sample|template/i.test(`${n.title} ${n.category}`))
      .slice(0, 5)
      .map((n) => `${n.title}: ${n.content.slice(0, 300)}`),
    ...userContext.sources.slice(0, 3).map((s) => `${s.label}: ${(s.content ?? "").slice(0, 300)}`),
  ]
    .map((x) => (x ?? "").trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, 900);

  // Sample emails collected from onboarding, notes, sections, or master knowledge
  const rawSamples: string[] = [];
  if (a?.sampleMessages?.trim()) rawSamples.push(a.sampleMessages.trim());
  for (const s of secList) {
    if (/sample|template|email/i.test(`${s.key} ${s.title}`) && s.content.trim()) {
      rawSamples.push(`${s.title}:\n${s.content.trim()}`);
    }
  }
  for (const n of userContext.notes) {
    if (/sample|template|email/i.test(`${n.title} ${n.category}`) && n.content.trim()) {
      rawSamples.push(`${n.title}:\n${n.content.trim()}`);
    }
  }
  const mdSample = extractSampleSectionFromMarkdown(userContext.masterKnowledge);
  if (mdSample) rawSamples.push(mdSample);
  const sampleEmails = Array.from(new Set(rawSamples)).map((s) => s.slice(0, 900)).slice(0, 4);

  const sectionsUsed: KnowledgeSectionStatus[] = [
    { key: "business_overview", label: "Business overview", present: businessOverview.length > 0, charCount: businessOverview.length },
    { key: "offer_pricing", label: "Offer & pricing", present: offerPricing.length > 0, charCount: offerPricing.length },
    { key: "proof_credibility", label: "Proof & credibility", present: proofCredibility.length > 0, charCount: proofCredibility.length },
    { key: "ideal_customer", label: "Ideal customer profile", present: idealCustomer.length > 0, charCount: idealCustomer.length },
    { key: "brand_voice", label: "Brand voice", present: brandVoice.length > 0, charCount: brandVoice.length },
    { key: "messaging_guidelines", label: "Messaging guidelines", present: messagingNotesAndSources.length > 0, charCount: messagingNotesAndSources.length },
    { key: "sample_emails", label: "Sample emails", present: sampleEmails.length > 0, charCount: sampleEmails.join("\n").length },
  ];

  const gaps: KnowledgeGapItem[] = [];
  if (sampleEmails.length === 0) {
    gaps.push({
      key: "sample_emails",
      label: "No sample emails in your Knowledge Base",
      promptToFill:
        "Add 1-2 example emails you like under Knowledge Base (note titled 'Sample Emails') so AI mirrors your real cadence, greeting, and structure.",
    });
  }
  if (!proofCredibility) {
    gaps.push({
      key: "proof_credibility",
      label: "No proof points or client results in Knowledge Base",
      promptToFill:
        "Add verified case studies, outcomes, or client results in Knowledge Base -> Proof & Credibility so AI can write stronger proof-led emails without guessing.",
    });
  }
  if (!offerPricing) {
    gaps.push({
      key: "offer_pricing",
      label: "Missing offer, deliverables, or pricing range",
      promptToFill:
        "Fill out Offer, pricing and differentiators in Knowledge Base so emails pitch exact deliverables instead of generic help.",
    });
  }
  if (!idealCustomer) {
    gaps.push({
      key: "ideal_customer",
      label: "Missing Ideal Customer Profile & pain points",
      promptToFill:
        "Define target roles, industries, and core buyer pain points in Knowledge Base -> Ideal customer profile.",
    });
  }
  if (!brandVoice) {
    gaps.push({
      key: "brand_voice",
      label: "Missing Brand Voice preferences",
      promptToFill:
        "Add preferred tone, words to use, and words to avoid in Knowledge Base -> Brand voice.",
    });
  }
  if (!snap.settings.sender_name?.trim() && !p.user_name?.trim()) {
    gaps.push({
      key: "sender_identity",
      label: "Missing sender name in Settings",
      promptToFill: "Set your Sender Name and Company in Settings so sign-offs stay consistent and accurate.",
    });
  }

  const kbEmpty = sectionsUsed.every((s) => !s.present);
  const groundedBlocks: string[] = [];
  if (businessOverview) groundedBlocks.push(`## Business Overview\n${businessOverview}`);
  if (offerPricing) groundedBlocks.push(`## Offer & Pricing\n${offerPricing}`);
  if (proofCredibility) groundedBlocks.push(`## Proof & Credibility\n${proofCredibility}`);
  if (idealCustomer) groundedBlocks.push(`## Ideal Customer Profile\n${idealCustomer}`);
  if (brandVoice) groundedBlocks.push(`## Brand Voice & Words Rules\n${brandVoice}`);
  if (messagingNotesAndSources) groundedBlocks.push(`## Additional Messaging Guidelines\n${messagingNotesAndSources}`);
  if (sampleEmails.length > 0) {
    groundedBlocks.push(
      `## Reference Sample Emails (STYLE/STRUCTURE ONLY — learn tone, sentence cadence & layout; NEVER copy word for word)\n${sampleEmails
        .map((s, i) => `### Sample ${i + 1}\n${s}`)
        .join("\n\n")}`,
    );
  }

  const groundedKbDossier =
    groundedBlocks.length > 0
      ? groundedBlocks.join("\n\n").slice(0, 4_200)
      : "(Knowledge Base is currently empty — do NOT invent any offer, price, claim, result, or testimonial. State only verifiable facts from the lead record or keep messaging strictly non-fabricating.)";

  return {
    sectionsUsed,
    gaps,
    sampleEmails,
    groundedKbDossier,
    kbEmpty,
  };
}

export async function getRewritePreflightAndWorkspace(input: {
  ownerId: string;
  scope?: RewriteScope;
  selectedIds?: string[];
}): Promise<{
  preflight: RewritePreflightSummary;
  workspace: EmailRewriteWorkspaceState;
  latestJob: BackgroundJobRecord | null;
}> {
  const store = getStore();
  const scope: RewriteScope = input.scope ?? "all";
  const selectedIds = input.selectedIds ?? [];

  const [snap, savedWs, latestRawJob] = await Promise.all([
    store.loadOwnerSnapshot(input.ownerId),
    store.loadWorkspace(input.ownerId),
    getLatestBackgroundJobForOwner(input.ownerId, "email_review_rewrite"),
  ]);

  const latestJob = latestRawJob
    ? await failStalledBackgroundJob(input.ownerId, latestRawJob, REWRITE_JOB_STALL_MS)
    : null;

  const kb = extractKnowledgeForRewrite(snap);
  const reviewable = snap.messages.filter(
    (m) => !(m.kind === "reply" && m.status === "draft") && m.status !== "sent" && m.status !== "sending",
  );
  const messageIdsInScope = filterReviewableMessageIds(snap.messages, scope, selectedIds);
  const inScopeSet = new Set(messageIdsInScope);
  const uniqueLeadsCount = new Set(
    reviewable.filter((m) => inScopeSet.has(m.id)).map((m) => m.lead_id),
  ).size;

  const workspace: EmailRewriteWorkspaceState = savedWs
    ? {
        ...savedWs,
        itemsByMessageId: { ...savedWs.itemsByMessageId },
        kbSectionsUsed: kb.sectionsUsed,
        kbGaps: kb.gaps,
      }
    : {
        ...defaultEmptyWorkspace(input.ownerId),
        kbSectionsUsed: kb.sectionsUsed,
        kbGaps: kb.gaps,
      };

  enrichWorkspaceContactBlockers(workspace, snap.leads, snap.messages);

  return {
    preflight: {
      scope,
      totalReviewableEmails: reviewable.length,
      inScopeEmails: messageIdsInScope.length,
      uniqueLeadsCount,
      messageIdsInScope,
      sectionsUsed: kb.sectionsUsed,
      gaps: kb.gaps,
      sampleEmailsFound: kb.sampleEmails.length,
      kbEmpty: kb.kbEmpty,
    },
    workspace,
    latestJob,
  };
}

// ---------------------------------------------------------------------------
// Single Lead Analysis + Writer + 3-Attempt Self-Check Pipeline
// ---------------------------------------------------------------------------

const ANALYSIS_AND_WRITE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    analysis: {
      type: Type.OBJECT,
      properties: {
        decisionMaker: { type: Type.STRING },
        role: { type: Type.STRING },
        seniority: { type: Type.STRING },
        company: { type: Type.STRING },
        industry: { type: Type.STRING },
        size: { type: Type.STRING },
        location: { type: Type.STRING },
        needsAndPainPoints: { type: Type.ARRAY, items: { type: Type.STRING } },
        buyingIntentSignals: { type: Type.ARRAY, items: { type: Type.STRING } },
        timingOrTriggers: { type: Type.ARRAY, items: { type: Type.STRING } },
        verifiedHooks: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              hook: { type: Type.STRING },
              source: { type: Type.STRING },
            },
            required: ["hook", "source"],
          },
        },
        chosenPattern: {
          type: Type.OBJECT,
          properties: {
            framework: { type: Type.STRING },
            frameworkReason: { type: Type.STRING },
            toneAndFormality: { type: Type.STRING },
            toneReason: { type: Type.STRING },
            lengthAndStructure: { type: Type.STRING },
            lengthReason: { type: Type.STRING },
            subjectLineApproach: { type: Type.STRING },
            subjectReason: { type: Type.STRING },
            ctaStyle: { type: Type.STRING },
            ctaReason: { type: Type.STRING },
            followUpTiming: { type: Type.STRING },
            followUpReason: { type: Type.STRING },
            overallReason: { type: Type.STRING },
          },
          required: [
            "framework",
            "frameworkReason",
            "toneAndFormality",
            "toneReason",
            "lengthAndStructure",
            "lengthReason",
            "subjectLineApproach",
            "subjectReason",
            "ctaStyle",
            "ctaReason",
            "followUpTiming",
            "followUpReason",
            "overallReason",
          ],
        },
      },
      required: [
        "decisionMaker",
        "role",
        "seniority",
        "company",
        "industry",
        "location",
        "needsAndPainPoints",
        "verifiedHooks",
        "chosenPattern",
      ],
    },
    subject: { type: Type.STRING },
    subjectOptions: { type: Type.ARRAY, items: { type: Type.STRING } },
    body: { type: Type.STRING },
  },
  required: ["analysis", "subject", "subjectOptions", "body"],
};

function buildLeadDossier(input: {
  lead: Lead;
  messages: Message[];
  replies: Reply[];
  opens: EmailOpen[];
}): {
  dossier: string;
  hasVerifiedEvidence: boolean;
  pastEngagement: LeadRewriteAnalysis["pastEngagement"];
} {
  const { lead, messages, replies, opens } = input;
  const r = lead.research;
  const sr = lead.score_reason;

  const leadSentCount = messages.filter((m) => m.lead_id === lead.id && m.status === "sent").length;
  const leadReplies = replies.filter((rp) => rp.lead_id === lead.id);
  const leadOpens = opens.filter((op) => op.lead_id === lead.id).length;

  const pastEngagement: LeadRewriteAnalysis["pastEngagement"] = {
    emailsSent: leadSentCount,
    repliesCount: leadReplies.length,
    opensCount: leadOpens,
    clicksCount: 0,
    summary:
      leadSentCount + leadReplies.length + leadOpens > 0
        ? `${leadSentCount} sent, ${leadOpens} open(s), ${leadReplies.length} reply/replies`
        : "No prior sends, opens, clicks, or replies recorded for this lead",
  };

  const supportedIssues = [...(r?.verified_site_issues ?? [])].sort((a, b) =>
    a.severity === b.severity ? 0 : a.severity === "major" ? -1 : 1,
  );
  const verifiedFactsList = [
    ...(r?.verified_facts?.map((f) => `${f.fact} [source: ${f.source}]`) ?? []),
    ...(r?.website_facts?.map((w) => `${w} [source: ${lead.website || "website inspection"}]`) ?? []),
    ...supportedIssues.map(
      (i) => `[${(i.severity ?? "major").toUpperCase()}] ${i.issue} (proof: ${i.proof}) [source: ${lead.website || "site check"}]`,
    ),
    ...(r?.findings?.map((f) => `${f.area}: ${f.observation} (${f.evidence}) [source: ${lead.website || "research"}]`) ?? []),
    ...(r?.personalized_hook_candidates?.map((h) => `${h} [source: ${lead.website || lead.source_ref || "research"}]`) ?? []),
  ].slice(0, 10);

  const appreciationHooks = (r?.appreciation_hooks ?? []).slice(0, 6);
  const opportunityFindings = [...supportedIssues]
    .slice(0, 6)
    .map((issue) => `[${(issue.severity ?? "major").toUpperCase()}] ${issue.issue} (fix: ${issue.fix}; proof: ${issue.proof})`);

  const hasVerifiedEvidence =
    verifiedFactsList.length > 0 || Boolean(r?.summary?.trim()) || Boolean(lead.manual_research?.trim());

  const dossier = `LEAD VERIFIED RECORD
- Company: ${lead.business ?? "Unknown"}
- Decision Maker: ${lead.contact_name || "(unknown — DO NOT invent a first name in the greeting)"}
- Role: ${lead.role || "Unknown"}
- Industry: ${lead.industry || r?.industry || "Unknown"}
- Location: ${lead.location || "Unknown"}
- Website: ${lead.website || "(none)"}
- Score / Tier: ${lead.score ?? "Unscored"}${sr?.tier ? ` (Tier ${sr.tier})` : ""}${sr?.category ? ` · priority=${sr.category}` : ""}
- Qualification Reasons / Intent: ${sr?.reasons?.join(" | ") || "(none)"}
- Qualification Opportunity: ${sr?.opportunity || "(none)"}
- Research Summary: ${r?.summary?.slice(0, 600) || "(sparse / no website summary)"}
- Verified Hooks & Facts (USE ONLY THESE — NEVER INVENT HOOKS):
${verifiedFactsList.length > 0 ? verifiedFactsList.map((v) => `  * ${v}`).join("\n") : "  * NONE FOUND — do not invent any hook, recent event, or website observation."}
- Appreciation Hooks (build the warm first line from ONE of these, verbatim-grounded):
${appreciationHooks.length > 0 ? appreciationHooks.map((h) => `  * ${h}`).join("\n") : "  * NONE — write an honest observation-free opening; never invent praise."}
- Opportunity Findings (mention at most ONE, only AFTER the appreciation):
${opportunityFindings.length > 0 ? opportunityFindings.map((h) => `  * ${h}`).join("\n") : "  * NONE"}
- User Manual Notes: ${lead.manual_research?.slice(0, 400) || lead.notes?.slice(0, 350) || "(none)"}
- Past Engagement: ${pastEngagement.summary}`;

  return { dossier, hasVerifiedEvidence, pastEngagement };
}

const researchRefreshCache = new Map<
  string,
  { at: number; lead: Lead; live: LiveResearchConfirmation }
>();
const RESEARCH_REFRESH_TTL_MS = 10 * 60_000;

/**
 * Rewrites always start from confirmed research: a fast live HTTP check runs
 * first, and a stored record that is missing, stale or thin is rebuilt before
 * the prompt is assembled. A job that rewrites five emails for one lead reuses
 * the same confirmation for ten minutes instead of hitting the site five times.
 */
async function refreshLeadResearchForRewrite(
  ownerId: string,
  lead: Lead,
  opts?: { timeBudgeted?: boolean },
): Promise<{ lead: Lead; live: LiveResearchConfirmation }> {
  const cached = researchRefreshCache.get(lead.id);
  if (cached && Date.now() - cached.at < RESEARCH_REFRESH_TTL_MS) return cached;

  const strongest = strongestVerifiedIssue(lead.research?.verified_site_issues);
  const live = await confirmLeadResearchLive(
    lead,
    strongest?.proof ?? lead.research?.appreciation_hooks?.[0] ?? null,
  );

  const hasStoredEvidence = (lead.research?.verified_site_issues?.length ?? 0) > 0;
  // Thin, missing, or >24h stale evidence is rebuilt live before drafting.
  // Research refreshed in the last few minutes is not rebuilt again: repeated
  // slices or retries for one lead would otherwise pay the deep audit twice.
  const researchAtMs = lead.research_at ? Date.parse(lead.research_at) : NaN;
  const freshlyRefreshed = Number.isFinite(researchAtMs) && Date.now() - researchAtMs < 10 * 60_000;
  // Deep research can take ~25s. Inside a time-budgeted slice with stored
  // evidence, keep the stored evidence and the fresh live check; rebuilding
  // research here would leave no time to write the email and force a retry.
  const needsRefresh =
    !hasStoredEvidence ||
    (!opts?.timeBudgeted && researchNeedsDeepRefresh(lead) && !freshlyRefreshed);

  let next = lead;
  if (needsRefresh) {
    try {
      next = await ensureFreshResearchForDraft(ownerId, lead, { forceRefresh: true });
    } catch (err) {
      console.warn(
        "[email-rewrite] research refresh failed; rewriting from stored research",
        err instanceof Error ? err.message : err,
      );
      next = lead;
    }
  }

  const entry = { at: Date.now(), lead: next, live };
  researchRefreshCache.set(lead.id, entry);
  return entry;
}

/** The transparent receipt behind "\u2713 Research Verified". */
export function buildRewriteProofReceipt(
  lead: Lead,
  live: LiveResearchConfirmation,
): RewriteProofReceipt {
  const issue = strongestVerifiedIssue(lead.research?.verified_site_issues);
  const completeness = assessResearchCompleteness({
    research: lead.research ?? null,
    researchAt: lead.research_at ?? null,
    researchOk: lead.research_ok ?? null,
  });
  return {
    verifiedAt: live.checkedAt,
    researchStatus: !lead.research
      ? "not_checked"
      : completeness.complete
        ? "verified"
        : "limited_public_info",
    sourceUrl: live.sourceUrl ?? lead.website ?? "",
    liveCheck: live.status,
    confirmedHook: lead.research?.appreciation_hooks?.[0] ?? null,
    confirmedIssue: issue?.issue ?? null,
    issueProof: issue?.proof ?? null,
    issueSeverity: issue?.severity ?? null,
    nameProofStatus: lead.contact_name_verified ? "verified" : "not_verified",
  };
}

/** Best effort: never let an older schema (missing column) block an approval. */
async function persistRewriteProof(
  ownerId: string,
  messageId: string,
  receipt: RewriteProofReceipt,
): Promise<void> {
  if (!supabaseServer) return;
  try {
    await supabaseServer
      .from("messages")
      .update({ rewrite_proof_receipt: receipt } as never)
      .eq("id", messageId)
      .eq("owner_id", ownerId);
  } catch (err) {
    // Best effort by design (older schema may lack the column), but never silent.
    console.warn(
      "[email-rewrite] rewrite proof receipt write failed",
      err instanceof Error ? err.message : err,
    );
  }
}

export function __clearRewriteResearchCacheForTests(): void {
  researchRefreshCache.clear();
}

/** Deterministic $0 repair applied before every rewrite validation and Gatekeeper pass. */
function applyDeterministicRewriteRepairs(input: {
  subject: string;
  body: string;
  subjectOptions?: string[];
  originalSubject?: string;
  promptMode: "full_rebuild" | "surgical";
  message: Message;
  lead: Lead;
  senderName: string;
  senderCompany?: string | null;
  senderRole?: string | null;
}): { subject: string; body: string } {
  const { message, lead, promptMode } = input;
  let subject = stripUnresolvedPlaceholders(input.subject).split("\n")[0].trim();
  const subjectVerdict = validateAndNormalizeSubject(subject, {
    companyName: lead.business,
    contactName: lead.contact_name,
    kind: message.kind,
    step: message.step,
  });

  const normalizedOriginal = validateAndNormalizeSubject(input.originalSubject ?? "", {
    companyName: lead.business,
    contactName: lead.contact_name,
    kind: message.kind,
    step: message.step,
  }).normalizedSubject.toLowerCase();

  const fallbackSubject = buildHumanFallbackSubject({
    companyName: lead.business,
    contactName: lead.contact_name,
    hooks: lead.research?.appreciation_hooks,
    issues: (lead.research?.verified_site_issues ?? []).map((issue) => String(issue.issue ?? "")),
    kind: message.kind,
  });

  if (subjectVerdict.soundsGenerated || !subjectVerdict.normalizedSubject) {
    const cleanOption = (input.subjectOptions ?? []).find((opt) => {
      const check = validateAndNormalizeSubject(opt, {
        companyName: lead.business,
        contactName: lead.contact_name,
        kind: message.kind,
        step: message.step,
      });
      return (check.valid || check.onlyCaseFixed) && check.normalizedSubject.toLowerCase() !== normalizedOriginal;
    });
    subject = cleanOption ?? fallbackSubject;
  } else {
    subject = subjectVerdict.normalizedSubject;
  }

  if (
    promptMode !== "surgical" &&
    message.kind !== "followup" &&
    normalizedOriginal &&
    subject.trim().toLowerCase() === normalizedOriginal
  ) {
    const altOption = (input.subjectOptions ?? []).find((opt) => {
      const check = validateAndNormalizeSubject(opt, {
        companyName: lead.business,
        contactName: lead.contact_name,
        kind: message.kind,
        step: message.step,
      });
      return (check.valid || check.onlyCaseFixed) && check.normalizedSubject.toLowerCase() !== normalizedOriginal;
    });
    subject = altOption ?? (fallbackSubject.toLowerCase() !== normalizedOriginal ? fallbackSubject : "Quick question about your site");
  }

  let body = stripUnresolvedPlaceholders(input.body);
  body = replaceJargon(body).text;
  // Never ship a truncated generation: cut an unfinished final sentence back to
  // the last complete one, then keep the draft prospect-first and inside the
  // PRIORITY #0 word budget.
  body = stripTruncatedRewriteTail(body);
  body = balanceRewritePronouns(body);
  body = enforceRewriteLength(body, message.kind === "initial" ? 130 : 230);
  body = stripTruncatedRewriteTail(body);
  body = body.replace(/([A-Za-z][\w &]{2,24})\s*\((https?:\/\/[^\s)]+)\)/g, (match, label: string) => {
    const lower = label.toLowerCase();
    if (/linkedin|facebook|instagram|twitter|youtube|portfolio/.test(lower)) return label.trim();
    return match;
  });

  body = normalizeEmailGreeting(
    body,
    lead.contact_name,
    lead.role,
    lead.contact_name_verified,
    lead.business,
    { website: lead.website, email: lead.email },
  );
  const greetingMatch = body.match(/^\s*(?:hi|hello|hey|dear|good morning|good afternoon)\s+([^,\n!]{1,40})[,!]/i);
  const greetingName = greetingMatch?.[1]?.trim() ?? "";
  const isGenericGreeting = !greetingName || /^(?:there|team|all|friends|again)$/i.test(greetingName) || isTeamGreetingName(greetingName, { website: lead.website, email: lead.email });
  const ownDomainVerified =
    lead.contact_name_verified === true &&
    evidenceIsOnOwnDomain(lead as unknown as ProtocolLead);
  if (greetingName && !isGenericGreeting) {
    const greetingVerdict = evaluateGreetingName({
      greetingName,
      contactName: lead.contact_name,
      companyName: lead.business,
      role: lead.role,
      verified: ownDomainVerified,
      website: lead.website,
      email: lead.email,
    });
    if (!greetingVerdict.ok || !ownDomainVerified) {
      const replacementGreeting = safeGreeting({
        contactName: lead.contact_name,
        companyName: lead.business,
        role: lead.role,
        verified: ownDomainVerified,
        website: lead.website,
        email: lead.email,
      });
      body = body.replace(
        /^\s*(?:hi|hello|hey|dear|good morning|good afternoon)\s+[^,\n!]{1,40}[,!]/i,
        replacementGreeting,
      );
    }
  }

  const sender = splitSenderName(input.senderName);
  body = enforceSingleCanonicalSignOff(body, sender.full, {
    company: input.senderCompany ?? "",
    role: input.senderRole ?? "",
  });

  return { subject, body };
}

async function rewriteAndSelfCheckOneMessage(input: {
  ownerId: string;
  message: Message;
  lead: Lead;
  snap: RewriteOwnerSnapshot;
  kb: ExtractedKnowledgeForRewrite;
  existingItem?: EmailRewriteItem;
  instruction?: string;
  maxRepairLoops?: number;
  heldStatus?: EmailRewriteItem["status"];
  onProgressStep?: (phaseLabel: string) => Promise<void>;
  /** Absolute time by which this item must return (keeps serverless slices short). */
  deadlineMs?: number;
}): Promise<EmailRewriteItem> {
  const { ownerId, message, snap, kb, existingItem } = input;
  const totalAttempts = Math.max(1, input.maxRepairLoops ?? MAX_SELF_CHECK_ATTEMPTS);
  // Live-confirmed, fresh evidence before the prompt is built — never a stale
  // record and never a proof point that has vanished from the live site.
  const { lead, live } = await refreshLeadResearchForRewrite(ownerId, input.lead, {
    timeBudgeted: input.deadlineMs !== undefined,
  });
  const rewriteProof = buildRewriteProofReceipt(lead, live);
  const nowIso = new Date().toISOString();

  const originalSubject = existingItem?.originalSubject ?? (message.subject ?? "");
  const originalBody = existingItem?.originalBody ?? (message.body ?? "");

  // Default to a de-anchored full rebuild. Only an explicit micro-edit ("fix
  // typo", "only change the CTA") may keep the old body in the prompt; handing
  // the whole draft over is exactly what made rewrites paraphrase it.
  const promptMode = isSurgicalRewriteInstruction(input.instruction) ? "surgical" : "full_rebuild";
  const baseVersions: RewriteVersionEntry[] = existingItem?.versions?.length
    ? existingItem.versions
    : [
        {
          versionId: "v_orig",
          createdAt: message.created_at || nowIso,
          source: "original",
          subject: originalSubject,
          body: originalBody,
          status: "pending",
        },
      ];

  // No usable contact path: skip quietly, never delete, never stop the batch.
  const contactBlocked = rewriteHumanBlockerReason(lead);
  if (contactBlocked) {
    return {
      messageId: message.id,
      leadId: lead.id,
      campaignId: message.campaign_id,
      business: lead.business ?? lead.email ?? "Prospect",
      leadEmail: lead.email ?? null,
      kind: message.kind,
      step: message.step,
      originalSubject,
      originalBody,
      rewrittenSubject: existingItem?.rewrittenSubject ?? originalSubject,
      rewrittenBody: existingItem?.rewrittenBody ?? originalBody,
      subjectOptions: existingItem?.subjectOptions ?? [],
      status: "skipped",
      statusReason: contactBlocked,
      outcome: "skipped",
      analysis: existingItem?.analysis ?? null,
      check: existingItem?.check ?? null,
      versions: baseVersions,
      kbGapsNoted: kb.gaps.map((g) => g.label),
      rewriteProof,
      updatedAt: nowIso,
    };
  }

  const { dossier, hasVerifiedEvidence, pastEngagement } = buildLeadDossier({
    lead,
    messages: snap.messages,
    replies: snap.replies,
    opens: snap.opens,
  });

  const compliance = getRegionalComplianceGuidance({
    targetLocation: lead.location ?? "",
    senderLocation: snap.settings.physical_address ?? "",
    physicalAddress: snap.settings.physical_address ?? "",
  });

  const otherLeadBusinesses = snap.leads
    .filter((l) => l.id !== lead.id && l.business)
    .map((l) => l.business!.trim())
    .slice(0, 20);

  await input.onProgressStep?.(`Analysing ${lead.business ?? lead.email ?? "lead"}`);

  // Condensed rewrite contract: the full Global Brain modules are far larger
  // than a free-tier input budget. This keeps the rules crisp and ≤1,800 chars.
  const taskInstructions = `${
    promptMode === "surgical" ? "Correct this outreach email" : "Write a brand-new outreach email from scratch"
  } using the knowledge base and verified lead facts only.
1. NEVER invent offers, prices, results, testimonials, events, hooks or first names. If hooks say NONE, return verifiedHooks: [] and write from verified reality.
2. Learn tone and cadence from the sample email, never copy it word for word.
3. Flow: (1) first-name greeting; (2) 1-2 sentences of genuine, specific appreciation from an Appreciation Hook (Coffee-Shop Test: sayable out loud to that person, not scripted); (3) bridge into ONE Opportunity Finding and its plain-English visitor cost, in a fresh sentence written for this industry - never a fixed transition formula; (4) concise grounded offer and one low-friction written reply question.
4. A site flaw must NEVER be sentence 1. Never open with "I came across your website", "I saw your listing", "Love your brand" or "Amazing website". Never open with or quote a scraped page title ("Your page on ...", "Your article on ...", "Your website shows ..."), a raw <title> string containing "|" or "-", or a privacy/cookie/GDPR/terms page: say what they actually do for real people in your own plain words.
4b. ${
    promptMode === "surgical"
      ? "Change only what the instruction names and keep the rest of the draft intact."
      : "No draft is supplied on purpose: pick a different verified detail and a fresh angle. Never paraphrase an earlier email, and never reuse the blocked subject or opening words."
  } No marketing/UX jargon ("above-the-fold", "high-value visitors", "conversion", "CTA") and none of the stock crutches "stood out", "showcases deep expertise", "turning interest into enquiries", "worth a brief chat" - the ask is written only ("Mind if I send a quick mockup over?"), never a call or meeting.
4c. PLAIN ENGLISH ONLY: never "unencrypted HTTP", "SSL certificate", "HTTPS protocol" or "your online presence" - say a browser "Not Secure" warning. Never open a paragraph with "When visitors land...".
4d. NEVER copy or lightly rewrite a sentence from their site (swapping our/we for your/you is still their sentence). Sentence 1 is your own warm first-person reaction to what you saw.
4e. Every paragraph must connect to the one before it ("Because of that...", "The only catch when I checked..."). No cold, disconnected sentences. If you offer a free preview, add ONE short plain clause saying what you do ("I build church websites") so the ask feels earned.
4f. A greeting may only be "Hi there,", "Hi Pastor,", a verified first name ("Hi Lewis,") or title + first name ("Hi Pastor Lewis,"). Never three or more words, never navigation text like "Directions", never the church/company name.
5. If MAJOR findings exist, lead with the strongest MAJOR one after the appreciation; only use a MINOR note when there is no major flaw.
6. Write ONE sign-off; never repeat the sender's name in the body. No placeholders ([Name], {{...}}) and no clichés ("hope this email finds you well", "game-changer", "synergy", "delve").
7. End with ${snap.settings.sender_name || snap.userContext.variables.USER_NAME}${snap.settings.sender_company ? ` · ${snap.settings.sender_company}` : ""}${snap.settings.include_opt_out_footer === true ? ` and one brief ${compliance.frameworkName} opt-out line` : " and no generic unsubscribe footer"}.
8. SUBJECT LINE: Write a short, natural, human subject line (3-7 words) that sounds like a neighbor or colleague — Sentence Case ONLY (capitalize the FIRST word and proper nouns ONLY). Good examples: "Ascension sermon archive", "Quick question about Grace Fellowship", "Homepage idea for St. Luke", "Prayer request page on Andrews". FORBIDDEN: lowercase starters ("quick note on..."), raw domain slugs ("ascension-pca.org"), or AI formulas ("A fresh homepage concept for...", "A smoother way for your congregation..."). Return 2-3 subjectOptions and short reasoning for every chosenPattern field.
9. PRIORITY #0 HARD LIMITS (a draft outside these is rejected): the body is 65-115 words, never more than 130. Use You/Your at least 2:1 against I/me/my/we/our/us — talk about their outcome, never your services. No self-introduction or resume line. One greeting, one clear closing sign-off. Always finish the final sentence: never stop mid-sentence or leave a dangling fragment like "...for the".`;

  const orchestrated = await buildOrchestratedSystemPrompt({
    workflow: "draft_outreach",
    ownerId,
    userContext: snap.userContext,
    settings: snap.settings,
    knowledgeDigest: kb.groundedKbDossier,
    taskInstructions,
    maxStaticPrefixChars: 1_600,
    maxKnowledgeChars: 500,
  });

  const knowledgeBlock = kb.groundedKbDossier;
  const leadFactsBlock = `${dossier}

CURRENT EMAIL (Type: ${message.kind}, Step: ${message.step})
Compliance: ${compliance.region} — ${compliance.frameworkName} (${compliance.requirements.slice(0, 2).join("; ")})
Analysis steps: 1) populate analysis and chosenPattern with reasons tied to the facts; 2) write subject, 2-3 subjectOptions and body.`;
  const rulesBlock = `${orchestrated.staticPrefix}\n\n${taskInstructions}`;

  let finalAnalysis: LeadRewriteAnalysis | null = null;
  let candidateSubject = "";
  let candidateBody = "";
  let subjectOptions: string[] = [];
  let lastCheckIssues: string[] = [];
  let criteriaPassed = {
    kbGroundedOnly: false,
    noPlaceholdersOrWrongNames: false,
    matchesBrandVoice: false,
    clearCtaAndLengthFit: false,
    compliancePresent: false,
  };
  let passed = false;
  let attempts = 0;
  let haveCandidate = false;

  for (let attempt = 1; attempt <= totalAttempts; attempt++) {
    // When a previous attempt already produced a draft, stop regenerating once
    // there is too little time left to finish another model call cleanly.
    if (haveCandidate && input.deadlineMs && Date.now() + 7_000 > input.deadlineMs) break;
    attempts = attempt;
    await input.onProgressStep?.(
      attempt === 1
        ? `Writing rewrite for ${lead.business ?? lead.email ?? "lead"}`
        : `Regenerating for ${lead.business ?? lead.email ?? "lead"} (attempt ${attempt}/${totalAttempts})`,
    );

    const feedback =
      attempt > 1 && lastCheckIssues.length > 0
        ? `Previous attempt failed these checks; fix every one without adding claims:\n${lastCheckIssues
            .slice(0, 6)
            .map((iss) => `- ${iss}`)
            .join("\n")}`
        : "";
    const compact = assembleRewritePrompt({
      rules: rulesBlock,
      knowledge: knowledgeBlock,
      leadFacts: leadFactsBlock,
      previousSubject: originalSubject,
      previousBody: originalBody,
      instruction: [input.instruction?.trim(), feedback].filter(Boolean).join("\n"),
      mode: promptMode,
    });

    const llmPromise = LLMGateway.completeJSON<{
      analysis?: {
        decisionMaker?: string;
        role?: string;
        seniority?: string;
        company?: string;
        industry?: string;
        size?: string;
        location?: string;
        needsAndPainPoints?: unknown[];
        buyingIntentSignals?: unknown[];
        timingOrTriggers?: unknown[];
        verifiedHooks?: { hook?: string; source?: string }[];
        chosenPattern?: Partial<LeadRewriteAnalysis["chosenPattern"]>;
      };
      subject?: string;
      subjectOptions?: unknown[];
      body?: string;
    }>({
      ownerId,
      taskType: "balanced",
      feature: "email_rewrite",
      systemPrompt: compact.system,
      messages: [{ role: "user", content: compact.user }],
      schema: ANALYSIS_AND_WRITE_SCHEMA,
      maxTokens: 2000,
      },
      {
        // Empty subject/body is a provider failure, not a rewrite: the gateway
        // retries the next healthy model instead of surfacing "empty rewrite".
        validate: (data) => {
          const body = String(data?.body ?? "").trim();
          const subject = String(data?.subject ?? "").trim();
          if (!body || !subject) {
            throw new Error("Rewrite produced an empty subject or body.");
          }
        },
      },
    );
    llmPromise.catch(() => {});
    let generated: Awaited<typeof llmPromise>["data"];
    try {
      if (input.deadlineMs) {
        const remaining = input.deadlineMs - Date.now();
        if (remaining <= 2_000) throw new RewriteSliceDeadlineError();
        generated = (await withSliceDeadline(llmPromise, remaining)).data;
      } else {
        generated = (await llmPromise).data;
      }
    } catch (err) {
      // Keep the draft from the previous attempt if time ran out before the next.
      if (isRewriteSliceDeadlineError(err) && haveCandidate) break;
      throw err;
    }

    const rawCandidateSubject = stripUnresolvedPlaceholders(String(generated.subject ?? ""))
      .split("\n")[0]
      .trim();
    const rawOptions = Array.isArray(generated.subjectOptions)
      ? generated.subjectOptions.map((s) => stripUnresolvedPlaceholders(String(s ?? "")).trim()).filter(Boolean)
      : [];
    const senderNameVal = snap.settings.sender_name || snap.userContext.variables.USER_NAME || "";
    const repairedDraft = applyDeterministicRewriteRepairs({
      subject: rawCandidateSubject,
      body: String(generated.body ?? ""),
      subjectOptions: rawOptions,
      originalSubject,
      promptMode,
      message,
      lead,
      senderName: senderNameVal,
      senderCompany: snap.settings.sender_company,
      senderRole: snap.settings.sender_role,
    });
    candidateSubject = repairedDraft.subject;
    candidateBody = snap.settings.include_opt_out_footer === true && message.kind !== "reply"
      ? ensureOptOutFooter(repairedDraft.body)
      : repairedDraft.body;
    haveCandidate = true;
    subjectOptions = Array.from(
      new Set(
        [
          candidateSubject,
          ...rawOptions.map((s) => {
            const optVerdict = validateAndNormalizeSubject(s, {
              companyName: lead.business,
              contactName: lead.contact_name,
              kind: message.kind,
              step: message.step,
            });
            return optVerdict.soundsGenerated ? "" : optVerdict.normalizedSubject;
          }),
        ].filter(Boolean),
      ),
    ).slice(0, 3);

    const rawA = generated.analysis ?? {};
    const rawCp = rawA.chosenPattern ?? {};
    const cleanHooks = Array.isArray(rawA.verifiedHooks)
      ? rawA.verifiedHooks
          .filter((h) => h && typeof h.hook === "string" && typeof h.source === "string" && h.hook.trim() && h.source.trim())
          .map((h) => ({ hook: h.hook!.trim(), source: h.source!.trim() }))
          .slice(0, 4)
      : [];

    finalAnalysis = {
      whoTheyAre: {
        decisionMaker: String(rawA.decisionMaker ?? lead.contact_name ?? "Not verified").trim() || "Not verified",
        role: String(rawA.role ?? lead.role ?? "Unknown").trim() || "Unknown",
        seniority: String(rawA.seniority ?? "Unknown").trim() || "Unknown",
        company: String(lead.business ?? rawA.company ?? "Unknown").trim(),
        industry: String(lead.industry ?? rawA.industry ?? "Unknown").trim(),
        size: String(rawA.size ?? "Unknown").trim() || "Unknown",
        location: String(lead.location ?? rawA.location ?? "Unknown").trim() || "Unknown",
      },
      needsAndPainPoints: Array.isArray(rawA.needsAndPainPoints)
        ? rawA.needsAndPainPoints.map((x) => String(x).trim()).filter(Boolean).slice(0, 5)
        : [],
      qualificationSummary: {
        score: lead.score ?? null,
        tier: lead.score_reason?.tier ?? (lead.score && lead.score >= 80 ? "A" : lead.score && lead.score >= 65 ? "B" : "Unscored"),
        buyingIntentSignals: Array.isArray(rawA.buyingIntentSignals)
          ? rawA.buyingIntentSignals.map((x) => String(x).trim()).filter(Boolean).slice(0, 4)
          : [],
        timingOrTriggers: Array.isArray(rawA.timingOrTriggers)
          ? rawA.timingOrTriggers.map((x) => String(x).trim()).filter(Boolean).slice(0, 4)
          : [],
      },
      pastEngagement,
      verifiedHooks: hasVerifiedEvidence ? cleanHooks : [],
      chosenPattern: {
        framework: String(rawCp.framework ?? "Consultative").trim(),
        frameworkReason: String(rawCp.frameworkReason ?? "Matched to verified lead context and Knowledge Base.").trim(),
        toneAndFormality: String(rawCp.toneAndFormality ?? "Conversational professional").trim(),
        toneReason: String(rawCp.toneReason ?? "Aligned to brand voice and lead role.").trim(),
        lengthAndStructure: String(rawCp.lengthAndStructure ?? "Short 3-paragraph scan").trim(),
        lengthReason: String(rawCp.lengthReason ?? "Easy mobile skim for busy decision makers.").trim(),
        subjectLineApproach: String(rawCp.subjectLineApproach ?? "3-7 word human sentence case").trim(),
        subjectReason: String(rawCp.subjectReason ?? "Natural inbox delivery without clickbait.").trim(),
        ctaStyle: String(rawCp.ctaStyle ?? "Soft interest check").trim(),
        ctaReason: String(rawCp.ctaReason ?? "Low-friction question invites reply.").trim(),
        followUpTiming: String(rawCp.followUpTiming ?? "3-4 business days").trim(),
        followUpReason: String(rawCp.followUpReason ?? "Balances visibility without rushing.").trim(),
        overallReason: String(rawCp.overallReason ?? "Tailored strictly to verified facts and KB rules.").trim(),
      },
    };

    await input.onProgressStep?.(`Checking ${lead.business ?? lead.email ?? "lead"} (${attempt}/${totalAttempts})`);

    const runAllChecks = (subjToCheck: string, bodyToCheck: string) => {
      const detAudit = runDeterministicRewriteAudit({
        subject: subjToCheck,
        body: bodyToCheck,
        kind: message.kind,
        leadBusiness: lead.business,
        leadContactName: lead.contact_name,
        senderName: senderNameVal,
        senderCompany: snap.settings.sender_company || snap.userContext.variables.USER_COMPANY || "",
        otherLeadBusinesses,
        sampleEmails: kb.sampleEmails,
        includeOptOutFooter: snap.settings.include_opt_out_footer === true,
        groundingText: `${kb.groundedKbDossier}\n${dossier}`,
        appreciationHooks: lead.research?.appreciation_hooks ?? [],
        previousSubject: originalSubject,
        previousBody: originalBody,
      });

      const leadSiteText = (lead.research?.website_facts ?? [])
        .filter((fact) => /^(?:meta description|main heading|homepage headline)\s*:/i.test(String(fact ?? "")))
        .map((fact) => String(fact).replace(/^[^:]+:\s*/, ""))
        .join(" ")
        .trim();
      const priorityGate = validateEmailQuality({
        subject: subjToCheck,
        body: bodyToCheck,
        kind: message.kind === "followup" ? "followup" : "initial",
        leadBusiness: lead.business,
        leadContactName: lead.contact_name,
        contact_name_verified: lead.contact_name_verified,
        contact_name_evidence: lead.contact_name_evidence ?? null,
        includeOptOutFooter: snap.settings.include_opt_out_footer === true,
        research: lead.research,
        previousSubject: originalSubject,
        previousBody: originalBody,
        mode: promptMode,
        leadSiteText: leadSiteText || null,
      });

      const protocol = runProtocol({
        message: {
          id: message.id,
          subject: subjToCheck,
          body: bodyToCheck,
          kind: message.kind,
          status: message.status,
        },
        lead: lead as unknown as ProtocolLead,
        senderName: senderNameVal,
        senderCompany: snap.settings.sender_company,
        senderRole: snap.settings.sender_role,
        intent: input.instruction ? "refine" : "rewrite",
      });

      const gatekeeperDet = inspectEmailDeterministically({
        message: {
          id: message.id,
          lead_id: lead.id,
          subject: subjToCheck,
          body: bodyToCheck,
          kind: message.kind,
          status: message.status,
        },
        lead: lead as unknown as GatekeeperLead,
        senderName: senderNameVal,
        senderCompany: snap.settings.sender_company,
      });

      const preflight = runDraftPreflight({
        subject: subjToCheck,
        body: bodyToCheck,
        lead: lead as unknown as GatekeeperLead,
        senderName: senderNameVal,
        includeOptOutFooter: snap.settings.include_opt_out_footer === true,
      });
      return { detAudit, priorityGate, protocol, gatekeeperDet, preflight };
    };

    let checkPass = runAllChecks(candidateSubject, candidateBody);
    candidateSubject = checkPass.protocol.subject || candidateSubject;
    candidateBody = checkPass.protocol.body || candidateBody;

    // If Gatekeeper deterministic check produced a $0 fix, apply it and re-verify immediately.
    if (!checkPass.gatekeeperDet.passed && checkPass.gatekeeperDet.fix) {
      const gkFixed = applyDeterministicRewriteRepairs({
        subject: checkPass.gatekeeperDet.fix.subject,
        body: checkPass.gatekeeperDet.fix.body,
        subjectOptions: rawOptions,
        originalSubject,
        promptMode,
        message,
        lead,
        senderName: senderNameVal,
        senderCompany: snap.settings.sender_company,
        senderRole: snap.settings.sender_role,
      });
      candidateSubject = gkFixed.subject;
      candidateBody = gkFixed.body;
      checkPass = runAllChecks(candidateSubject, candidateBody);
      candidateSubject = checkPass.protocol.subject || candidateSubject;
      candidateBody = checkPass.protocol.body || candidateBody;
    }

    const finalSubjectVerdict = validateAndNormalizeSubject(candidateSubject, {
      companyName: lead.business,
      contactName: lead.contact_name,
      kind: message.kind,
      step: message.step,
    });
    if (finalSubjectVerdict.soundsGenerated) {
      candidateSubject = buildHumanFallbackSubject({
        companyName: lead.business,
        contactName: lead.contact_name,
        hooks: lead.research?.appreciation_hooks,
        issues: (lead.research?.verified_site_issues ?? []).map((issue) => String(issue.issue ?? "")),
        kind: message.kind,
      });
      checkPass = runAllChecks(candidateSubject, candidateBody);
    } else {
      candidateSubject = finalSubjectVerdict.normalizedSubject || candidateSubject;
    }

    const { detAudit, priorityGate, protocol, gatekeeperDet, preflight } = checkPass;
    const kbGroundedOnly = detAudit.noPlaceholdersOrWrongNames;
    const matchesBrandVoice = detAudit.clearCtaAndLengthFit;
    const gatekeeperIssues = gatekeeperDet.passed
      ? []
      : gatekeeperDet.checks.filter((c) => !c.passed && c.reason).map((c) => String(c.reason));

    lastCheckIssues = Array.from(
      new Set([...detAudit.issues, ...priorityGate.issues, ...receiptReasons(protocol), ...gatekeeperIssues, ...preflight.reasons]),
    );

    criteriaPassed = {
      kbGroundedOnly,
      noPlaceholdersOrWrongNames: detAudit.noPlaceholdersOrWrongNames,
      matchesBrandVoice,
      clearCtaAndLengthFit: detAudit.clearCtaAndLengthFit,
      compliancePresent: detAudit.compliancePresent,
    };

    passed =
      detAudit.passed &&
      priorityGate.passed &&
      protocol.passed &&
      gatekeeperDet.passed &&
      preflight.passed &&
      kbGroundedOnly &&
      matchesBrandVoice &&
      lastCheckIssues.length === 0;

    if (passed) break;
    // Update userPrompt only if needed; loop feeds exact issues back cleanly
  }

  // Preflight gate (2026-12-21): only a draft passing every check is
  // Ready. Anything else is held with the exact remaining reasons —
  // never saved as ready rubbish.
  const itemStatus: EmailRewriteItem["status"] = passed ? "rewritten" : "needs_attention";
  const outcome: RewriteOutcome = passed ? "ready" : "held_by_gatekeeper";
  const newVersion: RewriteVersionEntry = {
    versionId: `v_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    createdAt: new Date().toISOString(),
    source: input.instruction ? "ai_regenerate" : "ai_rewrite",
    subject: candidateSubject,
    body: candidateBody,
    instruction: input.instruction?.trim() || undefined,
    status: itemStatus,
    checkIssues: passed ? undefined : lastCheckIssues,
  };

  return {
    messageId: message.id,
    leadId: lead.id,
    campaignId: message.campaign_id,
    business: lead.business ?? lead.email ?? "Prospect",
    leadEmail: lead.email ?? null,
    kind: message.kind,
    step: message.step,
    originalSubject,
    originalBody,
    rewrittenSubject: candidateSubject,
    rewrittenBody: candidateBody,
    subjectOptions,
    status: itemStatus,
    outcome,
    analysis: finalAnalysis,
    check: {
      passed,
      attempts,
      issues: lastCheckIssues,
      criteria: criteriaPassed,
    },
    versions: [...baseVersions, newVersion].slice(-25),
    kbGapsNoted: kb.gaps.map((g) => g.label),
    rewriteProof,
    updatedAt: new Date().toISOString(),
  };
}

export interface PromotionRewriteResult {
  subject: string;
  body: string;
  passed: boolean;
  issues: string[];
}

/**
 * One protocol-guided rewrite for the autonomous promotion engine.
 *
 * The instruction is built from the exact failed protocol reasons, and the
 * underlying gateway rotates to the next healthy provider on a retry, so a
 * weak model cannot repeat the same mistake four times.
 */
export async function rewriteOneForPromotion(input: {
  ownerId: string;
  message: Message;
  lead: Lead;
  snap: RewriteOwnerSnapshot;
  existingItem?: EmailRewriteItem;
  instruction: string;
}): Promise<PromotionRewriteResult> {
  const kb = extractKnowledgeForRewrite(input.snap);
  const verifiedLead = await verifyLeadEmailForRewrite(
    input.ownerId,
    input.lead,
    input.message.to_email ?? input.lead.email,
  );
  const item = await rewriteAndSelfCheckOneMessage({
    ownerId: input.ownerId,
    message: input.message,
    lead: verifiedLead,
    snap: input.snap,
    kb,
    existingItem: input.existingItem,
    instruction: input.instruction,
  });
  return {
    subject: item.rewrittenSubject,
    body: item.rewrittenBody,
    passed: item.check?.passed === true,
    issues: item.check?.issues ?? [],
  };
}

// ---------------------------------------------------------------------------
// Cross-Lead Pattern Analyzer
// ---------------------------------------------------------------------------

export async function synthesizeCrossLeadPatterns(input: {
  ownerId: string;
  items: EmailRewriteItem[];
}): Promise<CrossLeadPatternSummary> {
  const validItems = input.items.filter((it) => it.analysis);
  const totalEngagements = validItems.reduce(
    (sum, it) => sum + (it.analysis?.pastEngagement.opensCount ?? 0) + (it.analysis?.pastEngagement.repliesCount ?? 0),
    0,
  );
  const basedOnEngagementData = totalEngagements > 0;
  const label = basedOnEngagementData
    ? `Patterns informed by ${totalEngagements} recorded engagement event(s) and lead profiles (recommendations only — never a guarantee of replies).`
    : "Informed recommendations based on lead profiles & Knowledge Base (no open/reply engagement data recorded yet — not proven results).";

  if (validItems.length === 0) {
    return { basedOnEngagementData: false, label, patterns: [] };
  }

  const compactDigest = validItems
    .slice(0, 20)
    .map(
      (it) =>
        `- ${it.analysis!.whoTheyAre.role} | ${it.analysis!.whoTheyAre.industry} -> Framework: ${it.analysis!.chosenPattern.framework}, CTA: ${it.analysis!.chosenPattern.ctaStyle}, Engagement: ${it.analysis!.pastEngagement.summary}`,
    )
    .join("\n");

  // Deterministic summary only: a Rewrite click must never spend another LLM
  // call after the per-email rewrite (free-tier quota and 116s stalls).
  void compactDigest;

  const fwCounts = new Map<string, number>();
  for (const it of validItems) {
    const fw = it.analysis!.chosenPattern.framework || "Consultative";
    fwCounts.set(fw, (fwCounts.get(fw) ?? 0) + 1);
  }
  const top = Array.from(fwCounts.entries()).sort((a, b) => b[1] - a[1]);
  return {
    basedOnEngagementData,
    label,
    patterns: top.slice(0, 3).map(([fw, count]) => ({
      pattern: `${fw} selected for ${count} of ${validItems.length} lead(s)`,
      segment: "Current review queue",
      explanation: basedOnEngagementData
        ? "Chosen based on role/industry context and recorded engagement history."
        : "Informed recommendation based on decision-maker role and available Knowledge Base data.",
      isRecommendation: !basedOnEngagementData,
    })),
  };
}

// ---------------------------------------------------------------------------
// Background Job Orchestration & Reliable Partial/Quota-Safe Execution
// ---------------------------------------------------------------------------

function isQuotaOrRateLimitFailure(err: unknown): boolean {
  if (isAiBillingOrAuthFailure(err)) return false;
  if (err instanceof LLMGatewayError) {
    return err.status === 429 || /cooldown|quota|limit/i.test(err.message);
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /quota|rate limit|cooling down|exhausted|429/i.test(msg);
}

/** A single item's hiccup: worth one automatic retry, never worth stopping the batch. */
function isTransientRewriteFailure(err: unknown): boolean {
  if (isAiBillingOrAuthFailure(err)) return false;
  if (err instanceof LLMGatewayError) {
    if (err.retryable === false) return false;
    return [408, 425, 429, 500, 502, 503, 504].includes(err.status ?? 0);
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /429|502|503|504|timed? ?out|timeout|network|fetch failed|aborted|temporarily unavailable|overloaded/i.test(
    msg,
  );
}

function rewriteSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * One rewrite item can take longer than a serverless function allows when
 * providers are slow. Cap the awaited work per slice and hand the rest to the
 * continuation endpoint while there is still time to return a response.
 */
const REWRITE_SLICE_HANDOFF_MS = 20_000;
const REWRITE_ITEM_DEADLINE_MS = 44_000;

class RewriteSliceDeadlineError extends Error {
  constructor() {
    super("Paused before the serverless time limit — this email will retry automatically.");
    this.name = "RewriteSliceDeadlineError";
  }
}

function isRewriteSliceDeadlineError(err: unknown): boolean {
  return err instanceof RewriteSliceDeadlineError;
}

function withSliceDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new RewriteSliceDeadlineError()), Math.max(1, ms));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** One clean line for the item badge; a stack trace is never shown in the Studio. */
function oneLineFailure(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const line = raw.replace(/\s+/g, " ").trim() || "Rewrite error";
  return line.length > 140 ? `${line.slice(0, 137)}…` : line;
}

/** Three automatic attempts with a short, predictable backoff (1.5s, 3s, 5s). */
const MAX_ITEM_ATTEMPTS = 3;
const ITEM_RETRY_DELAYS_MS = [1_500, 3_000, 5_000] as const;

export function signRewriteContinuationToken(ownerId: string, jobId: string, expMs: number): string {
  const secret = process.env.ENCRYPTION_KEY?.trim() || process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || "local-rewrite-secret";
  return createHmac("sha256", secret).update(`${ownerId}:${jobId}:${expMs}`).digest("hex");
}

export function verifyRewriteContinuationToken(ownerId: string, jobId: string, expMs: number, sig: string): boolean {
  if (!Number.isFinite(expMs) || Date.now() > expMs || !sig) return false;
  const expected = signRewriteContinuationToken(ownerId, jobId, expMs);
  if (expected.length !== sig.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}

export async function startEmailRewriteJob(input: {
  ownerId: string;
  scope: RewriteScope;
  selectedIds?: string[];
  retryFailedOnly?: boolean;
  instruction?: string;
}): Promise<{
  job: BackgroundJobRecord;
  workspace: EmailRewriteWorkspaceState;
  targetIds: string[];
  reused: boolean;
}> {
  const store = getStore();
  const snap = await store.loadOwnerSnapshot(input.ownerId);
  const kb = extractKnowledgeForRewrite(snap);
  const currentWs = (await store.loadWorkspace(input.ownerId)) ?? defaultEmptyWorkspace(input.ownerId);

  let targetIds: string[];
  if (input.retryFailedOnly) {
    targetIds = Object.values(currentWs.itemsByMessageId)
      .filter(
        (it) =>
          it.status === "failed" ||
          it.status === "system_retry" ||
          it.status === "needs_attention" ||
          it.status === "held_by_gatekeeper" ||
          it.status === "pending" ||
          // Quality-check misses no longer wear a badge, but retry still finds them.
          (it.status === "rewritten" && it.check?.passed === false),
      )
      .map((it) => it.messageId);
  } else {
    targetIds = filterReviewableMessageIds(snap.messages, input.scope, input.selectedIds ?? []);
  }

  if (targetIds.length === 0) {
    throw new Error(
      input.retryFailedOnly
        ? "There are no failed, pending, or flagged emails left to retry."
        : "No eligible emails match the selected scope.",
    );
  }

  const steps: BackgroundJobStep[] = [
    { key: "loading_kb", label: "Checking Knowledge Base and target emails", status: "done", weightSec: 1 },
    ...targetIds.map((msgId, idx) => {
      const msg = snap.messages.find((m) => m.id === msgId);
      const lead = msg ? snap.leads.find((l) => l.id === msg.lead_id) : undefined;
      return {
        key: `msg_${idx}`,
        label: `Lead ${idx + 1} of ${targetIds.length}: ${lead?.business ?? lead?.email ?? msgId}`,
        status: "pending" as const,
        weightSec: 6,
      };
    }),
    { key: "cross_patterns", label: "Summarizing cross-lead messaging patterns", status: "pending", weightSec: 2 },
  ];

  const campaignIds = Array.from(
    new Set(
      targetIds
        .map((msgId) => snap.messages.find((m) => m.id === msgId)?.campaign_id)
        .filter((id): id is string => Boolean(id)),
    ),
  );
  // Dedupe is bound to this exact selection: re-clicking the same batch
  // reuses its job, a different selection starts its own instead of being
  // handed the running job's targets.
  const idempotencyKey = deriveBackgroundJobScopeKey({
    ownerId: input.ownerId,
    jobType: "email_review_rewrite",
    targetIds,
    campaignIds,
    instruction: input.instruction ?? "",
  });
  const { job, reused } = await createOrReuseBackgroundJob({
    ownerId: input.ownerId,
    jobType: "email_review_rewrite",
    steps,
    payload: {
      scope: input.scope,
      retryFailedOnly: Boolean(input.retryFailedOnly),
      targetCount: targetIds.length,
      targetIds,
      campaignIds,
      instruction: input.instruction ?? "",
    },
    idempotencyKey,
    staleAfterMs: REWRITE_JOB_STALL_MS,
  });

  if (!reused) {
    const nextItems = { ...currentWs.itemsByMessageId };
    const nowIso = new Date().toISOString();
    for (const msgId of targetIds) {
      const msg = snap.messages.find((m) => m.id === msgId);
      const lead = msg ? snap.leads.find((l) => l.id === msg.lead_id) : undefined;
      if (!msg) continue;
      const prev = nextItems[msgId];
      nextItems[msgId] = prev
        ? { ...prev, status: "pending", statusReason: undefined, updatedAt: nowIso }
        : {
            messageId: msg.id,
            leadId: msg.lead_id,
            campaignId: msg.campaign_id,
            business: lead?.business ?? lead?.email ?? "Prospect",
            leadEmail: lead?.email ?? null,
            kind: msg.kind,
            step: msg.step,
            originalSubject: msg.subject ?? "",
            originalBody: msg.body ?? "",
            rewrittenSubject: msg.subject ?? "",
            rewrittenBody: msg.body ?? "",
            subjectOptions: [],
            status: "pending",
            analysis: null,
            check: null,
            versions: [
              {
                versionId: "v_orig",
                createdAt: msg.created_at || nowIso,
                source: "original",
                subject: msg.subject ?? "",
                body: msg.body ?? "",
                status: "pending",
              },
            ],
            kbGapsNoted: kb.gaps.map((g) => g.label),
            updatedAt: nowIso,
          };
    }

    // Merge onto the freshest workspace so a concurrently running job for a
    // different selection does not lose its items to this save.
    const freshWs = (await store.loadWorkspace(input.ownerId)) ?? currentWs;
    const mergedItems = { ...freshWs.itemsByMessageId };
    for (const msgId of targetIds) {
      if (nextItems[msgId]) mergedItems[msgId] = nextItems[msgId];
    }
    const updatedWs: EmailRewriteWorkspaceState = {
      ...freshWs,
      activeJobId: job.id,
      lastScope: input.scope,
      pausedForQuota: false,
      pausedMessage: null,
      kbSectionsUsed: kb.sectionsUsed,
      kbGaps: kb.gaps,
      itemsByMessageId: mergedItems,
      updatedAt: nowIso,
    };
    await store.saveWorkspace(input.ownerId, updatedWs);
    return { job, workspace: updatedWs, targetIds, reused: false };
  }

  const reusedIds = Array.isArray(job.payload.targetIds)
    ? (job.payload.targetIds as string[])
    : targetIds;
  return { job, workspace: currentWs, targetIds: reusedIds, reused: true };
}

export async function runEmailRewriteJobPipeline(input: {
  ownerId: string;
  jobId: string;
  targetIds: string[];
  instruction?: string;
  continueOrigin?: string;
}): Promise<EmailRewriteWorkspaceState> {
  const startedMs = Date.now();
  const store = getStore();
  const heartbeat = setInterval(() => {
    void touchBackgroundJob(input.ownerId, input.jobId).catch((err) => {
      console.warn(
        "[email-rewrite] job heartbeat write failed",
        err instanceof Error ? err.message : err,
      );
    });
  }, JOB_HEARTBEAT_MS);

  let workspace = (await store.loadWorkspace(input.ownerId)) ?? defaultEmptyWorkspace(input.ownerId);

  try {
    const snap = await store.loadOwnerSnapshot(input.ownerId);
    const kb = extractKnowledgeForRewrite(snap);
    const leadMap = new Map(snap.leads.map((l) => [l.id, l]));
    const msgMap = new Map(snap.messages.map((m) => [m.id, m]));

    // The job's full target set (this call may be one continuation slice of
    // it) drives step keys and the final counts — never the whole workspace.
    const jobRecord = await getBackgroundJobForOwner(input.ownerId, input.jobId);
    const payloadTargetIds = Array.isArray(jobRecord?.payload.targetIds)
      ? (jobRecord.payload.targetIds as string[]).filter(Boolean)
      : [];
    const fullTargetIds = payloadTargetIds.length > 0 ? payloadTargetIds : input.targetIds;
    const stepIndexById = new Map(fullTargetIds.map((id, i) => [id, i] as const));
    // Billing/auth circuit breaker: one wall stops the batch instead of
    // failing every remaining item against a dead provider account.
    const breaker = createAiCircuitBreaker();

    // Merge each item onto the freshest workspace so a concurrent job for a
    // different selection cannot lose its items to this job's saves.
    const saveItem = async (item: EmailRewriteItem): Promise<void> => {
      const fresh = (await store.loadWorkspace(input.ownerId)) ?? workspace;
      workspace = {
        ...fresh,
        kbSectionsUsed: kb.sectionsUsed,
        kbGaps: kb.gaps,
        itemsByMessageId: { ...fresh.itemsByMessageId, [item.messageId]: item },
        updatedAt: new Date().toISOString(),
      };
      await store.saveWorkspace(input.ownerId, workspace);
    };

    for (let idx = 0; idx < input.targetIds.length; idx++) {
      if (breaker.tripped) break;
      const msgId = input.targetIds[idx];
      const existingStatus = workspace.itemsByMessageId[msgId]?.status;
      // Skip emails already completed in an earlier slice
      if (
        existingStatus === "rewritten" ||
        existingStatus === "accepted" ||
        existingStatus === "skipped" ||
        existingStatus === "needs_attention" ||
        existingStatus === "held_by_gatekeeper"
      ) {
        continue;
      }

      // Serverless safety handoff: leave plenty of time for the next item to
      // finish or hit its own deadline before the 60s function limit.
      if (input.continueOrigin && Date.now() - startedMs > REWRITE_SLICE_HANDOFF_MS) {
        const remainingIds = input.targetIds.slice(idx);
        const expMs = Date.now() + 120_000;
        const sig = signRewriteContinuationToken(input.ownerId, input.jobId, expMs);
        await touchBackgroundJob(input.ownerId, input.jobId);
        // A handoff that is fired and forgotten can silently drop the rest of the
        // batch (cold start, deploy, blocked self-request). Only yield when the
        // continuation was actually accepted; otherwise keep working here.
        let handedOff = false;
        try {
          const continued = await fetch(
            `${input.continueOrigin.replace(/\/$/, "")}/api/ai/review-rewrite/continue`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                ownerId: input.ownerId,
                jobId: input.jobId,
                targetIds: remainingIds,
                instruction: input.instruction ?? "",
                expMs,
                sig,
              }),
            },
          );
          handedOff = continued.ok;
          if (!continued.ok) {
            console.warn(
              `[email-rewrite] continuation handoff rejected (HTTP ${continued.status}); continuing in this function`,
            );
          }
        } catch (err) {
          handedOff = false;
          console.warn(
            "[email-rewrite] continuation handoff failed; continuing in this function",
            err instanceof Error ? err.message : err,
          );
        }
        if (handedOff) return workspace;
      }

      const stepKey = `msg_${stepIndexById.get(msgId) ?? idx}`;
      const msg = msgMap.get(msgId);
      const lead = msg ? leadMap.get(msg.lead_id) : undefined;

      if (!msg || !lead) {
        const prev = workspace.itemsByMessageId[msgId];
        if (prev) {
          await saveItem({
            ...prev,
            status: "failed",
            statusReason: !msg ? "Original email missing." : "Lead record missing.",
            updatedAt: new Date().toISOString(),
          });
        }
        await advanceBackgroundJobStep(
          input.ownerId,
          input.jobId,
          stepKey,
          "failed",
          !msg ? "Original email missing." : "Lead record missing.",
        );
        continue;
      }

      await advanceBackgroundJobStep(
        input.ownerId,
        input.jobId,
        stepKey,
        "in_progress",
        `Deep researching & rewriting ${idx + 1} of ${input.targetIds.length}: ${lead.business ?? lead.email ?? "Prospect"}`,
      );

      // One item = one isolated unit of work. Transient/provider failures rotate
      // to the next healthy provider automatically and never stop the batch;
      // only a billing/auth wall trips the circuit breaker above.
      let itemFailure: unknown = null;
      let itemSucceeded = false;
      for (let attempt = 1; attempt <= MAX_ITEM_ATTEMPTS; attempt += 1) {
        itemFailure = null;
        try {
          const remainingMs = REWRITE_ITEM_DEADLINE_MS - (Date.now() - startedMs);
          if (remainingMs <= 4_000) throw new RewriteSliceDeadlineError();
          const itemWork = (async () => {
            const verifiedLead = await verifyLeadEmailForRewrite(input.ownerId, lead, msg.to_email ?? lead.email);
            leadMap.set(lead.id, verifiedLead);
            // rewriteAndSelfCheckOneMessage confirms research live and rebuilds
            // stale/thin records once; pre-refreshing here ran the deep audit twice.
            return await rewriteAndSelfCheckOneMessage({
              ownerId: input.ownerId,
              message: msg,
              lead: verifiedLead,
              snap,
              kb,
              existingItem: workspace.itemsByMessageId[msgId],
              instruction: input.instruction,
              deadlineMs: startedMs + REWRITE_ITEM_DEADLINE_MS - 1_500,
              onProgressStep: async (detail) => {
                await advanceBackgroundJobStep(input.ownerId, input.jobId, stepKey, "in_progress", detail);
              },
            });
          })();
          // The abandoned attempt may still settle later; never leave it unhandled.
          itemWork.catch(() => {});
          const rewrittenItem = await withSliceDeadline(itemWork, remainingMs);

          // A rewrite never deletes a lead and never holds an email for the
          // Gatekeeper. An email with no usable address is simply skipped
          // with a quiet label; attention/held outcomes fail their step.
          await saveItem(rewrittenItem);
          const itemOk =
            rewrittenItem.status === "rewritten" ||
            rewrittenItem.status === "accepted" ||
            rewrittenItem.status === "skipped";
          await advanceBackgroundJobStep(
            input.ownerId,
            input.jobId,
            stepKey,
            itemOk ? "done" : "failed",
            rewrittenItem.status === "skipped"
              ? rewrittenItem.statusReason ?? "No email address"
              : itemOk
                ? "Rewritten — Ready"
                : rewrittenItem.statusReason ?? `Rewrite ended as ${rewrittenItem.status}`,
          );
          itemSucceeded = true;
          break;
        } catch (err) {
          itemFailure = err;
          if (isRewriteSliceDeadlineError(err)) break;
          const transient = isQuotaOrRateLimitFailure(err) || isTransientRewriteFailure(err);
          if (attempt < MAX_ITEM_ATTEMPTS && transient) {
            await rewriteSleep(ITEM_RETRY_DELAYS_MS[attempt - 1] ?? 5_000);
            continue;
          }
          break;
        }
      }

      if (!itemSucceeded) {
        const reason = oneLineFailure(itemFailure);
        breaker.recordFailure(itemFailure);
        // system_retry is reserved for failures an automatic retry could
        // fix. Billing/auth and other non-retryable verdicts are plain
        // failures a human must address first.
        const isSys =
          isRewriteSliceDeadlineError(itemFailure) ||
          (!isAiBillingOrAuthFailure(itemFailure) &&
            classifyProcessFailure(itemFailure).retryable !== false &&
            (isQuotaOrRateLimitFailure(itemFailure) || isTransientRewriteFailure(itemFailure)));
        const prev = workspace.itemsByMessageId[msgId];
        if (prev) {
          await saveItem({
            ...prev,
            status: isSys ? "system_retry" : "failed",
            outcome: isSys ? "system_retry" : undefined,
            statusReason: reason,
            updatedAt: new Date().toISOString(),
          });
        }
        // Recorded against this item only — unless the breaker tripped, the
        // next Pending email runs now. The step is failed, never done.
        await advanceBackgroundJobStep(
          input.ownerId,
          input.jobId,
          stepKey,
          "failed",
          isSys ? `System retry: ${reason}` : reason,
        );
      }
    }

    // A slice that already spent most of its time must not also run the
    // finalisation writes: hand off an empty item list to a fresh function.
    if (input.continueOrigin && Date.now() - startedMs > REWRITE_SLICE_HANDOFF_MS) {
      const expMs = Date.now() + 120_000;
      const sig = signRewriteContinuationToken(input.ownerId, input.jobId, expMs);
      let handedOff = false;
      try {
        const continued = await fetch(
          `${input.continueOrigin.replace(/\/$/, "")}/api/ai/review-rewrite/continue`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ownerId: input.ownerId,
              jobId: input.jobId,
              targetIds: [],
              instruction: input.instruction ?? "",
              expMs,
              sig,
              finalize: true,
            }),
          },
        );
        handedOff = continued.ok;
        if (!continued.ok) {
          console.warn(
            `[email-rewrite] finalize handoff rejected (HTTP ${continued.status}); finalizing in this function`,
          );
        }
      } catch (err) {
        handedOff = false;
        console.warn(
          "[email-rewrite] finalize handoff failed; finalizing in this function",
          err instanceof Error ? err.message : err,
        );
      }
      if (handedOff) return workspace;
    }

    // Terminal state and counts come from THIS job's target items only.
    const freshWorkspace = (await store.loadWorkspace(input.ownerId)) ?? workspace;
    const mergedItems = { ...freshWorkspace.itemsByMessageId };
    for (const id of fullTargetIds) {
      if (workspace.itemsByMessageId[id]) mergedItems[id] = workspace.itemsByMessageId[id];
    }
    workspace = { ...freshWorkspace, itemsByMessageId: mergedItems };
    const outcome = deriveRewriteJobOutcome(workspace.itemsByMessageId, fullTargetIds, {
      stoppedReason: breaker.tripped ? breaker.reason : null,
    });

    await advanceBackgroundJobStep(input.ownerId, input.jobId, "cross_patterns", "in_progress");
    const crossLeadSummary = await synthesizeCrossLeadPatterns({
      ownerId: input.ownerId,
      items: fullTargetIds
        .map((id) => workspace.itemsByMessageId[id])
        .filter((item): item is EmailRewriteItem => Boolean(item)),
    });
    await advanceBackgroundJobStep(
      input.ownerId,
      input.jobId,
      "cross_patterns",
      outcome.rewritten + outcome.accepted > 0 ? "done" : "failed",
      outcome.rewritten + outcome.accepted > 0
        ? "Patterns summarized from this job's rewrites"
        : "No rewrites in this job to summarize",
    );

    const ownsActiveSlot = workspace.activeJobId === input.jobId || workspace.activeJobId === null;
    workspace = {
      ...workspace,
      activeJobId: ownsActiveSlot ? null : workspace.activeJobId,
      pausedForQuota: ownsActiveSlot ? breaker.tripped : workspace.pausedForQuota,
      pausedMessage: ownsActiveSlot
        ? breaker.tripped
          ? `AI billing/auth stopped this batch: ${breaker.reason ?? "provider blocked"}. Fix the provider account, then retry the remaining emails.`
          : null
        : workspace.pausedMessage,
      crossLeadSummary,
      updatedAt: new Date().toISOString(),
    };
    await store.saveWorkspace(input.ownerId, workspace);

    await completeBackgroundJob(
      input.ownerId,
      input.jobId,
      { ...outcome },
      {
        status: outcome.status,
        errorMessage: outcome.status === "succeeded" ? null : outcome.summary,
        currentStep: outcome.summary,
      },
    );
    return workspace;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Email rewrite job failed.";
    console.warn("[email-rewrite] rewrite job failed", msg);
    await failBackgroundJob(input.ownerId, input.jobId, msg);
    return workspace;
  } finally {
    clearInterval(heartbeat);
  }
}

export interface OperatorRewriteItemResult {
  messageId: string;
  ok: boolean;
  status?: EmailRewriteItem["status"];
  error?: string;
}

/**
 * Rewrite a few explicitly named emails for the Operator's chunked bulk job.
 *
 * The workspace is saved after EVERY item, so a later failure (or a browser
 * refresh) never loses rewrites that already finished.
 */
export async function rewriteEmailsForOperator(input: {
  ownerId: string;
  messageIds: string[];
  instruction?: string;
  /**
   * Autopilot runs research as its own tick stage. Forcing another deep
   * refresh here (25s) inside the rewrite stage is what blew the tick
   * budget and looped missions at 0 of N.
   */
  skipResearchRefresh?: boolean;
  /** Absolute deadline for the rewrite stage, forwarded to self-check. */
  deadlineMs?: number;
}): Promise<{ items: OperatorRewriteItemResult[]; workspace: EmailRewriteWorkspaceState }> {
  const store = getStore();
  const snap = await store.loadOwnerSnapshot(input.ownerId);
  const kb = extractKnowledgeForRewrite(snap);
  const leadMap = new Map(snap.leads.map((lead) => [lead.id, lead]));
  const messageMap = new Map(snap.messages.map((message) => [message.id, message]));
  let workspace = (await store.loadWorkspace(input.ownerId)) ?? defaultEmptyWorkspace(input.ownerId);
  const items: OperatorRewriteItemResult[] = [];
  const breaker = createAiCircuitBreaker();

  for (const messageId of Array.from(
    new Set(input.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean)),
  )) {
    if (breaker.tripped) {
      items.push({
        messageId,
        ok: false,
        error: `Not attempted: AI billing/auth stopped this batch (${breaker.reason ?? "provider blocked"}). Fix the provider account, then retry.`,
      });
      continue;
    }
    const message = messageMap.get(messageId);
    let lead = message ? leadMap.get(message.lead_id) : undefined;
    if (!message || !lead) {
      items.push({
        messageId,
        ok: false,
        error: !message ? "Original email missing." : "Lead record missing.",
      });
      continue;
    }
    lead = await verifyLeadEmailForRewrite(input.ownerId, lead, message.to_email ?? lead.email);
    leadMap.set(lead.id, lead);
    const blocker = rewriteHumanBlockerReason(lead);
    if (blocker) {
      items.push({ messageId, ok: false, error: blocker });
      continue;
    }

    try {
      const enrichedLead = input.skipResearchRefresh
        ? lead
        : await ensureFreshResearchForDraft(input.ownerId, lead, { forceRefresh: true });
      leadMap.set(lead.id, enrichedLead);
      const rewrittenItem = await rewriteAndSelfCheckOneMessage({
        ownerId: input.ownerId,
        message,
        lead: enrichedLead,
        snap,
        kb,
        existingItem: workspace.itemsByMessageId[messageId],
        instruction: input.instruction,
        deadlineMs: input.deadlineMs,
      });

      const fresh = (await store.loadWorkspace(input.ownerId)) ?? workspace;
      workspace = {
        ...fresh,
        kbSectionsUsed: kb.sectionsUsed,
        kbGaps: kb.gaps,
        itemsByMessageId: { ...fresh.itemsByMessageId, [messageId]: rewrittenItem },
        updatedAt: new Date().toISOString(),
      };
      await store.saveWorkspace(input.ownerId, workspace);
      items.push({
        messageId,
        ok: rewrittenItem.status === "rewritten" || rewrittenItem.status === "accepted",
        status: rewrittenItem.status,
        error: rewrittenItem.statusReason,
      });
    } catch (err) {
      breaker.recordFailure(err);
      items.push({
        messageId,
        ok: false,
        error: err instanceof Error ? err.message : "Rewrite error",
      });
    }
  }

  return { items, workspace };
}

export type RewriteSkipReason =
  | "already_sent_or_scheduled"
  | "missing_email"
  | "missing_copy"
  | "changed_on_server"
  | "failed_protocol"
  | "gatekeeper_blocked"
  | "not_found";

export interface RewriteSkip {
  id: string;
  reason: RewriteSkipReason;
}

export interface RewriteApprovalResult {
  ok: boolean;
  workspace: EmailRewriteWorkspaceState;
  updatedCount: number;
  approvedIds: string[];
  approvedCount: number;
  skippedIds: string[];
  /** Why each row was skipped, so the UI never invents "already sent". */
  skipped: RewriteSkip[];
  updatedMessages: ApprovedRewriteMessage[];
  /** Rows this call genuinely saved (the Studio's removable set). */
  updatedIds: string[];
  /** Verified `sent`/`scheduled`/`sending` rows: untouched AND pruned from Studio. */
  alreadyFinalizedIds: string[];
  /** Unsent rows deliberately left exactly as they were (held, not found…). */
  remainingIds: string[];
  /** One accurate line, safe to show as-is. */
  message: string;
}

export type RewriteActionResult = {
  workspace: EmailRewriteWorkspaceState;
  updatedCount: number;
  ok?: boolean;
  outcome?: RewriteOutcome;
  heldReason?: string;
  approvedIds?: string[];
  approvedCount?: number;
  skippedIds?: string[];
  skipped?: RewriteSkip[];
  updatedMessages?: ApprovedRewriteMessage[];
  updatedIds?: string[];
  alreadyFinalizedIds?: string[];
  remainingIds?: string[];
  message?: string;
};

/** Accurate one-liner for any Studio action that pruned finalized rows. */
function studioPruneNote(count: number): string {
  return count > 0
    ? ` Removed ${count} already-scheduled/sent email${count === 1 ? "" : "s"} from Studio.`
    : "";
}

/** Rows in these states must never be pulled back into the approval queue. */
const NON_APPROVABLE_STATUSES = new Set<Message["status"]>(["sent", "scheduled", "sending", "cancelled", "failed", "bounced", "skipped"]);


/**
 * "Needs attention" / "Sent to Gatekeeper" is reserved for blockers only a
 * human can clear (or copy that failed all auto-fix loops).
 */
export function rewriteHumanBlockerReason(lead: {
  email?: string | null;
  status?: string | null;
  do_not_contact?: boolean | null;
  email_verified?: boolean | null;
  score?: number | null;
  score_reason?: {
    category?: string | null;
    tier?: string | null;
    disqualify_reason?: string | null;
    disqualification_reason?: string | null;
  } | null;
}): string | null {
  // One shared rule with the Studio UI (lib/email-rewrite.ts), mirroring the
  // promote path: disqualified/converted/stopped contacts are blocked here
  // too, so a rewrite is never labelled ready that scheduling will refuse.
  return rewriteContactBlocker(lead);
}

/**
 * Refresh each Studio item's live lead status/score/contact blocker from
 * the owner's leads, so existing queue cards (rewritten before a lead was
 * disqualified, or before this field existed) are labelled honestly.
 * Returns true when anything changed and the workspace should be saved.
 */
export function enrichWorkspaceContactBlockers(
  workspace: EmailRewriteWorkspaceState,
  leads: Array<{
    id: string;
    email?: string | null;
    status?: string | null;
    do_not_contact?: boolean | null;
    email_verified?: boolean | null;
    score?: number | null;
    score_reason?: {
      category?: string | null;
      tier?: string | null;
      disqualify_reason?: string | null;
      disqualification_reason?: string | null;
    } | null;
  }>,
  messages?: Array<{
    id: string;
    gatekeeper_status?: string | null;
    gatekeeper_reason?: string | null;
    gatekeeper_report?: { reasons?: unknown[] } | null;
    last_send_error?: string | null;
  }>,
): boolean {
  const leadById = new Map(leads.map((lead) => [lead.id, lead] as const));
  const messageById = new Map((messages ?? []).map((m) => [m.id, m] as const));
  let changed = false;
  for (const [id, item] of Object.entries(workspace.itemsByMessageId)) {
    const lead = leadById.get(item.leadId);
    const contactBlocker = lead ? rewriteContactBlocker(lead) : "Missing prospect record";
    const leadStatus = lead?.status ?? null;
    const leadScore = typeof lead?.score === "number" ? lead.score : null;
    const leadEmail = lead?.email ?? item.leadEmail;
    const msg = messageById.get(id);
    const gatekeeperStatus = msg ? msg.gatekeeper_status ?? null : item.gatekeeperStatus ?? null;
    const reportReason =
      msg && Array.isArray(msg.gatekeeper_report?.reasons) && typeof msg.gatekeeper_report.reasons[0] === "string"
        ? msg.gatekeeper_report.reasons[0]
        : null;
    const gatekeeperReason = msg
      ? msg.gatekeeper_reason ?? reportReason ?? msg.last_send_error ?? null
      : item.gatekeeperReason ?? null;
    if (
      item.contactBlocker !== contactBlocker ||
      item.leadStatus !== leadStatus ||
      item.leadScore !== leadScore ||
      item.leadEmail !== leadEmail ||
      item.gatekeeperStatus !== gatekeeperStatus ||
      item.gatekeeperReason !== gatekeeperReason
    ) {
      workspace.itemsByMessageId[id] = {
        ...item,
        contactBlocker,
        leadStatus,
        leadScore,
        leadEmail,
        gatekeeperStatus,
        gatekeeperReason,
      };
      changed = true;
    }
  }
  return changed;
}

/**
 * Save the Studio's latest rewrite AND approve it, in one verified pass.
 *
 * This is the only path Studio's Approve / Approve All use. Accepting a rewrite
 * used to write subject/body and stop there, so the row stayed `pending_approval`
 * and the review page's Approved tab (which filters `status === "approved"`)
 * never showed it. Each write now returns its row via `.select("id, status")`;
 * a row that comes back without `approved` is reported as skipped, never counted.
 */
export async function approveRewrittenMessages(input: {
  ownerId: string;
  messageIds?: string[];
  edits?: Array<{ messageId: string; subject?: string; body?: string }>;
  /**
   * Keep the approved cards in the Studio workspace. Only the Gatekeeper-schedule
   * path uses this: held emails must stay visible with their one-click fix.
   */
  keepWorkspaceItems?: boolean;
  /**
   * Ids whose copy was already repaired and verified in the database. Their
   * saved row wins over the Studio's staged rewrite, so an Apply Fix is never
   * overwritten by the stale pre-fix text (the old fix → hold loop).
   */
  preferSavedCopy?: string[];
}): Promise<RewriteApprovalResult> {
  const store = getStore();
  const [snap, wsRaw] = await Promise.all([
    store.loadOwnerSnapshot(input.ownerId),
    store.loadWorkspace(input.ownerId),
  ]);
  const workspace = wsRaw ?? defaultEmptyWorkspace(input.ownerId);
  const nowIso = new Date().toISOString();
  const editsById = new Map((input.edits ?? []).map((e) => [e.messageId, e] as const));
  const preferSavedCopy = new Set(input.preferSavedCopy ?? []);

  const explicitIds = (input.messageIds ?? []).map((id) => id.trim()).filter(Boolean);
  if (input.messageIds !== undefined && explicitIds.length === 0) {
    throw new Error("Select at least one rewritten email to approve.");
  }
  const targetIds = explicitIds.length
    ? Array.from(new Set(explicitIds))
    : Object.entries(workspace.itemsByMessageId)
        .filter(([, item]) => item.status === "rewritten")
        .map(([id]) => id);

  const nextItems = { ...workspace.itemsByMessageId };
  const approvedIds: string[] = [];
  const alreadyFinalizedIds: string[] = [];
  const skippedIds: string[] = [];
  const skipped: RewriteSkip[] = [];
  const updatedMessages: ApprovedRewriteMessage[] = [];
  const skip = (id: string, reason: RewriteSkipReason) => {
    skippedIds.push(id);
    skipped.push({ id, reason });
  };

  for (const id of targetIds) {
    const ownedMsg = snap.messages.find((m) => m.id === id);
    const item = nextItems[id];
    const edit = editsById.get(id);
    if (!ownedMsg || (!item && !edit)) {
      skip(id, "not_found");
      continue;
    }
    if (NON_APPROVABLE_STATUSES.has(ownedMsg.status) || ownedMsg.sent_at) {
      // Verified final in the database: never written, and never left behind in
      // the Studio either — the user cannot act on it any more.
      skip(id, "already_sent_or_scheduled");
      alreadyFinalizedIds.push(id);
      delete nextItems[id];
      continue;
    }
    // Only a human blocker (missing/invalid address, suppressed contact) stops
    // approval. Always verify/recover an invalid/guessed/bounced address first.
    let lead = snap.leads.find((l) => l.id === ownedMsg.lead_id);
    if (lead) {
      lead = await verifyLeadEmailForRewrite(input.ownerId, lead, ownedMsg.to_email ?? lead.email);
    }
    if (lead && rewriteHumanBlockerReason(lead)) {
      skip(id, "missing_email");
      continue;
    }

    const savedFirst = preferSavedCopy.has(id);
    let subject = stripUnresolvedPlaceholders(
      (savedFirst
        ? ownedMsg.subject ?? ""
        : edit?.subject ?? item?.rewrittenSubject ?? ownedMsg.subject ?? ""
      ).trim(),
    );
    let body = stripUnresolvedPlaceholders(
      (savedFirst
        ? ownedMsg.body ?? ""
        : edit?.body ?? item?.rewrittenBody ?? ownedMsg.body ?? ""
      ).trim(),
    );
    if (!subject || !body) {
      skip(id, "missing_copy");
      continue;
    }

    // A Gatekeeper-held or blocked email can never be approved with the same
    // copy. Editing the copy re-runs the deterministic protocol below; a
    // blocked email must be corrected and re-evaluated through the Gatekeeper
    // fix route (apply-fix) before it can be approved.
    const copyChanged = subject !== (ownedMsg.subject ?? "") || body !== (ownedMsg.body ?? "");
    if (!subject.trim() || !body.trim()) {
      skip(id, "missing_copy");
      continue;
    }
    // Blocked copy that has not changed can never be approved; any changed
    // or unchecked copy is saved as a draft and re-checked below.
    if (
      (ownedMsg.gatekeeper_status === "blocked" || ownedMsg.gatekeeper_status === "held") &&
      !copyChanged
    ) {
      skip(id, "gatekeeper_blocked");
      continue;
    }

    // Stage 1-5 on the exact copy about to become "approved". Nothing is
    // approved on the strength of a rewrite from an earlier turn.
    const approval = runProtocol({
      message: { id, subject, body, kind: ownedMsg.kind, status: ownedMsg.status },
      lead: (lead ?? null) as unknown as ProtocolLead,
      senderName: snap.settings.sender_name,
      senderCompany: snap.settings.sender_company,
      senderRole: snap.settings.sender_role,
      intent: "approve",
      explicitIds: explicitIds.length > 0 ? explicitIds : [id],
    });
    if (approval.subject) subject = approval.subject;
    if (approval.body) body = approval.body;
    if (!approval.passed) {
      // The protocol may have deterministically normalised the copy (for
      // example a polluted greeting). Approve only when the exact normalised
      // copy passes the same protocol again.
      const recheck = runProtocol({
        message: { id, subject, body, kind: ownedMsg.kind, status: ownedMsg.status },
        lead: (lead ?? null) as unknown as ProtocolLead,
        senderName: snap.settings.sender_name,
        senderCompany: snap.settings.sender_company,
        senderRole: snap.settings.sender_role,
        intent: "approve",
        explicitIds: explicitIds.length > 0 ? explicitIds : [id],
      });
      if (!recheck.passed) {
        skip(id, "failed_protocol");
        continue;
      }
      if (recheck.subject) subject = recheck.subject;
      if (recheck.body) body = recheck.body;
    }

    // Save the exact copy first as awaiting-approval. A rewrite voids any
    // previous verdict/approval until the Gatekeeper passes this copy.
    const alreadyPassedUnchanged = !copyChanged && ownedMsg.gatekeeper_status === "passed";
    const saved = await store.updateMessageFields(input.ownerId, id, {
      subject,
      body,
      angle: item?.analysis?.chosenPattern.framework ?? ownedMsg.angle,
      rationale: item?.analysis?.chosenPattern.overallReason ?? ownedMsg.rationale,
      status: "pending_approval",
      approved_at: null,
      ...(alreadyPassedUnchanged ? {} : { gatekeeper_status: "pending" as const }),
    });
    if (!saved || (saved.subject != null && saved.subject !== subject) || (saved.body != null && saved.body !== body)) {
      skip(id, "changed_on_server");
      continue;
    }
    if (!alreadyPassedUnchanged) {
      const deps = studioScheduleDeps ?? defaultStudioScheduleDeps();
      let inspected: { passed: string[]; held: Array<{ id: string; reasons: string[] }> };
      try {
        inspected = await deps.inspect({ ownerId: input.ownerId, messageIds: [id] });
      } catch (err) {
        skip(id, "gatekeeper_blocked");
        if (item) {
          nextItems[id] = {
            ...item,
            rewrittenSubject: subject,
            rewrittenBody: body,
            status: "rewritten",
            statusReason: `Gatekeeper check could not run: ${err instanceof Error ? err.message : "unknown error"}. The rewrite is saved awaiting approval.`,
            updatedAt: nowIso,
          };
        }
        continue;
      }
      if (!inspected.passed.includes(id)) {
        skip(id, "gatekeeper_blocked");
        if (item) {
          nextItems[id] = {
            ...item,
            rewrittenSubject: subject,
            rewrittenBody: body,
            status: "rewritten",
            statusReason:
              inspected.held.find((entry) => entry.id === id)?.reasons[0] ??
              "Held by the Gatekeeper — fix the flagged issue and check again.",
            updatedAt: nowIso,
          };
        }
        continue;
      }
    }
    const row = await store.updateMessageFields(input.ownerId, id, {
      subject,
      body,
      status: "approved",
      approved_at: nowIso,
      gatekeeper_status: "passed",
    });

    if (!row || row.status !== "approved") {
      // The database kept something else (already sent, or a different owner).
      skip(id, "changed_on_server");
      continue;
    }

    approvedIds.push(row.id);
    if (item?.rewriteProof) await persistRewriteProof(input.ownerId, id, item.rewriteProof);
    updatedMessages.push({
      id: row.id,
      // Exactly what the database returned, never what we hoped it stored.
      subject: row.subject ?? subject,
      body: row.body ?? body,
      status: "approved",
      approved_at: row.approved_at ?? nowIso,
    });
    // Approved emails leave the Studio immediately: the user must never keep
    // looking at a card that is already in the Approved tab.
    if (!input.keepWorkspaceItems) delete nextItems[id];
  }

  const nextWorkspace: EmailRewriteWorkspaceState = {
    ...workspace,
    itemsByMessageId: nextItems,
    updatedAt: nowIso,
  };
  await store.saveWorkspace(input.ownerId, nextWorkspace);

  return {
    ok: approvedIds.length > 0,
    workspace: nextWorkspace,
    updatedCount: approvedIds.length,
    approvedIds,
    approvedCount: approvedIds.length,
    skippedIds,
    skipped,
    updatedMessages,
    updatedIds: approvedIds,
    alreadyFinalizedIds,
    remainingIds: skippedIds.filter((id) => !alreadyFinalizedIds.includes(id)),
    message: `${approvedIds.length > 0 ? `Saved ${approvedIds.length} email${approvedIds.length === 1 ? "" : "s"} to Approved.` : "No eligible rewrite was saved."}${studioPruneNote(alreadyFinalizedIds.length)}`,
  };
}

export async function applyRewriteItemAction(input: {
  ownerId: string;
  action:
    | "accept"
    | "accept_all_passed"
    | "approve"
    | "approve_all"
    | "edit"
    | "reject"
    | "regenerate"
    | "restore_version"
    | "hold"
    | "remove"
    | "dismiss";
  messageId?: string;
  messageIds?: string[];
  subject?: string;
  body?: string;
  instruction?: string;
  versionId?: string;
  reason?: string;
}): Promise<RewriteActionResult> {
  if (input.action === "approve" || input.action === "approve_all") {
    const messageId = (input.messageId ?? "").trim();
    if (input.action === "approve" && !messageId) throw new Error("messageId is required.");
    // An explicit id list is mandatory for a bulk approval: an empty scope can
    // never mean "approve everything" (Stage 5).
    const scopedIds = input.action === "approve" ? [messageId] : scopeIds(input.messageIds, "approve");
    return approveRewrittenMessages({
      ownerId: input.ownerId,
      messageIds: scopedIds,
      edits:
        input.action === "approve"
          ? [{ messageId, subject: input.subject, body: input.body }]
          : undefined,
    });
  }

  const store = getStore();
  const [snap, wsRaw] = await Promise.all([
    store.loadOwnerSnapshot(input.ownerId),
    store.loadWorkspace(input.ownerId),
  ]);
  const workspace = wsRaw ?? defaultEmptyWorkspace(input.ownerId);
  const nowIso = new Date().toISOString();
  let updatedCount = 0;
  const alreadyFinalizedIds: string[] = [];

  // Studio-only removal: the working queue forgets these cards; no email row is
  // ever deleted or changed, so /review and Supabase keep every message.
  if (input.action === "remove") {
    const ids = Array.from(
      new Set(
        [...(input.messageIds ?? []), input.messageId ?? ""]
          .map((id) => String(id ?? "").trim())
          .filter(Boolean),
      ),
    );
    if (ids.length === 0) {
      throw new Error("Select at least one email to remove from the Studio.");
    }
    const nextItems = { ...workspace.itemsByMessageId };
    const removedIds = ids.filter((id) => Boolean(nextItems[id]));
    for (const id of removedIds) delete nextItems[id];
    const nextWs: EmailRewriteWorkspaceState = {
      ...workspace,
      itemsByMessageId: nextItems,
      updatedAt: nowIso,
    };
    await store.saveWorkspace(input.ownerId, nextWs);
    return {
      workspace: nextWs,
      updatedCount: removedIds.length,
      ok: removedIds.length > 0,
      updatedIds: removedIds,
      alreadyFinalizedIds: [],
      remainingIds: ids.filter((id) => !removedIds.includes(id)),
      message:
        removedIds.length > 0
          ? `Removed ${removedIds.length} email${removedIds.length === 1 ? "" : "s"} from Studio. The emails themselves were not changed.`
          : "Those emails were already out of the Studio.",
    };
  }

  if (input.action === "accept_all_passed") {
    const nextItems = { ...workspace.itemsByMessageId };
    for (const [id, item] of Object.entries(nextItems)) {
      if (item.status !== "rewritten" || item.check?.passed !== true) continue;
      // Strict owner check: verify message belongs to active ownerId snapshot
      const ownedMsg = snap.messages.find((m) => m.id === id);
      if (!ownedMsg) continue;
      if (NON_APPROVABLE_STATUSES.has(ownedMsg.status) || ownedMsg.sent_at) {
        delete nextItems[id];
        alreadyFinalizedIds.push(id);
        continue;
      }
      const rationale = item.analysis?.chosenPattern.overallReason ?? ownedMsg.rationale;
      await store.updateMessageFields(input.ownerId, id, {
        subject: item.rewrittenSubject,
        body: item.rewrittenBody,
        angle: item.analysis?.chosenPattern.framework ?? ownedMsg.angle,
        rationale,
        status: "pending_approval",
        approved_at: null,
        gatekeeper_status: "pending",
      });
      nextItems[id] = { ...item, status: "accepted", acceptedAt: nowIso, updatedAt: nowIso };
      updatedCount += 1;
    }
    const nextWs: EmailRewriteWorkspaceState = { ...workspace, itemsByMessageId: nextItems, updatedAt: nowIso };
    await store.saveWorkspace(input.ownerId, nextWs);
    return {
      workspace: nextWs,
      updatedCount,
      ok: updatedCount > 0,
      updatedIds: [],
      alreadyFinalizedIds,
      remainingIds: [],
      message: `${updatedCount} draft${updatedCount === 1 ? "" : "s"} saved.${studioPruneNote(alreadyFinalizedIds.length)}`,
    };
  }

  const msgId = (input.messageId ?? "").trim();
  if (!msgId) throw new Error("messageId is required.");
  const ownedMsg = snap.messages.find((m) => m.id === msgId);
  if (!ownedMsg) throw new Error("Email not found for your account.");
  const item = workspace.itemsByMessageId[msgId];
  if (!item && input.action !== "regenerate") {
    throw new Error("No AI rewrite entry found for this email yet.");
  }

  if (input.action === "hold" && item) {
    const reason = (input.reason ?? item.statusReason ?? "Rewrite failed Gatekeeper verification.").trim();
    const checkedAt = new Date().toISOString();
    const report = {
      checkedAt,
      passed: false,
      score: 0,
      checks: [],
      reasons: [reason],
      fixable: "auto_fixable" as const,
    };
    if (supabaseServer) {
      const { data: heldRow, error } = await supabaseServer
        .from("messages")
        .update({
          gatekeeper_status: "held",
          gatekeeper_score: 0,
          gatekeeper_report: report,
          gatekeeper_checked_at: checkedAt,
          last_send_error: reason,
          updated_at: checkedAt,
        } as never)
        .eq("owner_id", input.ownerId)
        .eq("id", msgId)
        .select("id, gatekeeper_status")
        .maybeSingle();
      if (error) throw new Error(`Could not move rewrite to Gatekeeper: ${error.message}`);
      const confirmedHeld = heldRow as { id?: unknown; gatekeeper_status?: unknown } | null;
      if (!confirmedHeld?.id || confirmedHeld.gatekeeper_status !== "held") {
        throw new Error("Could not move rewrite to Gatekeeper: the message was not confirmed as held.");
      }
    }
    workspace.itemsByMessageId[msgId] = {
      ...item,
      status: "needs_attention",
      statusReason: reason,
      updatedAt: checkedAt,
    };
    workspace.updatedAt = checkedAt;
    await store.saveWorkspace(input.ownerId, workspace);
    return { workspace, updatedCount: 1, ok: true, updatedIds: [msgId], message: "Moved to Gatekeeper." };
  }

  if (input.action === "accept" && item) {
    if (NON_APPROVABLE_STATUSES.has(ownedMsg.status) || ownedMsg.sent_at) {
      // Save Draft must never write over a row the database already finalized;
      // the card leaves the Studio so it cannot be clicked again.
      delete workspace.itemsByMessageId[msgId];
      workspace.updatedAt = nowIso;
      await store.saveWorkspace(input.ownerId, workspace);
      return {
        workspace,
        updatedCount: 0,
        ok: false,
        updatedIds: [],
        alreadyFinalizedIds: [msgId],
        remainingIds: [],
        message: "That email is already sent or scheduled, so it was left untouched and removed from Studio.",
      };
    }
    const lead = snap.leads.find((l) => l.id === ownedMsg.lead_id);
    const blocker = lead ? rewriteHumanBlockerReason(lead) : "Missing email address";
    if (blocker) {
      throw new Error(`${blocker}. Fix the prospect record before saving this draft.`);
    }
    const subj = stripUnresolvedPlaceholders((input.subject ?? item.rewrittenSubject).trim());
    const body = stripUnresolvedPlaceholders((input.body ?? item.rewrittenBody).trim());
    await store.updateMessageFields(input.ownerId, msgId, {
      subject: subj,
      body,
      angle: item.analysis?.chosenPattern.framework ?? ownedMsg.angle,
      rationale: item.analysis?.chosenPattern.overallReason ?? ownedMsg.rationale,
      status: "pending_approval",
      approved_at: null,
      gatekeeper_status: "pending",
    });
    if (item.rewriteProof) await persistRewriteProof(input.ownerId, msgId, item.rewriteProof);
    workspace.itemsByMessageId[msgId] = {
      ...item,
      rewrittenSubject: subj,
      rewrittenBody: body,
      status: "accepted",
      acceptedAt: nowIso,
      updatedAt: nowIso,
    };
    updatedCount = 1;
  } else if (input.action === "edit" && item) {
    const lead = snap.leads.find((l) => l.id === ownedMsg.lead_id);
    const nextSubj = stripUnresolvedPlaceholders((input.subject ?? item.rewrittenSubject).trim());
    const nextBody = stripUnresolvedPlaceholders((input.body ?? item.rewrittenBody).trim());
    const det = runDeterministicRewriteAudit({
      subject: nextSubj,
      body: nextBody,
      kind: ownedMsg.kind,
      leadBusiness: lead?.business ?? item.business,
      leadContactName: lead?.contact_name ?? null,
      senderName: snap.settings.sender_name || snap.userContext.variables.USER_NAME || "",
      senderCompany: snap.settings.sender_company || snap.userContext.variables.USER_COMPANY || "",
    });
    const editBlocker = lead ? rewriteHumanBlockerReason(lead) : "Missing email address";
    const nextStatus: EmailRewriteItem["status"] = editBlocker ? "needs_attention" : "rewritten";
    const vEntry: RewriteVersionEntry = {
      versionId: `v_${Date.now().toString(36)}_edit`,
      createdAt: nowIso,
      source: "manual_edit",
      subject: nextSubj,
      body: nextBody,
      status: nextStatus,
      checkIssues: det.passed ? undefined : det.issues,
    };
    workspace.itemsByMessageId[msgId] = {
      ...item,
      rewrittenSubject: nextSubj,
      rewrittenBody: nextBody,
      status: nextStatus,
      statusReason: editBlocker ?? undefined,
      check: {
        passed: det.passed,
        attempts: item.check?.attempts ?? 1,
        issues: det.issues,
        criteria: {
          kbGroundedOnly: item.check?.criteria.kbGroundedOnly ?? true,
          matchesBrandVoice: item.check?.criteria.matchesBrandVoice ?? true,
          noPlaceholdersOrWrongNames: det.noPlaceholdersOrWrongNames,
          clearCtaAndLengthFit: det.clearCtaAndLengthFit,
          compliancePresent: det.compliancePresent,
        },
      },
      versions: [...item.versions, vEntry].slice(-25),
      updatedAt: nowIso,
    };
    updatedCount = 1;
  } else if (input.action === "dismiss" && item) {
    // Skip/close only: removes the card from the current Rewrite view without
    // touching the email, its status or its version history.
    delete workspace.itemsByMessageId[msgId];
    updatedCount = 1;
  } else if (input.action === "reject" && item) {
    // Reject NEVER touches `messages` — keeps original untouched!
    workspace.itemsByMessageId[msgId] = {
      ...item,
      status: "rejected",
      rejectedAt: nowIso,
      updatedAt: nowIso,
    };
    updatedCount = 1;
  } else if (input.action === "restore_version" && item) {
    const chosen = item.versions.find((v) => v.versionId === input.versionId);
    if (!chosen) throw new Error("Version not found.");
    if (chosen.source === "original") {
      await store.updateMessageFields(input.ownerId, msgId, {
        subject: chosen.subject,
        body: chosen.body,
        status: "pending_approval",
        approved_at: null,
        gatekeeper_status: "pending",
      });
      workspace.itemsByMessageId[msgId] = {
        ...item,
        rewrittenSubject: chosen.subject,
        rewrittenBody: chosen.body,
        status: "rejected",
        updatedAt: nowIso,
      };
    } else {
      const lead = snap.leads.find((l) => l.id === ownedMsg.lead_id);
      const restoreBlocker = lead ? rewriteHumanBlockerReason(lead) : "Missing email address";
      workspace.itemsByMessageId[msgId] = {
        ...item,
        rewrittenSubject: chosen.subject,
        rewrittenBody: chosen.body,
        status: restoreBlocker ? "needs_attention" : "rewritten",
        statusReason: restoreBlocker ?? undefined,
        updatedAt: nowIso,
      };
    }
    updatedCount = 1;
  } else if (input.action === "regenerate") {
    const rawLead = snap.leads.find((l) => l.id === ownedMsg.lead_id);
    if (!rawLead) throw new Error("Lead record not found.");
    const kb = extractKnowledgeForRewrite(snap);

    // 1. Verify / recover recipient email first (fast-path for valid @gmail.com & MX-valid addresses).
    const verifiedLead = await verifyLeadEmailForRewrite(
      input.ownerId,
      rawLead,
      ownedMsg.to_email ?? rawLead.email,
    );
    const contactBlocker = rewriteHumanBlockerReason(verifiedLead);
    if (contactBlocker) {
      // No address, opted out or bounced: skip this one quietly. The lead and
      // the email are left exactly as they are, and the batch carries on.
      const skippedItem: EmailRewriteItem = {
        ...(item ?? {
          messageId: ownedMsg.id,
          leadId: ownedMsg.lead_id,
          campaignId: ownedMsg.campaign_id,
          business: verifiedLead.business ?? verifiedLead.email ?? "Prospect",
          leadEmail: verifiedLead.email ?? null,
          kind: ownedMsg.kind,
          step: ownedMsg.step,
          originalSubject: ownedMsg.subject ?? "",
          originalBody: ownedMsg.body ?? "",
          rewrittenSubject: ownedMsg.subject ?? "",
          rewrittenBody: ownedMsg.body ?? "",
          subjectOptions: [],
          analysis: null,
          check: null,
          versions: [
            {
              versionId: "v_orig",
              createdAt: ownedMsg.created_at || nowIso,
              source: "original",
              subject: ownedMsg.subject ?? "",
              body: ownedMsg.body ?? "",
              status: "skipped",
            },
          ],
          kbGapsNoted: kb.gaps.map((g) => g.label),
        }),
        leadEmail: verifiedLead.email ?? null,
        status: "skipped",
        outcome: "skipped",
        statusReason: contactBlocker,
        updatedAt: nowIso,
      };
      workspace.itemsByMessageId[msgId] = skippedItem;
      workspace.kbSectionsUsed = kb.sectionsUsed;
      workspace.kbGaps = kb.gaps;
      workspace.updatedAt = nowIso;
      await store.saveWorkspace(input.ownerId, workspace);
      return {
        workspace,
        updatedCount: 1,
        ok: true,
        outcome: "skipped",
        heldReason: contactBlocker,
        message: `Skipped: ${contactBlocker}`,
      };
    }

    // 2. Rewrite + deterministic $0 repairs. Gatekeeper runs later, on Schedule.
    const updatedItem = await rewriteAndSelfCheckOneMessage({
      ownerId: input.ownerId,
      message: ownedMsg,
      lead: verifiedLead,
      snap,
      kb,
      existingItem: item,
      instruction: input.instruction,
      maxRepairLoops: 3,
    });

    workspace.itemsByMessageId[msgId] = updatedItem;
    workspace.kbSectionsUsed = kb.sectionsUsed;
    workspace.kbGaps = kb.gaps;
    workspace.updatedAt = nowIso;
    await store.saveWorkspace(input.ownerId, workspace);
    return {
      workspace,
      updatedCount: 1,
      ok: true,
      outcome:
        updatedItem.status === "skipped"
          ? "skipped"
          : updatedItem.status === "needs_attention" || updatedItem.status === "held_by_gatekeeper"
            ? "held_by_gatekeeper"
            : "ready",
      ...(updatedItem.status === "skipped"
        ? { heldReason: updatedItem.statusReason }
        : updatedItem.status === "needs_attention"
          ? { heldReason: updatedItem.check?.issues?.[0] }
          : {}),
    };
  }

  workspace.updatedAt = nowIso;
  await store.saveWorkspace(input.ownerId, workspace);
  return { workspace, updatedCount };
}

/**
 * Put explicit emails into the Studio queue without rewriting them yet.
 *
 * The Studio then drives them one at a time. A finished draft is never reset to
 * `pending`, so reopening an existing queue cannot throw away or re-buy work.
 */
export interface StudioEnqueueResult {
  workspace: EmailRewriteWorkspaceState;
  /** Only the ids that genuinely need a rewrite now. */
  targetIds: string[];
}

export async function enqueueRewriteItems(input: {
  ownerId: string;
  messageIds: string[];
}): Promise<StudioEnqueueResult> {
  const ids = Array.from(
    new Set((input.messageIds ?? []).map((id) => String(id ?? "").trim()).filter(Boolean)),
  );
  if (ids.length === 0) {
    const err = new Error("Select at least one email to rewrite.") as Error & { status?: number };
    err.status = 400;
    throw err;
  }

  const store = getStore();
  const snap = await store.loadOwnerSnapshot(input.ownerId);
  const kb = extractKnowledgeForRewrite(snap);
  const workspace = (await store.loadWorkspace(input.ownerId)) ?? defaultEmptyWorkspace(input.ownerId);
  const nextItems = { ...workspace.itemsByMessageId };
  const nowIso = new Date().toISOString();
  const targetIds: string[] = [];

  for (const msgId of ids) {
    const msg = snap.messages.find((m) => m.id === msgId);
    if (!msg) continue;
    // Sent/scheduled rows can never be pulled back into a rewrite queue.
    if (NON_APPROVABLE_STATUSES.has(msg.status) || msg.sent_at) continue;
    const lead = snap.leads.find((l) => l.id === msg.lead_id);
    const prev = nextItems[msgId];
    if (prev && (prev.status === "rewritten" || prev.status === "accepted")) {
      // Reopening the queue shows the finished draft instead of rewriting it again.
      continue;
    }
    nextItems[msgId] = prev
      ? { ...prev, status: "pending", statusReason: undefined, updatedAt: nowIso }
      : {
          messageId: msg.id,
          leadId: msg.lead_id,
          campaignId: msg.campaign_id,
          business: lead?.business ?? lead?.email ?? "Prospect",
          leadEmail: lead?.email ?? null,
          kind: msg.kind,
          step: msg.step,
          originalSubject: msg.subject ?? "",
          originalBody: msg.body ?? "",
          rewrittenSubject: msg.subject ?? "",
          rewrittenBody: msg.body ?? "",
          subjectOptions: [],
          status: "pending",
          analysis: null,
          check: null,
          versions: [
            {
              versionId: "v_orig",
              createdAt: msg.created_at || nowIso,
              source: "original",
              subject: msg.subject ?? "",
              body: msg.body ?? "",
              status: "pending",
            },
          ],
          kbGapsNoted: kb.gaps.map((g) => g.label),
          updatedAt: nowIso,
        };
    targetIds.push(msgId);
  }

  const nextWorkspace: EmailRewriteWorkspaceState = {
    ...workspace,
    lastScope: "selected",
    pausedForQuota: false,
    pausedMessage: null,
    kbSectionsUsed: kb.sectionsUsed,
    kbGaps: kb.gaps,
    itemsByMessageId: nextItems,
    updatedAt: nowIso,
  };
  await store.saveWorkspace(input.ownerId, nextWorkspace);
  return { workspace: nextWorkspace, targetIds };
}

export interface StudioScheduledMessage extends ApprovedRewriteMessage {
  scheduled_for?: string | null;
  schedule_timezone?: string | null;
}

export interface StudioScheduleResult {
  ok: boolean;
  workspace: EmailRewriteWorkspaceState;
  approvedIds: string[];
  approvedCount: number;
  scheduledIds: string[];
  scheduled: Array<{
    id: string;
    scheduledFor: string | null;
    timeZone: string | null;
    reason: string | null;
  }>;
  /** Gatekeeper said no: saved + approved, deliberately NOT scheduled. */
  held: Array<{ id: string; reasons: string[] }>;
  /** Approved but not inspected yet (time budget): schedule again to finish. */
  uncheckedIds: string[];
  skipped: RewriteSkip[];
  skippedIds: string[];
  updatedMessages: StudioScheduledMessage[];
  info: string;
  /** Rows that moved on to the scheduler in this call. */
  updatedIds: string[];
  /** Verified `sent`/`scheduled`/`sending` rows, untouched and pruned from Studio. */
  alreadyFinalizedIds: string[];
  /** Unsent rows still sitting in Studio (held, unchecked, not eligible). */
  remainingIds: string[];
  message: string;
}

interface StudioScheduleDeps {
  inspect: (input: {
    ownerId: string;
    messageIds: string[];
  }) => Promise<{ passed: string[]; held: Array<{ id: string; reasons: string[] }> }>;
  /** Already-verified copy: Layer 1 + hash, never a second LLM verdict. */
  verifyTrusted?: (input: {
    ownerId: string;
    hashes: Record<string, string>;
  }) => Promise<{ passed: string[]; held: Array<{ id: string; reasons: string[] }> }>;
  schedule: (input: { ownerId: string; messageIds: string[] }) => Promise<{ scheduled: number; info: string }>;
  readScheduled: (
    ownerId: string,
    ids: string[],
  ) => Promise<
    Array<{ id: string; scheduled_for: string | null; schedule_timezone: string | null; schedule_reason: string | null }>
  >;
}

let studioScheduleDeps: StudioScheduleDeps | null = null;

export function __configureStudioScheduleDepsForTests(deps: StudioScheduleDeps | null): void {
  studioScheduleDeps = deps;
}

/** At most 4 per inspection chunk: fast enough for any free provider tier. */
const GATEKEEPER_CHUNK_SIZE = 4;
/** Leaves room inside the route's 60s budget to persist what passed. */
const GATEKEEPER_TIME_BUDGET_MS = 40_000;

function defaultStudioScheduleDeps(): StudioScheduleDeps {
  return {
    inspect: async ({ ownerId, messageIds }) => {
      const result = await inspectGatekeeperBatch({ ownerId, messageIds, intent: "schedule" });
      return {
        passed: result.passed.map((entry) => entry.messageId),
        held: [...result.held, ...result.blocked].map((entry) => ({
          id: entry.messageId,
          reasons:
            entry.report.reasons.length > 0
              ? entry.report.reasons
              : ["The Gatekeeper held this email."],
        })),
      };
    },
    verifyTrusted: async ({ ownerId, hashes }) => {
      const result = await verifyTrustedCopy({ ownerId, hashes });
      return { passed: result.passed, held: result.held };
    },
    schedule: async ({ ownerId, messageIds }) => {
      const plan = await scheduleEmailsForBestWindows(ownerId, {
        messageIds,
        statuses: ["approved"],
      });
      return { scheduled: plan.scheduled, info: plan.info };
    },
    readScheduled: async (ownerId, ids) => {
      if (!supabaseServer || ids.length === 0) return [];
      const { data } = await supabaseServer
        .from("messages")
        .select("id, status, scheduled_for, schedule_timezone, schedule_reason")
        .eq("owner_id", ownerId)
        .in("id", ids);
      return ((data ?? []) as Record<string, unknown>[])
        .filter((row) => row.status === "scheduled")
        .map((row) => ({
        id: String(row.id ?? ""),
        scheduled_for: row.scheduled_for ? String(row.scheduled_for) : null,
        schedule_timezone: row.schedule_timezone ? String(row.schedule_timezone) : null,
        schedule_reason: row.schedule_reason ? String(row.schedule_reason) : null,
      }));
    },
  };
}

/**
 * Studio's Schedule action: save the rewrite, Gatekeeper-check it, and only then
 * put it in the prospect's prime window via the shared scheduler plan.
 *
 * Approval and scheduling are separate writes on purpose: a held email ends up
 * `approved` (never `scheduled`) and stays in the Studio with its reason.
 */
export async function scheduleStudioRewrites(input: {
  ownerId: string;
  messageIds: string[];
  /** sha256 of copy that `apply-fix` already verified, so it is not re-judged. */
  trustedHashes?: Record<string, string>;
}): Promise<StudioScheduleResult> {
  const ids = Array.from(
    new Set((input.messageIds ?? []).map((id) => String(id ?? "").trim()).filter(Boolean)),
  );
  if (ids.length === 0) {
    const err = new Error("Select at least one rewritten email to schedule.") as Error & {
      status?: number;
    };
    err.status = 400;
    throw err;
  }

  const repairedIds = Object.keys(input.trustedHashes ?? {});
  const approval = await approveRewrittenMessages({
    ownerId: input.ownerId,
    messageIds: ids,
    keepWorkspaceItems: true,
    preferSavedCopy: repairedIds,
  });

  const deps = studioScheduleDeps ?? defaultStudioScheduleDeps();
  // approveRewrittenMessages already ran the Gatekeeper on the exact saved
  // copy and only approved passes, so approved ids are the passed ids. No
  // second subjective inspection, and held/unchecked rows are never approved
  // first and sorted out later.
  const passedIds: string[] = [...approval.approvedIds];
  const held: Array<{ id: string; reasons: string[] }> = approval.skipped
    .filter((entry) => entry.reason === "gatekeeper_blocked")
    .map((entry) => ({
      id: entry.id,
      reasons: [
        approval.workspace.itemsByMessageId[entry.id]?.statusReason ??
          "Held by the Gatekeeper — fix the flagged issue and check again.",
      ],
    }));
  const uncheckedIds: string[] = [];

  const alreadyFinalizedIds = approval.alreadyFinalizedIds ?? [];
  const skippedForInspection = approval.skippedIds.filter(
    (id) => !alreadyFinalizedIds.includes(id) && !held.some((entry) => entry.id === id),
  );
  if (skippedForInspection.length > 0) {
    const inspected = await deps.inspect({
      ownerId: input.ownerId,
      messageIds: skippedForInspection,
    });
    held.push(...inspected.held);
    for (const id of inspected.passed) {
      const skip = approval.skipped.find((entry) => entry.id === id);
      held.push({
        id,
        reasons: [
          skip?.reason === "failed_protocol"
            ? "The protocol needs a cleaner draft before this can be approved."
            : "This one could not be approved yet.",
        ],
      });
    }
    // Anything inspection neither passed nor held is explained, not dropped.
    for (const id of skippedForInspection) {
      if (!held.some((entry) => entry.id === id)) {
        held.push({ id, reasons: ["This email could not be approved yet."] });
      }
    }
  }

  let planInfo = "";
  if (passedIds.length > 0) {
    const plan = await deps.schedule({ ownerId: input.ownerId, messageIds: passedIds });
    planInfo = plan.info;
  }

  const scheduledRows = await deps.readScheduled(input.ownerId, passedIds);
  const scheduledById = new Map(scheduledRows.map((row) => [row.id, row] as const));
  const scheduledIds = passedIds.filter((id) => scheduledById.has(id));

  // Scheduled cards leave the Studio; held ones stay, with the exact reason.
  const nextItems = { ...approval.workspace.itemsByMessageId };
  for (const id of scheduledIds) delete nextItems[id];
  const nowIso = new Date().toISOString();
  for (const entry of held) {
    const item = nextItems[entry.id];
    if (!item) continue;
    nextItems[entry.id] = {
      ...item,
      status: "rewritten",
      statusReason: entry.reasons[0] ?? "Held by the Gatekeeper.",
      updatedAt: nowIso,
    };
  }
  for (const id of uncheckedIds) {
    const item = nextItems[id];
    if (!item) continue;
    nextItems[id] = {
      ...item,
      status: "rewritten",
      statusReason: "Not checked yet — schedule again to finish the Gatekeeper check.",
      updatedAt: nowIso,
    };
  }

  const workspace: EmailRewriteWorkspaceState = {
    ...approval.workspace,
    itemsByMessageId: nextItems,
    updatedAt: nowIso,
  };
  await getStore().saveWorkspace(input.ownerId, workspace);

  const updatedMessages: StudioScheduledMessage[] = approval.updatedMessages.map((row) => {
    const scheduledRow = scheduledById.get(row.id);
    if (!scheduledIds.includes(row.id)) return row;
    return {
      ...row,
      status: "scheduled",
      scheduled_for: scheduledRow?.scheduled_for ?? null,
      schedule_timezone: scheduledRow?.schedule_timezone ?? null,
    };
  });

  const scheduled: StudioScheduleResult["scheduled"] = scheduledIds.map((id) => {
    const row = scheduledById.get(id);
    return {
      id,
      scheduledFor: row?.scheduled_for ?? null,
      timeZone: row?.schedule_timezone ?? null,
      reason: row?.schedule_reason ?? null,
    };
  });

  const infoParts: string[] = [];
  if (scheduledIds.length > 0) {
    infoParts.push(`${scheduledIds.length} scheduled`);
  }
  if (held.length > 0) infoParts.push(`${held.length} held by the Gatekeeper`);
  if (uncheckedIds.length > 0) infoParts.push(`${uncheckedIds.length} left to check`);

  const remainingIds = ids.filter(
    (id) => !scheduledIds.includes(id) && !alreadyFinalizedIds.includes(id),
  );

  return {
    ok: scheduledIds.length > 0,
    workspace,
    approvedIds: approval.approvedIds,
    approvedCount: approval.approvedCount,
    scheduledIds,
    scheduled,
    held,
    uncheckedIds,
    skipped: approval.skipped,
    skippedIds: approval.skippedIds,
    updatedMessages,
    info: infoParts.length > 0 ? infoParts.join(" · ") : planInfo || "Nothing was scheduled.",
    updatedIds: scheduledIds,
    alreadyFinalizedIds,
    remainingIds,
    message: `${scheduledIds.length > 0 ? `Scheduled ${scheduledIds.length} email${scheduledIds.length === 1 ? "" : "s"}.` : infoParts.length > 0 ? `Nothing was scheduled · ${infoParts.join(" · ")}.` : "Nothing was scheduled."}${studioPruneNote(alreadyFinalizedIds.length)}`,
  };
}

/** Badge count for the direct Studio entry: one row read, no full snapshot. */
export async function getRewriteWorkspaceCount(ownerId: string): Promise<{
  count: number;
  pending: number;
  rewritten: number;
}> {
  const workspace = await getStore().loadWorkspace(ownerId);
  const items = Object.values(workspace?.itemsByMessageId ?? {});
  return {
    count: items.length,
    pending: items.filter((item) => item.status === "pending").length,
    rewritten: items.filter((item) => item.status === "rewritten" || item.status === "accepted").length,
  };
}

export async function getRewriteJobAndWorkspace(input: {
  ownerId: string;
  jobId?: string;
}): Promise<{ job: BackgroundJobRecord | null; workspace: EmailRewriteWorkspaceState }> {
  const store = getStore();
  const [wsRaw, rawJob] = await Promise.all([
    store.loadWorkspace(input.ownerId),
    input.jobId
      ? getBackgroundJobForOwner(input.ownerId, input.jobId)
      : getLatestBackgroundJobForOwner(input.ownerId, "email_review_rewrite"),
  ]);
  const job = rawJob ? await failStalledBackgroundJob(input.ownerId, rawJob, REWRITE_JOB_STALL_MS) : null;
  const workspace = wsRaw ?? defaultEmptyWorkspace(input.ownerId);

  // Opening the Studio cross-checks every queued card against its live DB
  // status. Rows the database finalized elsewhere (sent from /review, sended by
  // a worker, scheduled in another tab) leave the queue; unsent rows stay put.
  const queuedIds = Object.keys(workspace.itemsByMessageId);
  let changed = false;
  let liveMessageRows: Array<{
    id: string;
    gatekeeper_status?: string | null;
    gatekeeper_reason?: string | null;
  }> = [];
  if (queuedIds.length > 0) {
    const statusById = new Map<string, Message["status"]>();
    const sentAtById = new Map<string, boolean>();
    if (store.loadMessageStatuses) {
      const rows = await store.loadMessageStatuses(input.ownerId, queuedIds);
      liveMessageRows = rows;
      for (const row of rows) {
        statusById.set(row.id, row.status);
        sentAtById.set(row.id, Boolean(row.sent_at));
      }
    } else {
      const snap = await store.loadOwnerSnapshot(input.ownerId);
      const queued = new Set(queuedIds);
      liveMessageRows = snap.messages;
      for (const msg of snap.messages) {
        if (!queued.has(msg.id)) continue;
        statusById.set(msg.id, msg.status);
        sentAtById.set(msg.id, Boolean(msg.sent_at));
      }
    }
    for (const id of queuedIds) {
      const status = statusById.get(id);
      if (!status && !sentAtById.get(id)) continue;
      if ((status && NON_APPROVABLE_STATUSES.has(status)) || sentAtById.get(id)) {
        delete workspace.itemsByMessageId[id];
        changed = true;
      }
    }
  }

  // Clean up legacy rows: "Needs attention" used to be set for fixable copy
  // nits. Items explicitly routed to Gatekeeper have status "held_by_gatekeeper"
  // and remain held until reviewed in Held by Gatekeeper.
  const attentionIds = Object.entries(workspace.itemsByMessageId)
    .filter(([, item]) => item.status === "needs_attention")
    .map(([id]) => id);
  // Legacy needs_attention items with copy become Ready again only when no
  // contact blocker exists. held_by_gatekeeper items are NEVER flipped to
  // ready here: a held verdict (e.g. unverified recipient) must not be
  // contradicted by a Studio "Ready to approve" label.
  if (attentionIds.length > 0) {
    const snap = await store.loadOwnerSnapshot(input.ownerId);
    const leadById = new Map(snap.leads.map((l) => [l.id, l] as const));
    for (const id of attentionIds) {
      const item = workspace.itemsByMessageId[id];
      if (!item) continue;
      const lead = leadById.get(item.leadId);
      const blocker = lead ? rewriteHumanBlockerReason(lead) : "Missing email address";
      const gatekeeperHeld =
        item.gatekeeperStatus === "held" || item.gatekeeperStatus === "blocked";
      const preflightFailed = item.check?.passed === false;
      if (blocker || gatekeeperHeld || preflightFailed) {
        const reason =
          blocker ?? item.gatekeeperReason ?? item.check?.issues?.[0] ?? "Held by the Gatekeeper";
        if (item.statusReason !== reason) {
          workspace.itemsByMessageId[id] = { ...item, statusReason: reason };
          changed = true;
        }
      } else {
        workspace.itemsByMessageId[id] = { ...item, status: "rewritten", statusReason: undefined };
        changed = true;
      }
    }
  }
  // Refresh live lead status/blockers so a card rewritten before its lead
  // was disqualified (or before blockers were stored) is never shown ready.
  const queuedItems = Object.values(workspace.itemsByMessageId);
  if (queuedItems.length > 0) {
    const leadIds = Array.from(new Set(queuedItems.map((item) => item.leadId).filter(Boolean)));
    const leads = store.loadLeadBlockers
      ? await store.loadLeadBlockers(input.ownerId, leadIds)
      : (await store.loadOwnerSnapshot(input.ownerId)).leads;
    if (enrichWorkspaceContactBlockers(workspace, leads, liveMessageRows)) changed = true;
  }
  if (changed) await store.saveWorkspace(input.ownerId, workspace);

  return { job, workspace };
}
