"use client";

import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  invalidateDataCache,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
  db,
  handleDataError,
  OperationType,
} from "./db-client";
import { bulkApprovalSummaryText, type BulkApprovalResult, type BulkApproveScope } from "./approval";
export type { BulkApprovalResult, BulkApproveScope } from "./approval";

import {
  extractEmailsFromRow,
  isNameLabel,
  mapHeaders,
  normalizeEmail,
  normalizeWebsite,
  pickBusinessName,
  type LeadField,
} from "./columns";
import { randomId } from "./crypto";
import { bestSendTimeInsight, evaluateSendTiming } from "./send-timing";
import { buildFollowupBoard } from "./followups";
import { sanitizeId, stripUnresolvedPlaceholders, clampReqStr, clampStr, computeAnalyticsMetrics, computeDashboardStats, defaultCampaignConfig, findFollowupCandidatesFromData, getLocalSendParts, isNonBounceReply } from "./outreach-utils";
import {
  INTERNAL_KNOWLEDGE_CATEGORY_PREFIXES,
  MAX_LIST_LIMIT,
  listColumns,
} from "./data-write";
import { classifySendFailure, mergeDiagnosisIntoGatekeeperReport } from "./send-failure";
import { authedGet, authedPost } from "./client";
import { VERIFY_CHUNK_SIZE, chunkEmails, importGateDecision } from "./email-verification/tool";
import {
  EMPTY_GROWTH_PROFILE,
  type ExecutedCampaignBlueprint,
  type GrowthAdvisorReport,
  type GrowthProfile,
} from "./growth-advisor";
import {
  DEFAULT_ONBOARDING_ANSWERS,
  compileSectionsToMasterMarkdown,
  prefillAnswersFromUser,
  type KnowledgeVersion,
  type OnboardingState,
  type StructuredKnowledgeBase,
} from "./onboarding";
import type { AppUser } from "./auth";
import {
  DEFAULT_SETTINGS,
  type AuditLog,
  type Campaign,
  type CampaignConfig,
  type EmailOpen,
  type KnowledgeEntry,
  type KnowledgeSource,
  type Lead,
  type LeadStatus,
  type Message,
  type QualificationResult,
  type Reply,
  type ResearchResult,
  type SendLog,
  type Settings,
  type Suppression,
} from "./types";

function tsToIso(value: unknown, fallback = new Date().toISOString()): string {
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (typeof value === "string" && value) return value;
  if (value && typeof value === "object" && "toDate" in value && typeof (value as { toDate: () => Date }).toDate === "function") {
    return (value as { toDate: () => Date }).toDate().toISOString();
  }
  return fallback;
}

/**
 * Campaign references are stored verbatim. They used to be run through
 * `sanitizeId`, which prefixes the value ("camp_camp_…"), so the prospect was
 * written to a campaign id that does not exist and never appeared in Campaigns.
 */
export function campaignRef(raw: string | null | undefined): string | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new Error("That campaign reference is not valid. Reload Campaigns and try again.");
  }
  return value;
}

/** A bulk approval without explicit message ids is a 400, never a mass update. */
export class BulkApproveError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "BulkApproveError";
  }
}

/**
 * Exact ids a bulk approve may touch: only the requested ids, only rows that
 * still await approval, and only rows inside the requested campaign.
 * Missing or empty `ids` throws instead of falling through to "every row".
 */
export function resolveBulkApproveIds(
  rows: (Pick<Message, "id" | "status" | "campaign_id"> & {
    kind?: Message["kind"];
    step?: number | null;
    parent_message_id?: string | null;
  })[],
  ids: string[] | null | undefined,
  campaignId?: string | null,
): string[] {
  const requested = (ids ?? []).map((id) => String(id).trim()).filter(Boolean);
  if (requested.length === 0) {
    throw new BulkApproveError("Select at least one email to approve.");
  }
  const wanted = new Set(requested);
  return rows
    .filter(
      (m) =>
        m.kind !== "followup" &&
        m.kind !== "reply" &&
        !m.parent_message_id &&
        (m.step === undefined || m.step === null || Number(m.step) <= 1),
    )
    .filter((m) => m.status === "pending_approval")
    .filter((m) => wanted.has(m.id))
    .filter((m) => !campaignId || m.campaign_id === campaignId)
    .map((m) => m.id);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeCampaignConfig(raw: Partial<CampaignConfig> | undefined, settings: Settings): CampaignConfig {
  const def = defaultCampaignConfig(settings);
  const src = raw ?? {};
  return {
    services: Array.isArray(src.services)
      ? src.services.map((s) => String(s).trim().slice(0, 120)).filter(Boolean).slice(0, 20)
      : def.services,
    target_industry: clampReqStr(src.target_industry, 160, def.target_industry),
    objective: clampReqStr(src.objective, 500, def.objective),
    tone: clampReqStr(src.tone, 200, def.tone),
    min_score: clampInt(src.min_score, 0, 100, def.min_score),
    lead_count: clampInt(src.lead_count, 1, 200, def.lead_count),
    send_limit: clampInt(src.send_limit, 1, 500, def.send_limit),
    interval_seconds: clampInt(src.interval_seconds, 30, 900, def.interval_seconds),
    followup_days:
      Array.isArray(src.followup_days) && src.followup_days.length
        ? src.followup_days.map((d) => clampInt(d, 1, 60, 4)).slice(0, 10)
        : def.followup_days,
    // HARD LAW: nothing may move an email to Approved without an explicit
    // user action. Older campaigns can still carry these flags, so they are
    // forced off on every read and write and can never auto-approve again.
    auto_approve_initial: false,
    auto_approve_followups: false,
    require_approval: src.require_approval === undefined ? def.require_approval : Boolean(src.require_approval),
    identity: src.identity === "personal" ? "personal" : "company",
    extra_instructions: clampReqStr(src.extra_instructions, 2000, ""),
    ...(src.summary ? { summary: clampReqStr(src.summary, 2000, "") } : {}),
    ...(Array.isArray(src.warnings) && src.warnings.length
      ? { warnings: src.warnings.map((w) => String(w).slice(0, 300)).slice(0, 20) }
      : {}),
  };
}

export function normalizeSettingsPayload(uid: string, input: Partial<Settings>, base: Settings = DEFAULT_SETTINGS) {
  const s = { ...base, ...input };
  return {
    ownerId: uid,
    sender_name: clampReqStr(s.sender_name, 160, ""),
    sender_role: clampReqStr(s.sender_role, 160, ""),
    sender_company: clampReqStr(s.sender_company, 200, ""),
    sender_email: clampReqStr(s.sender_email, 320, ""),
    signature: clampReqStr(s.signature, 2000, ""),
    email_footer: clampStr(s.email_footer, 4000) ?? "",
    email_template: clampReqStr(s.email_template, 40, DEFAULT_SETTINGS.email_template) || DEFAULT_SETTINGS.email_template,
    daily_limit: clampInt(s.daily_limit, 1, 500, DEFAULT_SETTINGS.daily_limit),
    campaign_limit: clampInt(s.campaign_limit, 1, 500, DEFAULT_SETTINGS.campaign_limit),
    interval_seconds: clampInt(s.interval_seconds, 30, 900, DEFAULT_SETTINGS.interval_seconds),
    send_window_start: clampInt(s.send_window_start, 0, 23, DEFAULT_SETTINGS.send_window_start),
    send_window_end: clampInt(s.send_window_end, 1, 24, DEFAULT_SETTINGS.send_window_end),
    send_days: clampReqStr(s.send_days, 32, DEFAULT_SETTINGS.send_days),
    timezone_offset: clampInt(s.timezone_offset, -720, 840, DEFAULT_SETTINGS.timezone_offset),
    followup_days: clampInt(s.followup_days, 1, 30, DEFAULT_SETTINGS.followup_days),
    min_score: clampInt(s.min_score, 0, 100, DEFAULT_SETTINGS.min_score),
    unsubscribe_email: clampReqStr(s.unsubscribe_email, 320, ""),
    physical_address: clampReqStr(s.physical_address, 400, ""),
    model: clampReqStr(s.model, 200, DEFAULT_SETTINGS.model) || DEFAULT_SETTINGS.model,
    ai_provider: clampReqStr(s.ai_provider, 40, DEFAULT_SETTINGS.ai_provider) || DEFAULT_SETTINGS.ai_provider,
    ai_api_key: clampStr(s.ai_api_key, 512) ?? "",
    ai_base_url: clampStr(s.ai_base_url, 400) ?? "",
    ai_verified_at: clampStr(s.ai_verified_at, 64) ?? "",
    ai_key_hint: clampStr(s.ai_key_hint, 40) ?? "",
    ai_providers: clampStr(s.ai_providers, 20_000) ?? "",
    ui_prefs: clampStr(s.ui_prefs, 500) ?? "",
    include_opt_out_footer: s.include_opt_out_footer === true,
  };
}


// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export function toSettings(data: Record<string, unknown>): Settings {
  return {
      sender_name: String(data.sender_name ?? ""),
      sender_role: String(data.sender_role ?? ""),
      sender_company: String(data.sender_company ?? ""),
      sender_email: String(data.sender_email ?? ""),
      signature: String(data.signature ?? ""),
      email_footer: String(data.email_footer ?? ""),
      email_template: String(data.email_template ?? DEFAULT_SETTINGS.email_template),
      daily_limit: clampInt(data.daily_limit, 1, 500, DEFAULT_SETTINGS.daily_limit),
      campaign_limit: clampInt(data.campaign_limit, 1, 500, DEFAULT_SETTINGS.campaign_limit),
      interval_seconds: clampInt(data.interval_seconds, 30, 900, DEFAULT_SETTINGS.interval_seconds),
      send_window_start: clampInt(data.send_window_start, 0, 23, DEFAULT_SETTINGS.send_window_start),
      send_window_end: clampInt(data.send_window_end, 1, 24, DEFAULT_SETTINGS.send_window_end),
      send_days: String(data.send_days ?? DEFAULT_SETTINGS.send_days),
      timezone_offset: clampInt(data.timezone_offset, -720, 840, DEFAULT_SETTINGS.timezone_offset),
      followup_days: clampInt(data.followup_days, 1, 30, DEFAULT_SETTINGS.followup_days),
      min_score: clampInt(data.min_score, 0, 100, DEFAULT_SETTINGS.min_score),
      unsubscribe_email: String(data.unsubscribe_email ?? ""),
      physical_address: String(data.physical_address ?? ""),
      model: String(data.model ?? DEFAULT_SETTINGS.model),
      ai_provider: String(data.ai_provider ?? DEFAULT_SETTINGS.ai_provider),
      ai_api_key: String(data.ai_api_key ?? ""),
      ai_base_url: String(data.ai_base_url ?? ""),
      ai_verified_at: String(data.ai_verified_at ?? ""),
      ai_key_hint: String(data.ai_key_hint ?? ""),
      ai_providers: String(data.ai_providers ?? ""),
      ui_prefs: String(data.ui_prefs ?? ""),
      include_opt_out_footer: data.include_opt_out_footer === undefined || data.include_opt_out_footer === null ? DEFAULT_SETTINGS.include_opt_out_footer : data.include_opt_out_footer === true,
    };
}

export async function getSettings(uid: string): Promise<Settings> {
  void uid;
  const { fetchSettingsDocument } = await import("./supabase");
  const remote = await fetchSettingsDocument();
  if (!remote.ok) {
    // Never fall back to defaults: an unreadable settings row used to look
    // exactly like a missing AI key and silently reset the whole profile.
    throw new Error(remote.message);
  }
  return remote.settings
    ? toSettings(remote.settings as unknown as Record<string, unknown>)
    : { ...DEFAULT_SETTINGS };
}

export async function saveSettings(uid: string, patch: Partial<Settings>): Promise<Settings> {
  const current = await getSettings(uid);
  const payload = normalizeSettingsPayload(uid, patch, current);
  const { saveSettingsDocument } = await import("./supabase");
  const remote = await saveSettingsDocument(payload);
  if (!remote.ok) throw new Error(remote.message);
  if (!remote.settings) {
    throw new Error("Settings were not saved: the server returned no stored settings to confirm.");
  }
  const saved = toSettings(remote.settings as unknown as Record<string, unknown>);
  // Honest success: never report "saved" when a stored value differs from
  // what was requested (the opt-out toggle silently reverted this way).
  // Secret fields are excluded: the API masks/blanks them by design.
  const mismatched = settingsSaveMismatches(payload, saved);
  if (mismatched.length > 0) {
    throw new Error(
      `Settings were not saved: ${mismatched.join(", ")} did not persist. Please try again.`,
    );
  }
  return saved;
}

/** Fields whose stored value differs from the requested payload. */
export function settingsSaveMismatches(
  requested: Record<string, unknown>,
  saved: Settings,
): string[] {
  const secretFields = new Set(["ai_api_key", "ai_providers", "ai_key_hint"]);
  return Object.entries(requested)
    .filter(([key, value]) => {
      if (key === "ownerId" || secretFields.has(key)) return false;
      // Empty ai_verified_at means "leave untouched" at the API boundary.
      if (key === "ai_verified_at" && value === "") return false;
      const stored = (saved as unknown as Record<string, unknown>)[key];
      return stored !== value;
    })
    .map(([key]) => key);
}

// ---------------------------------------------------------------------------
// Knowledge & Sources
// ---------------------------------------------------------------------------

const KNOWLEDGE_BUNDLE_TTL_MS = 60_000;
const knowledgeBundleCache = new Map<
  string,
  {
    at: number;
    value: { master: string; entries: KnowledgeEntry[]; sources: KnowledgeSource[] };
  }
>();
const pendingKnowledgeBundles = new Map<
  string,
  Promise<{ master: string; entries: KnowledgeEntry[]; sources: KnowledgeSource[] }>
>();

export function invalidateKnowledgeBundleCache(uid?: string): void {
  if (uid) {
    knowledgeBundleCache.delete(uid);
    pendingKnowledgeBundles.delete(uid);
  } else {
    knowledgeBundleCache.clear();
    pendingKnowledgeBundles.clear();
  }
}

export async function getKnowledgeBundle(
  uid: string,
  options?: { force?: boolean },
): Promise<{
  master: string;
  entries: KnowledgeEntry[];
  sources: KnowledgeSource[];
}> {
  const cached = knowledgeBundleCache.get(uid);
  if (!options?.force && cached && Date.now() - cached.at < KNOWLEDGE_BUNDLE_TTL_MS) {
    return cached.value;
  }
  const inflight = pendingKnowledgeBundles.get(uid);
  if (!options?.force && inflight) {
    return inflight;
  }

  const runner = (async () => {
    const kPath = `users/${uid}/knowledge`;
    const sPath = `users/${uid}/knowledgeSources`;
    let kSnap;
    let sSnap;
    try {
      kSnap = await getDocs(query(collection(db, kPath), where("ownerId", "==", uid)), {
        excludeCategoryPrefixes: INTERNAL_KNOWLEDGE_CATEGORY_PREFIXES,
        force: options?.force,
      });
    } catch (err) {
      handleDataError(err, OperationType.LIST, kPath);
    }
    try {
      sSnap = await getDocs(query(collection(db, sPath), where("ownerId", "==", uid)), {
        force: options?.force,
      });
    } catch (err) {
      handleDataError(err, OperationType.LIST, sPath);
    }

    let master = "";
    const entries: KnowledgeEntry[] = [];
    for (const d of kSnap.docs) {
      const data = d.data();
      const category = String(data.category ?? "custom");
      if (
        category.startsWith("growth_advisor_") ||
        category.startsWith("system_") ||
        d.id.startsWith("system_") ||
        d.id.startsWith("growth_advisor_")
      ) {
        continue;
      }
      if (d.id === "master" || d.id === `master_${uid}` || data.is_master === true || category === "master") {
        const text = String(data.content ?? "");
        if (text.trim() || !master) {
          master = text;
        }
      } else {
        entries.push({
          id: d.id,
          ownerId: String(data.ownerId ?? uid),
          category,
          title: String(data.title ?? ""),
          content: String(data.content ?? ""),
          sort: Number(data.sort ?? 50),
          is_master: Boolean(data.is_master),
          created_at: tsToIso(data.createdAt),
          updated_at: tsToIso(data.updatedAt),
        });
      }
    }
    entries.sort((a, b) => a.sort - b.sort || a.title.localeCompare(b.title));

    const sources: KnowledgeSource[] = sSnap.docs
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          ownerId: String(data.ownerId ?? uid),
          label: String(data.label ?? ""),
          kind: (data.kind as KnowledgeSource["kind"]) ?? "url",
          url: data.url ? String(data.url) : null,
          content: data.content ? String(data.content) : null,
          created_at: tsToIso(data.createdAt),
          updated_at: tsToIso(data.updatedAt),
        };
      })
      .sort((a, b) => b.created_at.localeCompare(a.created_at));

    const value = { master, entries, sources };
    knowledgeBundleCache.set(uid, { at: Date.now(), value });
    return value;
  })().finally(() => {
    pendingKnowledgeBundles.delete(uid);
  });

  pendingKnowledgeBundles.set(uid, runner);
  return runner;
}

export async function saveMasterKnowledge(uid: string, content: string): Promise<void> {
  const path = `users/${uid}/knowledge`;
  try {
    const trimmed = String(content ?? "").slice(0, 700_000);
    const snap = await getDocs(query(collection(db, path), where("ownerId", "==", uid)), {
      columns: ["id", "category", "is_master"],
    });
    const masterDocs = snap.docs.filter(
      (d) => d.id === "master" || d.id === `master_${uid}` || d.data().is_master === true || d.data().category === "master",
    );

    if (masterDocs.length > 0) {
      for (const d of masterDocs) {
        await updateDoc(d.ref, {
          category: "master",
          title: "Master knowledge",
          content: trimmed,
          sort: 0,
          is_master: true,
          updatedAt: serverTimestamp(),
        });
      }
      invalidateKnowledgeBundleCache(uid);
      return;
    }

    // The master row id is unique across owners, so a new workspace gets its own.
    await setDoc(doc(db, "users", uid, "knowledge", `master_${uid}`), {
      ownerId: uid,
      category: "master",
      title: "Master knowledge",
      content: trimmed,
      sort: 0,
      is_master: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    invalidateKnowledgeBundleCache(uid);
  } catch (err) {
    handleDataError(err, OperationType.WRITE, path);
  }
}

export async function upsertKnowledgeEntry(
  uid: string,
  input: { id?: string; title: string; content: string; category?: string; sort?: number },
): Promise<string> {
  const id = input.id ? sanitizeId(input.id, "k") : randomId("k");
  const path = `users/${uid}/knowledge/${id}`;
  const ref = doc(db, "users", uid, "knowledge", id);
  try {
    const snap = await getDoc(ref);
    const title = clampReqStr(input.title, 200, "Untitled");
    const content = clampReqStr(input.content, 700_000, "");
    const category = clampReqStr(input.category, 64, "custom");
    const sort = clampInt(input.sort, 0, 10000, 50);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        category,
        title,
        content,
        sort,
        is_master: false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, { category, title, content, sort, updatedAt: serverTimestamp() });
    }
    invalidateKnowledgeBundleCache(uid);
    return id;
  } catch (err) {
    handleDataError(err, OperationType.WRITE, path);
  }
}

export async function deleteKnowledgeEntry(uid: string, id: string): Promise<void> {
  if (id === "master") return;
  const path = `users/${uid}/knowledge/${id}`;
  try {
    await deleteDoc(doc(db, "users", uid, "knowledge", id));
    invalidateKnowledgeBundleCache(uid);
  } catch (err) {
    handleDataError(err, OperationType.DELETE, path);
  }
}

export async function addKnowledgeSource(
  uid: string,
  input: { label: string; kind: KnowledgeSource["kind"]; url?: string | null; content?: string | null },
): Promise<string> {
  const id = randomId("src");
  const path = `users/${uid}/knowledgeSources/${id}`;
  try {
    await setDoc(doc(db, "users", uid, "knowledgeSources", id), {
      ownerId: uid,
      label: clampReqStr(input.label, 200, "Reference source"),
      kind: input.kind,
      url: clampStr(input.url, 1000),
      content: clampStr(input.content, 700_000),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    invalidateKnowledgeBundleCache(uid);
    return id;
  } catch (err) {
    handleDataError(err, OperationType.CREATE, path);
  }
}

export async function deleteKnowledgeSource(uid: string, id: string): Promise<void> {
  const path = `users/${uid}/knowledgeSources/${id}`;
  try {
    await deleteDoc(doc(db, "users", uid, "knowledgeSources", id));
    invalidateKnowledgeBundleCache(uid);
  } catch (err) {
    handleDataError(err, OperationType.DELETE, path);
  }
}

export function formatKnowledgeDigest(
  bundle: { master: string; entries: KnowledgeEntry[]; sources: KnowledgeSource[] },
  fetchedUrlText: Record<string, string> = {},
  maxChars = 60_000,
): string {
  let out = "";
  const push = (block: string) => {
    if (!block.trim()) return;
    if (out.length + block.length > maxChars) {
      out += block.slice(0, Math.max(0, maxChars - out.length));
      return;
    }
    out += block + "\n\n";
  };

  if (bundle.master.trim()) push(`# MASTER KNOWLEDGE (authoritative)\n${bundle.master.trim()}`);
  if (bundle.sources.length) {
    const blocks: string[] = [];
    for (const source of bundle.sources.slice(0, 12)) {
      const body = fetchedUrlText[source.id] ?? source.content ?? "";
      blocks.push(`## Source: ${source.label}${source.url ? ` (${source.url})` : ""}\n${body.slice(0, 20_000)}`);
    }
    push(`# REFERENCE SOURCES\n${blocks.join("\n\n")}`);
  }
  for (const entry of bundle.entries.slice(0, 40)) {
    push(`## ${entry.title}\n${entry.content.trim()}`);
  }
  return out.trim();
}

// ---------------------------------------------------------------------------
// Audit & Lead Events
// ---------------------------------------------------------------------------

export async function writeAuditLog(
  uid: string,
  action: string,
  entity: string,
  entityId: string,
  detail?: Record<string, unknown>,
): Promise<void> {
  const id = randomId("aud");
  const path = `users/${uid}/auditLogs/${id}`;
  try {
    await setDoc(doc(db, "users", uid, "auditLogs", id), {
      ownerId: uid,
      action: clampReqStr(action, 120, "event"),
      entity: clampReqStr(entity, 80, "workspace"),
      entity_id: clampReqStr(entityId, 128, "root"),
      detail: detail ?? null,
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleDataError(err, OperationType.CREATE, path);
  }
}

export async function writeLeadEvent(
  uid: string,
  leadId: string,
  action: string,
  detail?: Record<string, unknown>,
): Promise<void> {
  const id = randomId("evt");
  const path = `users/${uid}/leadEvents/${id}`;
  try {
    await setDoc(doc(db, "users", uid, "leadEvents", id), {
      ownerId: uid,
      lead_id: leadId,
      action: clampReqStr(action, 80, "event"),
      detail: detail ?? null,
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleDataError(err, OperationType.CREATE, path);
  }
}

export async function listAuditLogs(uid: string): Promise<AuditLog[]> {
  const path = `users/${uid}/auditLogs`;
  try {
    // Only the newest 40 rows are ever shown. Reading the whole audit table
    // (and slicing in the browser) was a pure waste of Supabase disk IO.
    const snap = await getDocs(query(collection(db, path), where("ownerId", "==", uid)), {
      columns: ["id", "action", "entity", "entity_id", "detail", "created_at"],
      order: "created_at.desc",
      limit: 40,
    });
    return snap.docs
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          action: String(data.action ?? ""),
          entity: String(data.entity ?? ""),
          entity_id: String(data.entity_id ?? ""),
          detail: (data.detail as Record<string, unknown> | null) ?? null,
          created_at: tsToIso(data.createdAt),
        };
      })
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  } catch (err) {
    handleDataError(err, OperationType.LIST, path);
  }
}

export async function clearRecentActivity(
  _uid: string,
  range: "all" | "7d" | "30d" = "all",
): Promise<void> {
  await authedPost<{ ok: boolean }>("/api/activity/clear", { range });
}

// ---------------------------------------------------------------------------
// Campaigns
// ---------------------------------------------------------------------------

function mapCampaign(id: string, data: Record<string, unknown>): Campaign {
  return {
    id,
    ownerId: String(data.ownerId ?? ""),
    name: String(data.name ?? ""),
    instruction: data.instruction ? String(data.instruction) : null,
    config: normalizeCampaignConfig(data.config as Partial<CampaignConfig>, DEFAULT_SETTINGS),
    status: (data.status as Campaign["status"]) ?? "draft",
    sheet_source: data.sheet_source ? String(data.sheet_source) : null,
    approved_at: data.approved_at ? String(data.approved_at) : null,
    created_at: tsToIso(data.createdAt),
    updated_at: tsToIso(data.updatedAt),
  };
}

export async function listCampaigns(uid: string): Promise<Campaign[]> {
  const path = `users/${uid}/campaigns`;
  try {
    const snap = await getDocs(query(collection(db, path), where("ownerId", "==", uid)), {
      columns: listColumns("campaigns"),
      limit: MAX_LIST_LIMIT,
      paginateAll: true,
    });
    return snap.docs
      .map((d) => mapCampaign(d.id, d.data()))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  } catch (err) {
    handleDataError(err, OperationType.LIST, path);
  }
}

export async function createCampaign(
  uid: string,
  input: {
    name: string;
    instruction?: string | null;
    config: Partial<CampaignConfig>;
    sheetSource?: string | null;
  },
): Promise<Campaign> {
  const settings = await getSettings(uid);
  const id = randomId("camp");
  const path = `users/${uid}/campaigns/${id}`;
  const config = normalizeCampaignConfig(input.config, settings);
  const payload = {
    ownerId: uid,
    name: clampReqStr(input.name, 200, "Untitled campaign"),
    instruction: clampStr(input.instruction, 4000),
    config,
    status: "draft" as const,
    sheet_source: clampStr(input.sheetSource, 500),
    approved_at: null,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  try {
    await setDoc(doc(db, "users", uid, "campaigns", id), payload);
    await writeAuditLog(uid, "campaign_created", "campaign", id, { name: payload.name });
    const nowIso = new Date().toISOString();
    return {
      id,
      ownerId: uid,
      name: payload.name,
      instruction: payload.instruction,
      config,
      status: "draft",
      sheet_source: payload.sheet_source,
      approved_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    };
  } catch (err) {
    handleDataError(err, OperationType.CREATE, path);
  }
}

export async function updateCampaignAction(
  uid: string,
  id: string,
  action: "approve" | "pause" | "resume" | "unarchive" | "archive" | "complete",
): Promise<void> {
  const path = `users/${uid}/campaigns/${id}`;
  const ref = doc(db, "users", uid, "campaigns", id);
  try {
    const nowIso = new Date().toISOString();
    if (action === "approve") {
      await updateDoc(ref, { status: "approved", approved_at: nowIso, updatedAt: serverTimestamp() });
    } else if (action === "pause") {
      await updateDoc(ref, { status: "paused", updatedAt: serverTimestamp() });
    } else if (action === "resume") {
      await updateDoc(ref, { status: "approved", updatedAt: serverTimestamp() });
    } else if (action === "unarchive") {
      await updateDoc(ref, { status: "approved", updatedAt: serverTimestamp() });
    } else if (action === "archive") {
      await updateDoc(ref, { status: "archived", updatedAt: serverTimestamp() });
    } else if (action === "complete") {
      await updateDoc(ref, { status: "completed", updatedAt: serverTimestamp() });
    }
    await writeAuditLog(uid, `campaign_${action}`, "campaign", id);
  } catch (err) {
    handleDataError(err, OperationType.UPDATE, path);
  }
}

// ---------------------------------------------------------------------------
// Delete campaign
// ---------------------------------------------------------------------------

export async function deleteCampaign(uid: string, id: string): Promise<{ unlinked: number }> {
  const path = `users/${uid}/campaigns/${id}`;
  try {
    // Unlink prospects first so no lead keeps pointing at a deleted
    // campaign. Prospects, research and email history are kept; only the
    // campaign grouping goes away. If unlinking fails, the campaign is
    // NOT deleted, so the user can retry from a consistent state.
    const leads = await listLeads(uid, { force: true });
    const memberIds = leads.filter((l) => l.campaign_id === id).map((l) => l.id);
    let unlinked = 0;
    if (memberIds.length > 0) {
      unlinked = await moveLeadsToCampaign(uid, memberIds, null);
    }
    await deleteDoc(doc(db, "users", uid, "campaigns", id));
    await writeAuditLog(uid, "campaign_deleted", "campaign", id, { unlinked });
    return { unlinked };
  } catch (err) {
    handleDataError(err, OperationType.DELETE, path);
    throw err instanceof Error ? err : new Error("Could not delete this campaign. Please try again.");
  }
}

// ---------------------------------------------------------------------------
// Leads
// ---------------------------------------------------------------------------

function mapLead(id: string, data: Record<string, unknown>): Lead {
  return {
    id,
    ownerId: String(data.ownerId ?? ""),
    campaign_id: data.campaign_id ? String(data.campaign_id) : null,
    business: data.business ? String(data.business) : null,
    contact_name: data.contact_name ? String(data.contact_name) : null,
    contact_name_verified:
      typeof data.contact_name_verified === "boolean" ? data.contact_name_verified : undefined,
    contact_name_evidence: (data.contact_name_evidence as Lead["contact_name_evidence"]) ?? null,
    role: data.role ? String(data.role) : null,
    email: data.email ? String(data.email) : null,
    email_norm: data.email_norm ? String(data.email_norm) : null,
    website: data.website ? String(data.website) : null,
    phone: data.phone ? String(data.phone) : null,
    location: data.location ? String(data.location) : null,
    industry: data.industry ? String(data.industry) : null,
    notes: data.notes ? String(data.notes) : null,
    extra: data.extra ? String(data.extra) : null,
    email_source: data.email_source ? String(data.email_source) : null,
    email_evidence_url: data.email_evidence_url ? String(data.email_evidence_url) : null,
    email_verified_at: data.email_verified_at ? String(data.email_verified_at) : null,
    email_verified: typeof data.email_verified === "boolean" ? data.email_verified : null,
    do_not_contact: typeof data.do_not_contact === "boolean" ? data.do_not_contact : null,
    email_verification_state: (data.email_verification_state as Lead["email_verification_state"]) ?? null,
    email_verification_reason: data.email_verification_reason ? String(data.email_verification_reason) : null,
    email_verification_checked_at: data.email_verification_checked_at ? String(data.email_verification_checked_at) : null,
    email_verification_email: data.email_verification_email ? String(data.email_verification_email) : null,
    source: data.source ? String(data.source) : null,
    source_ref: data.source_ref ? String(data.source_ref) : null,
    sheet_row: typeof data.sheet_row === "number" ? data.sheet_row : null,
    status: (data.status as LeadStatus) ?? "new",
    score: typeof data.score === "number" ? data.score : null,
    priority: (data.priority as Lead["priority"]) ?? null,
    score_reason: (data.score_reason as QualificationResult | null) ?? null,
    research: (data.research as ResearchResult | null) ?? null,
    research_at: data.research_at ? String(data.research_at) : null,
    research_ok: Boolean(data.research_ok),
    manual_research: data.manual_research ? String(data.manual_research) : null,
    last_contacted_at: data.last_contacted_at ? String(data.last_contacted_at) : null,
    created_at: tsToIso(data.createdAt),
    updated_at: tsToIso(data.updatedAt),
  };
}

export async function listLeads(uid: string, options?: { force?: boolean }): Promise<Lead[]> {
  const path = `users/${uid}/leads`;
  try {
    const snap = await getDocs(query(collection(db, path), where("ownerId", "==", uid)), {
      // Explicit SQL projection: research blobs are never part of a list read,
      // and the page is bounded so a large table cannot stream wholesale.
      columns: listColumns("leads"),
      limit: MAX_LIST_LIMIT,
      paginateAll: true,
      ...(options?.force ? { force: true } : {}),
    });
    return snap.docs
      .map((d) => mapLead(d.id, d.data()))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  } catch (err) {
    handleDataError(err, OperationType.LIST, path);
  }
}

/**
 * Fetch a single lead's full record (including `research` and `manual_research`)
 * strictly on demand when opening the detail or research drawer.
 */
export async function getLeadDetail(uid: string, leadId: string): Promise<Lead | null> {
  if (!uid || !leadId) return null;
  const path = `users/${uid}/leads/${leadId}`;
  try {
    const snap = await getDoc(doc(db, "users", uid, "leads", leadId));
    if (!snap.exists()) return null;
    return mapLead(snap.id, snap.data());
  } catch (err) {
    handleDataError(err, OperationType.GET, path);
  }
}

/**
 * The same leads without research JSON, notes or manual research.
 *
 * Dashboards and sidebar counters only read status and dates, and those text
 * columns are by far the heaviest part of the row.
 */
export async function listLeadIndex(uid: string): Promise<Lead[]> {
  const path = `users/${uid}/leads`;
  try {
    const snap = await getDocs(query(collection(db, path), where("ownerId", "==", uid)), {
      columns: [
        "id",
        "campaign_id",
        "business",
        "contact_name",
        "email",
        "email_norm",
        "email_verified",
        "do_not_contact",
        "email_verification_state",
        "industry",
        "location",
        "status",
        "score",
        "priority",
        "research_at",
        "last_contacted_at",
        "created_at",
        "updated_at",
      ],
      limit: MAX_LIST_LIMIT,
      paginateAll: true,
    });
    return snap.docs.map((d) => mapLead(d.id, d.data()));
  } catch (err) {
    handleDataError(err, OperationType.LIST, path);
  }
}

export async function createLead(
  uid: string,
  input: {
    business?: string;
    contact_name?: string;
    role?: string;
    email?: string;
    website?: string;
    phone?: string;
    location?: string;
    industry?: string;
    notes?: string;
    source?: string;
    campaignId?: string | null;
    research?: ResearchResult | null;
  },
): Promise<{ id: string; duplicate: boolean; linked: boolean }> {
  const email = normalizeEmail(input.email ?? "");
  const campaignId = campaignRef(input.campaignId);
  // Duplicate detection must see rows added since the last cached read.
  const existingLeads = await listLeads(uid, { force: true });
  if (email) {
    // Legacy rows may carry email without email_norm; comparing only
    // email_norm let a second row for the same inbox be created.
    const dup = existingLeads.find(
      (l) => (l.email_norm || normalizeEmail(l.email ?? "")) === email,
    );
    if (dup) {
      // "Add to campaign" on an existing prospect must still link it, or the
      // button reports success while the campaign stays empty.
      let linked = false;
      if (campaignId && dup.campaign_id !== campaignId) {
        await addLeadsToCampaign(uid, campaignId, [dup.id]);
        linked = true;
      }
      return { id: dup.id, duplicate: true, linked };
    }
  }
  const id = randomId("lead");
  const path = `users/${uid}/leads/${id}`;
  try {
    await setDoc(doc(db, "users", uid, "leads", id), {
      ownerId: uid,
      campaign_id: campaignId,
      business: clampStr(input.business, 240),
      contact_name: clampStr(input.contact_name, 160),
      role: clampStr(input.role, 160),
      email,
      email_norm: email,
      website: clampStr(normalizeWebsite(input.website ?? ""), 500),
      phone: clampStr(input.phone, 64),
      location: clampStr(input.location, 200),
      industry: clampStr(input.industry, 160),
      notes: clampStr(input.notes, 4000),
      extra: null,
      source: clampStr(input.source ?? "manual", 64),
      source_ref: null,
      sheet_row: null,
      status: campaignId ? "queued_research" : "new",
      score: null,
      priority: null,
      score_reason: null,
      research: input.research ?? null,
      research_at: input.research?.checked_at ?? null,
      research_ok: Boolean(input.research && !input.research.insufficient_data),
      manual_research: null,
      last_contacted_at: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    // Verify the row really landed in the campaign before reporting success.
    if (campaignId) {
      const saved = await getDoc(doc(db, "users", uid, "leads", id));
      const stored = saved.exists() ? (saved.data() as { campaign_id?: string | null }).campaign_id ?? null : null;
      if (stored !== campaignId) {
        throw new Error("The prospect was saved but could not be linked to that campaign. Try again.");
      }
    }
    await writeLeadEvent(uid, id, "lead_created", { source: input.source ?? "manual" });
    return { id, duplicate: false, linked: Boolean(campaignId) };
  } catch (err) {
    handleDataError(err, OperationType.CREATE, path);
  }
}

export async function importSheetRows(
  uid: string,
  input: {
    spreadsheetId: string;
    tab: string;
    rows: string[][];
    mapping?: Partial<Record<LeadField, number>>;
    limit?: number;
    campaignId?: string | null;
    /**
     * Explicit opt-in (default off): import unverifiable addresses that
     * have live MX records as needs_contact. They are never sendable,
     * qualified or drafted until actually verified. Invalid/no-MX rows
     * are still rejected.
     */
    includeUnverifiableMx?: boolean;
  },
): Promise<{
  created: number;
  duplicates: number;
  skipped: number;
  /** Rows NOT added as sendable prospects, with verification reasons. */
  rejected: { row: number; email: string | null; state: string; reason: string }[];
  held: number;
}> {
  const [header = [], ...body] = input.rows;
  const mapping =
    input.mapping && Object.keys(input.mapping).length
      ? (input.mapping as Record<LeadField, number>)
      : mapHeaders(header);
  const limit = input.limit && input.limit > 0 ? input.limit : body.length;
  const sourceRef = clampStr(`${input.spreadsheetId}|${input.tab}`, 500);

  const existingLeads = await listLeads(uid, { force: true });
  const existingByEmail = new Map<string, Lead>();
  for (const l of existingLeads) {
    const key = l.email_norm || normalizeEmail(l.email ?? "");
    if (key) existingByEmail.set(key, l);
  }

  let created = 0;
  let duplicates = 0;
  let skipped = 0;
  let held = 0;
  const rejected: { row: number; email: string | null; state: string; reason: string }[] = [];

  // Import gate (2026-12-21): SMTP/MX-verify every prospect email BEFORE
  // adding. Invalid/no-MX rows are rejected and listed in the import
  // report. Risky rows are added only as needs_contact. Unverifiable
  // rows with live MX are rejected by default; only on explicit opt-in
  // (includeUnverifiableMx) do they land as needs_contact — never
  // sendable/qualified/drafted until verified. If verification itself
  // fails, import stops honestly instead of importing unverified rows.
  const emailCol = mapping.email;
  const candidateEmails = body
    .map((row) => normalizeEmail(emailCol !== undefined && emailCol >= 0 ? String(row[emailCol] ?? "") : "") ?? extractEmailsFromRow(row))
    .filter((e): e is string => Boolean(e));
  const verdicts = new Map<string, { state: string; reason: string; evidence: string; checkedAt: string; mxRecords?: string[] }>();
  if (candidateEmails.length > 0) {
    // Chunked like the verification tool: one 500-address request blew the
    // route's 60s limit and lost the whole import verification.
    const uniqueCandidates = Array.from(new Set(candidateEmails)).slice(0, 500);
    for (const chunk of chunkEmails(uniqueCandidates, VERIFY_CHUNK_SIZE)) {
      const res = await authedPost<{ results: { email: string; state: string; reason: string; evidence: string; checkedAt: string; mxRecords?: string[] }[] }>(
        "/api/workspace/verify-emails",
        { emails: chunk },
      );
      for (const r of res.results) verdicts.set(r.email, r);
    }
  }

  for (const [index, row] of body.entries()) {
    if (created >= limit) break;
    if (!row || row.every((cell) => !String(cell ?? "").trim())) continue;
    const get = (field: LeadField): string => {
      const col = mapping[field];
      return col === undefined || col < 0 ? "" : String(row[col] ?? "").trim();
    };
    // "Verified Google listing" is a verification label, never a name:
    // prefer the real church/business name from the same row.
    const business = pickBusinessName(get("business"), get("contact_name"), header, row);
    const contactName = isNameLabel(get("contact_name")) ? "" : get("contact_name");
    const email = normalizeEmail(get("email")) ?? extractEmailsFromRow(row);
    if (!business && !email) {
      skipped += 1;
      continue;
    }
    const verdict = email ? verdicts.get(email) : undefined;
    const gate = importGateDecision(
      verdict as { state: "verified" | "risky" | "unverifiable" | "invalid"; mxRecords?: string[] } | undefined,
      { includeUnverifiableMx: input.includeUnverifiableMx === true },
    );
    if (!email || gate === "reject") {
      rejected.push({
        row: index + 2,
        email,
        state: verdict?.state ?? "unverifiable",
        reason: verdict?.reason ?? "No email address on this row to verify.",
      });
      continue;
    }

    if (email && existingByEmail.has(email)) {
      duplicates += 1;
      const existing = existingByEmail.get(email)!;
      const repairName =
        business && (!existing.business || isNameLabel(existing.business)) ? business : null;
      if ((input.campaignId && !existing.campaign_id) || repairName) {
        const path = `users/${uid}/leads/${existing.id}`;
        try {
          await updateDoc(doc(db, "users", uid, "leads", existing.id), {
            ...(input.campaignId && !existing.campaign_id
              ? {
                  campaign_id: input.campaignId,
                  status: existing.status === "new" ? "queued_research" : existing.status,
                }
              : {}),
            ...(repairName ? { business: clampStr(repairName, 240) } : {}),
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleDataError(err, OperationType.UPDATE, path);
        }
      }
      continue;
    }

    const extraPairs = header
      .map((h, i) =>
        mapping && Object.values(mapping).includes(i)
          ? null
          : `${String(h || `col${i + 1}`).trim()}: ${String(row[i] ?? "").trim()}`,
      )
      .filter((v): v is string => v !== null && !v.endsWith(":"));

    const id = randomId("lead");
    const path = `users/${uid}/leads/${id}`;
    try {
      await setDoc(doc(db, "users", uid, "leads", id), {
        ownerId: uid,
        campaign_id: input.campaignId ?? null,
        business: clampStr(business, 240),
        contact_name: clampStr(contactName, 160),
        role: clampStr(get("role"), 160),
        email,
        email_norm: email,
        website: clampStr(normalizeWebsite(get("website")), 500),
        phone: clampStr(get("phone"), 64),
        location: clampStr(get("location"), 200),
        industry: clampStr(get("industry"), 160),
        notes: clampStr(get("notes"), 4000),
        extra: extraPairs.length ? clampStr(extraPairs.join(" | "), 2000) : null,
        source: "google_sheets",
        source_ref: sourceRef,
        sheet_row: index + 2,
        // Verified -> research queue; risky / opted-in unverifiable-MX
        // -> needs_contact (not sendable until verified).
        status: gate === "verified" ? (input.campaignId ? "queued_research" : "new") : "needs_contact",
        email_verified: gate === "verified",
        email_source: `sheet_import_smtp:${verdict!.state}`,
        email_evidence_url: null,
        email_verified_at: verdict!.checkedAt,
        score: null,
        priority: null,
        score_reason: null,
        research: null,
        research_at: null,
        research_ok: false,
        manual_research: null,
        last_contacted_at: null,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      if (email) {
        existingByEmail.set(email, { id, email_norm: email } as Lead);
      }
      created += 1;
      if (gate === "needs_contact") held += 1;
    } catch (err) {
      handleDataError(err, OperationType.CREATE, path);
    }
  }

  await writeAuditLog(uid, "sheets_imported", "spreadsheet", input.spreadsheetId, {
    tab: input.tab,
    created,
    duplicates,
    skipped,
    rejected: rejected.length,
    held,
  });
  return { created, duplicates, skipped, rejected, held };
}

export async function assignLeadsToCampaign(
  uid: string,
  campaignId: string,
  config: CampaignConfig,
): Promise<number> {
  const leads = await listLeads(uid);
  const industry =
    config.target_industry && config.target_industry.toLowerCase() !== "any"
      ? config.target_industry.toLowerCase()
      : null;

  const matching = leads
    .filter(
      (l) =>
        l.status === "new" &&
        !l.campaign_id &&
        (!industry || (l.industry ?? "").toLowerCase().includes(industry)),
    )
    .slice(0, config.lead_count);

  for (const lead of matching) {
    const path = `users/${uid}/leads/${lead.id}`;
    try {
      await updateDoc(doc(db, "users", uid, "leads", lead.id), {
        campaign_id: campaignId,
        status: "queued_research",
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleDataError(err, OperationType.UPDATE, path);
    }
  }
  return matching.length;
}

export async function addLeadsToCampaign(
  uid: string,
  campaignId: string,
  leadIds: string[],
): Promise<number> {
  if (leadIds.length === 0) return 0;
  const target = campaignRef(campaignId);
  if (!target) throw new Error("Choose a campaign before adding prospects.");
  const campaigns = await listCampaigns(uid);
  if (!campaigns.some((c) => c.id === target)) {
    throw new Error("That campaign no longer exists. Reload Campaigns and try again.");
  }
  const leads = await listLeads(uid);
  const wanted = new Set(leadIds.map((id) => String(id)));
  const moving = leads.filter((lead) => wanted.has(lead.id) && lead.campaign_id !== target);

  for (const lead of moving) {
    const path = `users/${uid}/leads/${lead.id}`;
    // A brand-new prospect starts at the research queue; anything already
    // researched or contacted keeps its stage so it is never emailed twice,
    // but it now belongs to this campaign.
    const queued = lead.status === "new";
    try {
      await updateDoc(doc(db, "users", uid, "leads", lead.id), {
        campaign_id: target,
        ...(queued ? { status: "queued_research" as LeadStatus } : {}),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleDataError(err, OperationType.UPDATE, path);
    }
  }

  // Never return success for a write that did not link anything: the Campaigns
  // screen reads `leads.campaign_id`, so this is the only truth that matters.
  const verified = await listLeads(uid, { force: true });
  const linked = verified.filter((lead) => wanted.has(lead.id) && lead.campaign_id === target).length;
  if (linked === 0) {
    throw new Error("Those prospects could not be linked to the campaign. Nothing was added.");
  }
  return linked;
}

export async function moveLeadsToCampaign(
  uid: string,
  leadIds: string[],
  campaignId: string | null,
): Promise<number> {
  if (leadIds.length === 0) return 0;
  const leads = await listLeads(uid);
  const wanted = new Set(leadIds.map((id) => String(id)));
  const target = campaignRef(campaignId);
  if (target) {
    const campaigns = await listCampaigns(uid);
    if (!campaigns.some((c) => c.id === target)) {
      throw new Error("That campaign no longer exists. Reload Campaigns and try again.");
    }
  }
  const moving = leads.filter((lead) => wanted.has(lead.id) && lead.campaign_id !== target);

  for (const lead of moving) {
    const path = `users/${uid}/leads/${lead.id}`;
    // A prospect that has not been researched or contacted starts fresh in the
    // new campaign. Contacted ones keep their stage so nobody is emailed twice.
    // Taking a prospect out of a campaign parks the untouched ones as new.
    const untouched = ["new", "queued_research", "needs_research"].includes(lead.status);
    const status = target
      ? untouched
        ? ("queued_research" as LeadStatus)
        : lead.status
      : lead.status === "queued_research"
        ? ("new" as LeadStatus)
        : lead.status;
    try {
      await updateDoc(doc(db, "users", uid, "leads", lead.id), {
        campaign_id: target,
        ...(status !== lead.status ? { status } : {}),
        updatedAt: serverTimestamp(),
      });
      await writeLeadEvent(uid, lead.id, target ? "moved_to_campaign" : "removed_from_campaign", {
        from: lead.campaign_id,
        to: target,
      });
    } catch (err) {
      handleDataError(err, OperationType.UPDATE, path);
    }
  }

  const verified = await listLeads(uid, { force: true });
  const linked = verified.filter((lead) => wanted.has(lead.id) && lead.campaign_id === target).length;
  if (target && linked === 0) {
    throw new Error("Those prospects could not be linked to the campaign. Nothing was added.");
  }
  return linked;
}

export async function updateLeadFields(
  uid: string,
  id: string,
  patch: {
    manual_research?: string | null;
    notes?: string | null;
    status?: LeadStatus;
    action?: "requeue";
    research?: ResearchResult | null;
    research_at?: string | null;
    research_ok?: boolean;
    website?: string | null;
    industry?: string | null;
    contact_name?: string | null;
    role?: string | null;
    score?: number | null;
    priority?: Lead["priority"];
    score_reason?: QualificationResult | null;
    last_contacted_at?: string | null;
  },
): Promise<void> {
  const path = `users/${uid}/leads/${id}`;
  const ref = doc(db, "users", uid, "leads", id);
  try {
    if (patch.action === "requeue") {
      await updateDoc(ref, {
        manual_research: clampStr(patch.manual_research, 8000),
        research: null,
        research_at: null,
        research_ok: false,
        score: null,
        priority: null,
        score_reason: null,
        status: "queued_research",
        updatedAt: serverTimestamp(),
      });
      await writeLeadEvent(uid, id, "requeued_for_research");
      return;
    }
    if (patch.manual_research !== undefined || patch.notes !== undefined) {
      const updatePayload: Record<string, unknown> = { updatedAt: serverTimestamp() };
      if (patch.manual_research !== undefined) {
        updatePayload.manual_research = clampStr(patch.manual_research, 8000);
      }
      if (patch.notes !== undefined) {
        updatePayload.notes = clampStr(patch.notes, 4000);
      }
      await updateDoc(ref, updatePayload);
      return;
    }
    if (patch.research !== undefined) {
      await updateDoc(ref, {
        research: patch.research,
        research_at: patch.research_at ?? new Date().toISOString(),
        research_ok: Boolean(patch.research_ok),
        status: patch.status ?? "researched",
        ...(patch.website !== undefined ? { website: clampStr(patch.website, 500) } : {}),
        ...(patch.industry !== undefined ? { industry: clampStr(patch.industry, 160) } : {}),
        ...(patch.contact_name !== undefined
          ? { contact_name: clampStr(patch.contact_name, 160) }
          : {}),
        ...(patch.role !== undefined ? { role: clampStr(patch.role, 160) } : {}),
        updatedAt: serverTimestamp(),
      });
      return;
    }
    if (patch.score !== undefined) {
      await updateDoc(ref, {
        score: patch.score === null ? null : clampInt(patch.score, 0, 100, 0),
        priority: patch.priority ?? null,
        score_reason: patch.score_reason ?? null,
        status: patch.status ?? "qualified",
        updatedAt: serverTimestamp(),
      });
      return;
    }
    if (patch.status !== undefined || patch.last_contacted_at !== undefined) {
      const updatePayload: Record<string, unknown> = { updatedAt: serverTimestamp() };
      if (patch.status !== undefined) updatePayload.status = patch.status;
      if (patch.last_contacted_at !== undefined) updatePayload.last_contacted_at = patch.last_contacted_at;
      await updateDoc(ref, updatePayload);
    }
  } catch (err) {
    handleDataError(err, OperationType.UPDATE, path);
  }
}

export async function deleteLeadCascade(uid: string, leadId: string): Promise<void> {
  void uid; // The server scopes the delete to the verified session owner.
  const cleanId = String(leadId ?? "").trim();
  if (!cleanId) throw new Error("Could not delete this prospect: no prospect was selected.");
  // One server operation removes scheduled follow-ups, emails, replies and
  // history before the lead itself. The old client cascade queued several
  // tables into a single-table batch ("A batch cannot mix tables.") and
  // never removed scheduled follow-ups at all. Failures arrive with the
  // server's reason and are rethrown untouched so the UI can show them.
  const res = await authedPost<{ ok?: boolean }>("/api/leads/delete", { leadId: cleanId });
  if (!res?.ok) {
    throw new Error("Could not delete this prospect. Please refresh the list and try again.");
  }
  invalidateDataCache("leads");
  invalidateDataCache("messages");
  invalidateDataCache("replies");
  invalidateDataCache("lead_events");
  invalidateDataCache("email_opens");
}

export interface BulkDeleteCleanupResult {
  ok: boolean;
  requested: number;
  deletedIds: string[];
  deleted: number;
  counts: { invalid: number; suppressed: number; disqualified: number };
  skipped: { leadId: string; reason: string }[];
  failures: { leadId: string; reason: string }[];
}

/**
 * One chunk (max 100) of bulk cleanup delete. The server re-reads and
 * re-classifies every id for the verified owner, so only proven
 * disqualified / suppressed / invalid prospects are removed.
 */
export async function bulkDeleteCleanupLeads(
  leadIds: string[],
): Promise<BulkDeleteCleanupResult> {
  const res = await authedPost<BulkDeleteCleanupResult>("/api/leads/bulk-delete", {
    leadIds,
  });
  if (!res?.ok) {
    throw new Error("Could not delete those prospects. Please refresh the list and try again.");
  }
  invalidateDataCache("leads");
  invalidateDataCache("messages");
  invalidateDataCache("replies");
  invalidateDataCache("lead_events");
  invalidateDataCache("email_opens");
  return res;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

function mapMessage(id: string, data: Record<string, unknown>): Message {
  return {
    id,
    ownerId: String(data.ownerId ?? ""),
    lead_id: String(data.lead_id ?? ""),
    campaign_id: data.campaign_id ? String(data.campaign_id) : null,
    step: Number(data.step ?? 1),
    kind:
      data.kind === "followup" ? "followup" : data.kind === "reply" ? "reply" : "initial",
    subject: data.subject ? String(data.subject) : null,
    body: data.body ? String(data.body) : null,
    angle: data.angle ? String(data.angle) : null,
    rationale: data.rationale ? String(data.rationale) : null,
    service: data.service ? String(data.service) : null,
    status: (data.status as Message["status"]) ?? "draft",
    gmail_id: data.gmail_id ? String(data.gmail_id) : null,
    thread_id: data.thread_id ? String(data.thread_id) : null,
    rfc_message_id: data.rfc_message_id ? String(data.rfc_message_id) : null,
    sent_at: data.sent_at ? String(data.sent_at) : null,
    error: data.error ? String(data.error) : null,
    approved_at: data.approved_at ? String(data.approved_at) : null,
    gatekeeper_status:
      data.gatekeeper_status === "passed" ||
      data.gatekeeper_status === "held" ||
      data.gatekeeper_status === "blocked" ||
      data.gatekeeper_status === "pending" ||
      data.gatekeeper_status === "not_checked"
        ? data.gatekeeper_status
        : null,
    gatekeeper_score: Number.isFinite(Number(data.gatekeeper_score)) ? Number(data.gatekeeper_score) : null,
    gatekeeper_report: (() => {
      // jsonb arrives as an object; a stringified mirror is parsed too so the
      // held-by-Gatekeeper view survives every storage path.
      const raw = data.gatekeeper_report;
      if (!raw) return null;
      if (typeof raw === "object") return raw as Message["gatekeeper_report"];
      if (typeof raw === "string") {
        try {
          const parsed = JSON.parse(raw) as unknown;
          return parsed && typeof parsed === "object"
            ? (parsed as Message["gatekeeper_report"])
            : null;
        } catch {
          return null;
        }
      }
      return null;
    })(),
    gatekeeper_checked_at: data.gatekeeper_checked_at ? String(data.gatekeeper_checked_at) : null,
    scheduled_for: data.scheduled_for ? String(data.scheduled_for) : null,
    schedule_timezone: data.schedule_timezone ? String(data.schedule_timezone) : null,
    schedule_reason: data.schedule_reason ? String(data.schedule_reason) : null,
    processing_started_at: data.processing_started_at ? String(data.processing_started_at) : null,
    send_attempts: data.send_attempts === null || data.send_attempts === undefined ? 0 : Number(data.send_attempts),
    last_send_error: data.last_send_error ? String(data.last_send_error) : null,
    to_email: data.to_email ? String(data.to_email) : null,
    tracking_id: data.tracking_id ? String(data.tracking_id) : null,
    opened_at: data.opened_at ? String(data.opened_at) : null,
    last_opened_at: data.last_opened_at ? String(data.last_opened_at) : null,
    open_count:
      data.open_count === null || data.open_count === undefined ? 0 : Number(data.open_count),
    created_at: tsToIso(data.createdAt),
    updated_at: tsToIso(data.updatedAt),
  };
}

export async function listMessages(
  uid: string,
  /**
   * `force` bypasses the 5-minute read cache. Server-side writers (the Studio's
   * approve/schedule routes) never touch the browser cache, so an explicit
   * refresh must read the database or it will show the pre-write snapshot.
   */
  options: { force?: boolean } = {},
): Promise<Message[]> {
  const path = `users/${uid}/messages`;
  try {
    const snap = await getDocs(query(collection(db, path), where("ownerId", "==", uid)), {
      force: options.force,
      columns: listColumns("messages"),
      order: "created_at.desc",
      limit: MAX_LIST_LIMIT,
      paginateAll: true,
    });
    return snap.docs
      .map((d) => mapMessage(d.id, d.data()))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  } catch (err) {
    handleDataError(err, OperationType.LIST, path);
  }
}

/** Message rows without subject/body/rationale, for counters and badges. */
export async function listMessageIndex(uid: string): Promise<Message[]> {
  const path = `users/${uid}/messages`;
  try {
    const snap = await getDocs(query(collection(db, path), where("ownerId", "==", uid)), {
      columns: [
        "id",
        "lead_id",
        "campaign_id",
        "step",
        "kind",
        "angle",
        "status",
        "gmail_id",
        "thread_id",
        "rfc_message_id",
        "sent_at",
        "error",
        "approved_at",
        "gatekeeper_status",
        "gatekeeper_score",
        "gatekeeper_checked_at",
        "scheduled_for",
        "schedule_timezone",
        "schedule_reason",
        "processing_started_at",
        "send_attempts",
        "last_send_error",
        "to_email",
        "tracking_id",
        "opened_at",
        "last_opened_at",
        "open_count",
        "created_at",
        "updated_at",
      ],
      order: "created_at.desc",
      limit: MAX_LIST_LIMIT,
      paginateAll: true,
    });
    return snap.docs.map((d) => mapMessage(d.id, d.data()));
  } catch (err) {
    handleDataError(err, OperationType.LIST, path);
  }
}

/**
 * Permanently delete one email record (plus autopilot queue / open-tracking /
 * Studio references) via `/api/emails/delete` so it never reappears on reload.
 */
export async function deleteMessage(
  uid: string,
  id: string,
  options: { deleteUncontactableLead?: boolean } = {},
): Promise<void> {
  void uid;
  const cleanId = String(id ?? "").trim();
  if (!cleanId) return;
  await authedPost<{ ok: boolean; deletedCount: number }>("/api/emails/delete", {
    messageIds: [cleanId],
    ...(options.deleteUncontactableLead ? { deleteUncontactableLead: true } : {}),
  });
  invalidateDataCache("messages");
  invalidateDataCache("leads");
  invalidateDataCache("tracking");
}

/**
 * Permanently delete many emails at once via `POST /api/emails/delete`,
 * pruning autopilot_mission_items, email_opens, and Studio cards atomically.
 */
export async function deleteMessages(
  uid: string,
  ids: string[],
  options: { deleteUncontactableLead?: boolean } = {},
): Promise<number> {
  void uid;
  const unique = Array.from(new Set(ids.map((v) => String(v ?? "").trim()).filter(Boolean)));
  if (unique.length === 0) return 0;
  let totalDeleted = 0;
  for (let i = 0; i < unique.length; i += 250) {
    const chunk = unique.slice(i, i + 250);
    const res = await authedPost<{ ok: boolean; deletedCount?: number }>("/api/emails/delete", {
      messageIds: chunk,
      ...(options.deleteUncontactableLead ? { deleteUncontactableLead: true } : {}),
    });
    totalDeleted += res.deletedCount ?? chunk.length;
  }
  invalidateDataCache("messages");
  invalidateDataCache("leads");
  invalidateDataCache("tracking");
  return totalDeleted;
}

export async function createMessage(
  uid: string,
  input: {
    lead_id: string;
    campaign_id: string | null;
    step: number;
    kind: "initial" | "followup" | "reply";
    subject: string;
    body: string;
    angle: string;
    rationale: string;
    service: string;
    status: Message["status"];
    /**
     * Optional deterministic id. Passing one makes a retried draft save an
     * upsert of the same row instead of inserting a duplicate message.
     */
    id?: string;
  },
): Promise<string> {
  const id = input.id ? sanitizeId(input.id, "msg") : randomId("msg");
  const path = `users/${uid}/messages/${id}`;
  const nowIso = new Date().toISOString();
  try {
    await setDoc(doc(db, "users", uid, "messages", id), {
      ownerId: uid,
      lead_id: input.lead_id,
      campaign_id: input.campaign_id ?? null,
      step: clampInt(input.step, 1, 20, 1),
      kind: input.kind,
      subject: clampStr(input.subject, 200),
      body: clampStr(input.body, 12000),
      angle: clampStr(input.angle, 300),
      rationale: clampStr(input.rationale, 4000),
      service: clampStr(input.service, 200),
      status: input.status,
      gmail_id: null,
      thread_id: null,
      rfc_message_id: null,
      sent_at: null,
      error: null,
      approved_at: input.status === "approved" ? nowIso : null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return id;
  } catch (err) {
    handleDataError(err, OperationType.CREATE, path);
  }
}

/** Store a reply the operator sent from the app so the thread stays complete. */
export async function recordOutgoingReply(
  uid: string,
  input: {
    lead_id: string;
    campaign_id: string | null;
    subject: string;
    body: string;
    gmail_id: string;
    thread_id: string | null;
  },
): Promise<string> {
  const id = randomId("msg");
  const path = `users/${uid}/messages/${id}`;
  const nowIso = new Date().toISOString();
  try {
    await setDoc(doc(db, "users", uid, "messages", id), {
      ownerId: uid,
      lead_id: input.lead_id,
      campaign_id: input.campaign_id,
      step: 0,
      kind: "reply",
      subject: clampStr(input.subject, 200),
      body: clampStr(input.body, 12000),
      angle: null,
      rationale: null,
      service: null,
      status: "sent",
      gmail_id: clampStr(input.gmail_id, 200),
      thread_id: clampStr(input.thread_id, 200),
      rfc_message_id: null,
      sent_at: nowIso,
      error: null,
      approved_at: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return id;
  } catch (err) {
    handleDataError(err, OperationType.CREATE, path);
  }
}

/**
 * Deterministic id for the saved draft of one conversation reply: saving the
 * same reply again updates the same row instead of piling up copies.
 */
export function replyDraftMessageId(replyId: string): string {
  return sanitizeId(`replydraft_${replyId}`, "msg");
}

/**
 * Store the reply the user is still writing as a real message row with status
 * "draft". The browser also mirrors drafts locally, but this is the copy that
 * survives a different device, a cleared cache or an expired session.
 */
export async function saveReplyDraftMessage(
  uid: string,
  input: {
    replyId: string;
    lead_id: string;
    campaign_id: string | null;
    subject: string;
    body: string;
  },
): Promise<string> {
  const id = replyDraftMessageId(input.replyId);
  const path = `users/${uid}/messages/${id}`;
  try {
    await setDoc(doc(db, "users", uid, "messages", id), {
      ownerId: uid,
      lead_id: input.lead_id,
      campaign_id: input.campaign_id,
      step: 0,
      kind: "reply",
      subject: clampStr(input.subject, 200),
      body: clampStr(input.body, 12000),
      angle: null,
      rationale: null,
      service: null,
      status: "draft",
      gmail_id: null,
      thread_id: null,
      rfc_message_id: null,
      sent_at: null,
      error: null,
      approved_at: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await writeAuditLog(uid, "reply_draft_saved", "reply", input.replyId);
    return id;
  } catch (err) {
    handleDataError(err, OperationType.CREATE, path);
  }
}

/** Remove a saved reply draft (after it was sent or the user discarded it). */
export async function deleteReplyDraftMessage(uid: string, replyId: string): Promise<void> {
  const id = replyDraftMessageId(replyId);
  const path = `users/${uid}/messages/${id}`;
  try {
    await deleteDoc(doc(db, "users", uid, "messages", id));
    await writeAuditLog(uid, "reply_draft_discarded", "reply", replyId);
  } catch (err) {
    handleDataError(err, OperationType.DELETE, path);
  }
}

export async function updateMessageContent(
  uid: string,
  id: string,
  patch: { subject?: string; body?: string; angle?: string; rationale?: string; service?: string },
): Promise<void> {
  const path = `users/${uid}/messages/${id}`;
  try {
    const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.subject !== undefined) payload.subject = clampStr(patch.subject, 200);
    if (patch.body !== undefined) payload.body = clampStr(patch.body, 12000);
    if (patch.angle !== undefined) payload.angle = clampStr(patch.angle, 300);
    if (patch.rationale !== undefined) payload.rationale = clampStr(patch.rationale, 4000);
    if (patch.service !== undefined) payload.service = clampStr(patch.service, 200);
    await updateDoc(doc(db, "users", uid, "messages", id), payload);
  } catch (err) {
    handleDataError(err, OperationType.UPDATE, path);
  }
}

export async function updateMessageStatus(
  uid: string,
  id: string,
  status: Message["status"],
  extra?: {
    approved_at?: string | null;
    error?: string | null;
    /** Cleared when a sent email is taken back to the review queue. */
    sent_at?: string | null;
    gmail_id?: string | null;
    thread_id?: string | null;
    /** Set when queueing for the prospect's prime window, null when unscheduling. */
    scheduled_for?: string | null;
    schedule_timezone?: string | null;
    schedule_reason?: string | null;
    processing_started_at?: string | null;
  },
): Promise<void> {
  const path = `users/${uid}/messages/${id}`;
  try {
    const payload: Record<string, unknown> = {
      status,
      updatedAt: serverTimestamp(),
    };
    if (extra?.approved_at !== undefined) payload.approved_at = extra.approved_at;
    if (extra?.error !== undefined) payload.error = clampStr(extra.error, 1000);
    if (extra?.sent_at !== undefined) payload.sent_at = extra.sent_at;
    if (extra?.gmail_id !== undefined) payload.gmail_id = extra.gmail_id;
    if (extra?.thread_id !== undefined) payload.thread_id = extra.thread_id;
    if (extra?.scheduled_for !== undefined) payload.scheduled_for = extra.scheduled_for;
    if (extra?.schedule_timezone !== undefined) payload.schedule_timezone = extra.schedule_timezone;
    if (extra?.schedule_reason !== undefined) payload.schedule_reason = extra.schedule_reason;
    if (extra?.processing_started_at !== undefined) payload.processing_started_at = extra.processing_started_at;
    await updateDoc(doc(db, "users", uid, "messages", id), payload);
  } catch (err) {
    handleDataError(err, OperationType.UPDATE, path);
  }
}

export async function markMessageSending(uid: string, id: string, rfcMessageId: string): Promise<void> {
  const path = `users/${uid}/messages/${id}`;
  try {
    await updateDoc(doc(db, "users", uid, "messages", id), {
      status: "sending",
      rfc_message_id: clampStr(rfcMessageId, 300),
      error: null,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleDataError(err, OperationType.UPDATE, path);
  }
}

/**
 * Park a row whose send was refused for a configuration reason (Gmail
 * connection or unverified sending address). Not a failure: no attempt is
 * burned, and the scheduler unparks `blocked_auth` rows once the fix lands.
 */
export async function markMessageBlockedAuth(uid: string, id: string, error: string): Promise<void> {
  const path = `users/${uid}/messages/${id}`;
  const text = clampStr(error, 2000) || "Sending is blocked until the Gmail connection is fixed.";
  try {
    await updateDoc(doc(db, "users", uid, "messages", id), {
      status: "blocked_auth",
      processing_started_at: null,
      error: text,
      last_send_error: text,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleDataError(err, OperationType.UPDATE, path);
  }
}

export async function markMessageFailed(uid: string, id: string, error: string): Promise<void> {
  const path = `users/${uid}/messages/${id}`;
  // Never a silent failure: every failed row carries a classified reason,
  // recommended action, and incremented attempt counter, and clears any stale schedule.
  const rawError = clampStr(error, 1000) || "Send failed with no error detail returned.";
  try {
    const current = await getDoc(doc(db, "users", uid, "messages", id)).catch(() => null);
    const currentData = (current?.data() ?? {}) as {
      send_attempts?: number;
      to_email?: string | null;
      gatekeeper_report?: unknown;
    };
    const attempts = Number(currentData.send_attempts ?? 0);
    const diagnosis = classifySendFailure(rawError, { email: currentData.to_email ?? null });
    await updateDoc(doc(db, "users", uid, "messages", id), {
      status: "failed",
      scheduled_for: null,
      processing_started_at: null,
      error: diagnosis.failureReason,
      last_send_error: diagnosis.failureReason,
      gatekeeper_report: mergeDiagnosisIntoGatekeeperReport(currentData.gatekeeper_report, diagnosis),
      send_attempts: Number.isFinite(attempts) ? attempts + 1 : 1,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleDataError(err, OperationType.UPDATE, path);
  }
}

export async function recordSendSuccess(
  uid: string,
  message: Message,
  lead: Lead,
  gmailId: string,
  threadId: string,
  rfcMessageId?: string | null,
): Promise<void> {
  // `sent` is a claim about Gmail: without a real message id it is not sent.
  if (!gmailId?.trim()) {
    throw new Error("Gmail returned no message id, so this email was not marked sent.");
  }
  const nowIso = new Date().toISOString();
  const msgPath = `users/${uid}/messages/${message.id}`;
  try {
    await updateDoc(doc(db, "users", uid, "messages", message.id), {
      status: "sent",
      gmail_id: clampStr(gmailId, 200),
      thread_id: clampStr(threadId, 200),
      ...(rfcMessageId ? { rfc_message_id: clampStr(rfcMessageId, 240) } : {}),
      sent_at: nowIso,
      ...(message.tracking_id ? { tracking_id: message.tracking_id } : {}),
      scheduled_for: null,
      processing_started_at: null,
      error: null,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleDataError(err, OperationType.UPDATE, msgPath);
  }

  await updateLeadFields(uid, lead.id, {
    status: message.kind === "followup" ? "followup_pending" : "sent",
    last_contacted_at: nowIso,
  });

  const logId = randomId("snd");
  const logPath = `users/${uid}/sendLogs/${logId}`;
  try {
    await setDoc(doc(db, "users", uid, "sendLogs", logId), {
      ownerId: uid,
      lead_id: lead.id,
      message_id: message.id,
      status: "sent",
      at: nowIso,
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleDataError(err, OperationType.CREATE, logPath);
  }

  await writeLeadEvent(uid, lead.id, "email_sent", {
    messageId: message.id,
    kind: message.kind,
    gmailId,
  });
}

/**
 * Approved emails that may safely be moved back to the review queue.
 *
 * A sent (or currently sending) email is never revertible: the prospect has
 * already received it, so hiding it from the Sent tab would be a lie. Only
 * `approved` rows are selected, no matter which ids the caller supplies.
 */
export function revertableApprovedIds(
  rows: Pick<Message, "id" | "status" | "campaign_id">[],
  options: { ids?: string[]; campaignId?: string | null },
): string[] {
  const idSet = options.ids && options.ids.length > 0 ? new Set(options.ids) : null;
  return rows
    .filter((m) => m.status === "approved" || m.status === "scheduled")
    .filter((m) => !idSet || idSet.has(m.id))
    .filter((m) => !options.campaignId || m.campaign_id === options.campaignId)
    .map((m) => m.id);
}

/**
 * Move approved emails back to `Awaiting approval` (single, selection or a
 * whole campaign / every approved email). Sent rows are never touched, and
 * `approved_at` is cleared so the audit trail stays truthful.
 */
export async function revertApprovedMessages(
  uid: string,
  options: { ids?: string[]; campaignId?: string | null },
): Promise<number> {
  const messages = await listMessages(uid);
  const targets = revertableApprovedIds(messages, options);
  if (targets.length === 0) return 0;

  const targetIds = new Set(targets);
  const leadIds = Array.from(
    new Set(messages.filter((m) => targetIds.has(m.id)).map((m) => m.lead_id).filter(Boolean)),
  );

  let reverted = 0;
  for (const id of targets) {
    await updateMessageStatus(uid, id, "pending_approval", {
      approved_at: null,
      scheduled_for: null,
      schedule_timezone: null,
      schedule_reason: null,
    });
    reverted += 1;
  }

  // A lead only goes back to `email_generated` when no approved email remains.
  const stillApproved = new Set(
    messages
      .filter((m) => (m.status === "approved" || m.status === "scheduled") && !targetIds.has(m.id))
      .map((m) => m.lead_id),
  );
  for (const leadId of leadIds) {
    if (stillApproved.has(leadId)) continue;
    await updateLeadFields(uid, leadId, { status: "email_generated" });
  }

  await writeAuditLog(uid, "messages_reverted_to_review", "campaign", options.campaignId ?? "all", {
    count: reverted,
    scope: options.ids?.length ? "selection" : options.campaignId ? "campaign" : "all_approved",
  });
  return reverted;
}

/**
 * Queue approved (or already queued) emails for the moment each prospect is
 * most likely to read them. `scheduled_for` is a UTC instant, so a batch that
 * spans several timezones still lands in every local prime window.
 */
export async function scheduleMessages(
  uid: string,
  entries: { id: string; scheduledFor: string; timeZone?: string | null; reason?: string | null }[],
): Promise<number> {
  if (entries.length === 0) return 0;
  let queued = 0;
  for (const entry of entries) {
    const path = `users/${uid}/messages/${entry.id}`;
    try {
      await updateDoc(doc(db, "users", uid, "messages", entry.id), {
        status: "scheduled",
        scheduled_for: entry.scheduledFor,
        schedule_timezone: entry.timeZone ?? null,
        schedule_reason: entry.reason ?? null,
        error: null,
        updatedAt: serverTimestamp(),
      });
      queued += 1;
    } catch (err) {
      handleDataError(err, OperationType.UPDATE, path);
    }
  }
  return queued;
}

/**
 * Approve emails through the one server approval service
 * (`/api/emails/approve`). Scopes are distinct and none of them silently
 * widens: "selected" = ticked ids, "view" = ids in the current filtered
 * view (neither requires a campaign), "campaign" = every awaiting-approval
 * email in that campaign, derived on the server. The result carries exact
 * approved ids plus a reason for every skipped email.
 */
export async function approveMessages(
  uid: string,
  input: { scope: BulkApproveScope; ids?: string[]; campaignId?: string | null },
): Promise<BulkApprovalResult> {
  void uid;
  const ids = Array.from(new Set((input.ids ?? []).map((id) => String(id).trim()).filter(Boolean)));
  if (input.scope !== "campaign" && ids.length === 0) {
    throw new BulkApproveError(
      input.scope === "selected"
        ? "Select at least one email to approve."
        : "There are no emails in the current view to approve.",
    );
  }
  if (input.scope === "campaign" && !input.campaignId) {
    throw new BulkApproveError("Choose a campaign to approve its eligible emails.");
  }
  const result = await authedPost<BulkApprovalResult & { ok: boolean }>(
    "/api/emails/approve",
    {
      scope: input.scope,
      ids,
      campaignId: input.campaignId ?? null,
    },
    // Bulk approval first repairs greeting-only blockers deterministically
    // (no AI) and hash-pins each pass; 66 of those must not hit the 20s
    // ordinary deadline inside the route's 60s budget.
    { timeoutMs: 55_000 },
  );
  invalidateDataCache("messages");
  invalidateDataCache("leads");
  return result;
}

/**
 * Back-compat wrapper: approve explicit ids, optionally scoped to a
 * campaign. Returns how many were actually approved; when none were, the
 * error explains why (held/blocked/unchecked/incomplete research…).
 */
export async function approveMessagesInCampaign(
  uid: string,
  campaignId: string | null,
  ids: string[],
): Promise<number> {
  const result = await approveMessages(uid, { scope: "selected", ids, campaignId });
  if (result.counts.approved === 0) {
    const first = result.skipped[0]?.reason;
    throw new BulkApproveError(
      first
        ? `${bulkApprovalSummaryText(result)} First reason: ${first}`
        : "None of those emails were eligible for approval, so nothing was approved.",
    );
  }
  return result.counts.approved;
}

// ---------------------------------------------------------------------------
// Replies & Suppressions & SendLogs
// ---------------------------------------------------------------------------

function mapReply(id: string, data: Record<string, unknown>): Reply {
  return {
    id,
    ownerId: String(data.ownerId ?? ""),
    lead_id: data.lead_id ? String(data.lead_id) : null,
    thread_id: data.thread_id ? String(data.thread_id) : null,
    gmail_id: String(data.gmail_id ?? ""),
    from_email: data.from_email ? String(data.from_email) : null,
    subject: data.subject ? String(data.subject) : null,
    snippet: data.snippet ? String(data.snippet) : null,
    body: data.body ? String(data.body) : null,
    received_at: data.received_at ? String(data.received_at) : null,
    classification: String(data.classification ?? "other"),
    summary: data.summary ? String(data.summary) : null,
    recommended_action: data.recommended_action ? String(data.recommended_action) : null,
    draft_reply: data.draft_reply ? String(data.draft_reply) : null,
    handled: Boolean(data.handled),
    created_at: tsToIso(data.createdAt),
    updated_at: tsToIso(data.updatedAt),
  };
}

export async function listReplies(uid: string): Promise<Reply[]> {
  const path = `users/${uid}/replies`;
  try {
    const snap = await getDocs(query(collection(db, path), where("ownerId", "==", uid)), {
      columns: listColumns("replies"),
      order: "created_at.desc",
      limit: MAX_LIST_LIMIT,
      paginateAll: true,
    });
    return snap.docs
      .map((d) => mapReply(d.id, d.data()))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  } catch (err) {
    handleDataError(err, OperationType.LIST, path);
  }
}

/** Reply rows without the full email body, for counters and badges. */
/**
 * Delete reply records. The Gmail messages are untouched, but the inbox sync
 * would otherwise re-import everything still inside its 21-day window, so each
 * deletion is also recorded as a dismissal keyed by Gmail message id.
 */
export async function deleteReplies(
  uid: string,
  replies: { id: string; gmail_id?: string | null }[],
): Promise<number> {
  const unique = replies.filter((reply) => reply.id);
  if (unique.length === 0) return 0;
  const path = `users/${uid}/replies`;
  try {
    for (let i = 0; i < unique.length; i += 100) {
      const batch = writeBatch(db);
      for (const reply of unique.slice(i, i + 100)) {
        batch.delete(doc(db, "users", uid, "replies", reply.id));
      }
      await batch.commit();
    }
    for (const reply of unique) {
      await writeAuditLog(uid, "reply_deleted", "reply", reply.gmail_id || reply.id);
    }
    return unique.length;
  } catch (err) {
    handleDataError(err, OperationType.DELETE, path);
    return 0;
  }
}

/** Gmail ids whose reply record was deleted, so the inbox sync leaves them out. */
export async function listDismissedReplyIds(uid: string): Promise<Set<string>> {
  const path = `users/${uid}/auditLogs`;
  try {
    const snap = await getDocs(query(collection(db, path), where("ownerId", "==", uid)), {
      columns: ["id", "action", "entity_id", "created_at"],
      order: "created_at.desc",
      limit: 500,
    });
    const ids = new Set<string>();
    for (const d of snap.docs) {
      const row = d.data();
      if (row.action === "reply_deleted" && row.entity_id) ids.add(String(row.entity_id));
    }
    return ids;
  } catch {
    // A missing audit read must not stop an inbox sync.
    return new Set();
  }
}

export async function listReplyIndex(uid: string): Promise<Reply[]> {
  const path = `users/${uid}/replies`;
  try {
    const snap = await getDocs(query(collection(db, path), where("ownerId", "==", uid)), {
      columns: ["id", "lead_id", "classification", "handled", "received_at", "created_at"],
      order: "created_at.desc",
      limit: MAX_LIST_LIMIT,
      paginateAll: true,
    });
    return snap.docs.map((d) => mapReply(d.id, d.data()));
  } catch (err) {
    handleDataError(err, OperationType.LIST, path);
  }
}

export async function recordReply(
  uid: string,
  input: {
    lead_id: string | null;
    thread_id: string | null;
    gmail_id: string;
    from_email: string | null;
    subject: string | null;
    snippet: string | null;
    body: string | null;
    received_at: string | null;
    classification: string;
    summary: string | null;
    recommended_action: string | null;
    draft_reply: string | null;
  },
): Promise<string> {
  const id = sanitizeId(input.gmail_id, "rep");
  const path = `users/${uid}/replies/${id}`;
  const ref = doc(db, "users", uid, "replies", id);
  try {
    const existing = await getDoc(ref);
    if (existing.exists()) return id;
    await setDoc(ref, {
      ownerId: uid,
      lead_id: input.lead_id ?? null,
      thread_id: clampStr(input.thread_id, 200),
      gmail_id: clampReqStr(input.gmail_id, 200, id),
      from_email: clampStr(input.from_email, 320),
      subject: clampStr(input.subject, 300),
      snippet: clampStr(input.snippet, 1000),
      body: clampStr(input.body, 16000),
      received_at: clampStr(input.received_at, 64),
      classification: input.classification,
      summary: clampStr(input.summary, 2000),
      recommended_action: clampStr(input.recommended_action, 1000),
      draft_reply: clampStr(input.draft_reply, 6000),
      handled: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return id;
  } catch (err) {
    handleDataError(err, OperationType.CREATE, path);
  }
}

export async function updateReplyHandled(uid: string, id: string, handled: boolean): Promise<void> {
  const path = `users/${uid}/replies/${id}`;
  try {
    await updateDoc(doc(db, "users", uid, "replies", id), {
      handled,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleDataError(err, OperationType.UPDATE, path);
  }
}

export async function listSuppressions(uid: string): Promise<Suppression[]> {
  const path = `users/${uid}/suppressions`;
  try {
    const snap = await getDocs(query(collection(db, path), where("ownerId", "==", uid)), {
      limit: MAX_LIST_LIMIT,
      paginateAll: true,
    });
    return snap.docs
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          email: String(data.email ?? ""),
          reason: String(data.reason ?? ""),
          created_at: tsToIso(data.createdAt),
          updated_at: tsToIso(data.updatedAt),
        };
      })
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  } catch (err) {
    handleDataError(err, OperationType.LIST, path);
  }
}

export async function addSuppression(uid: string, email: string, reason: string): Promise<void> {
  const normalized = email.trim().toLowerCase();
  if (!normalized || normalized.length < 3) throw new Error("Enter a valid email address.");
  const id = sanitizeId(normalized, "sup");
  const path = `users/${uid}/suppressions/${id}`;
  const ref = doc(db, "users", uid, "suppressions", id);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        email: clampReqStr(normalized, 320, normalized),
        reason: clampReqStr(reason, 400, "Added manually"),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        reason: clampReqStr(reason, 400, "Updated suppression"),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleDataError(err, OperationType.WRITE, path);
  }
}

export async function removeSuppression(uid: string, email: string): Promise<void> {
  const id = sanitizeId(email.trim().toLowerCase(), "sup");
  const path = `users/${uid}/suppressions/${id}`;
  try {
    await deleteDoc(doc(db, "users", uid, "suppressions", id));
  } catch (err) {
    handleDataError(err, OperationType.DELETE, path);
  }
}

export async function listSendLogs(uid: string): Promise<SendLog[]> {
  const path = `users/${uid}/sendLogs`;
  try {
    const snap = await getDocs(query(collection(db, path), where("ownerId", "==", uid)), {
      columns: ["id", "lead_id", "message_id", "status", "at", "created_at"],
      order: "created_at.desc",
      limit: 500,
    });
    return snap.docs
      .map((d): SendLog => {
        const data = d.data();
        return {
          id: d.id,
          lead_id: String(data.lead_id ?? ""),
          message_id: String(data.message_id ?? ""),
          status: data.status === "failed" ? "failed" : "sent",
          at: String(data.at ?? tsToIso(data.createdAt)),
          created_at: tsToIso(data.createdAt),
        };
      })
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  } catch (err) {
    handleDataError(err, OperationType.LIST, path);
  }
}

export async function getSendQuotaState(uid: string, settings: Settings): Promise<{
  sendsTodayCount: number;
  lastSendMs: number | null;
}> {
  const logs = await listSendLogs(uid);
  const { startOfLocalDayUtc } = getLocalSendParts(settings);
  let sendsTodayCount = 0;
  let lastSendMs: number | null = null;
  for (const log of logs) {
    if (log.status !== "sent") continue;
    const ms = new Date(log.at).getTime();
    if (Number.isNaN(ms)) continue;
    if (ms >= startOfLocalDayUtc) sendsTodayCount += 1;
    if (lastSendMs === null || ms > lastSendMs) lastSendMs = ms;
  }
  return { sendsTodayCount, lastSendMs };
}

// ---------------------------------------------------------------------------
// Composite Loaders & Subscriptions
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Email open tracking
// ---------------------------------------------------------------------------

function mapOpen(id: string, data: Record<string, unknown>): EmailOpen {
  return {
    id,
    ownerId: String(data.ownerId ?? ""),
    message_id: String(data.message_id ?? ""),
    lead_id: data.lead_id ? String(data.lead_id) : null,
    opened_at: data.opened_at ? String(data.opened_at) : tsToIso(data.createdAt),
    user_agent: data.user_agent ? String(data.user_agent) : null,
  };
}

export async function listOpenEvents(uid: string): Promise<EmailOpen[]> {
  const path = "tracking";
  try {
    const snap = await getDocs(query(collection(db, path), where("ownerId", "==", uid)), {
      columns: ["id", "message_id", "lead_id", "opened_at"],
      order: "opened_at.desc",
      limit: MAX_LIST_LIMIT,
      paginateAll: true,
    });
    return snap.docs
      .map((d) => mapOpen(d.id, d.data()))
      .sort((a, b) => a.opened_at.localeCompare(b.opened_at));
  } catch (err) {
    handleDataError(err, OperationType.LIST, path);
    return [];
  }
}

/**
 * Delete every recorded open, so the Opened column and its notifications start
 * from empty. New opens are still recorded afterwards; only the history goes.
 */
export async function clearOpenEvents(uid: string): Promise<number> {
  const path = "tracking";
  try {
    const snap = await getDocs(query(collection(db, path), where("ownerId", "==", uid)), {
      columns: ["id"],
      limit: MAX_LIST_LIMIT,
      paginateAll: true,
    });
    const docs = snap.docs;
    // One write per 100 rows: the API applies batch ops in sequence, so a
    // single 5,000-op request would time out before it finished.
    for (let i = 0; i < docs.length; i += 100) {
      const batch = writeBatch(db);
      for (const openDoc of docs.slice(i, i + 100)) batch.delete(openDoc.ref);
      await batch.commit();
    }
    if (docs.length) await writeAuditLog(uid, "open_history_cleared", "tracking", "all", { count: docs.length });
    return docs.length;
  } catch (err) {
    handleDataError(err, OperationType.DELETE, path);
    return 0;
  }
}

/**
 * Subscribes to new email-open events for `uid`.
 *
 * The underlying store has no push subscriptions, so the listener polls
 * `/api/data?table=email_opens` every 15s and replays the full result each
 * tick. To avoid re-firing old opens, the subscriber keeps the most recent
 * snapshot and only emits events strictly newer than that snapshot.
 */
export function subscribeOpenEvents(
  uid: string,
  onOpen: (events: EmailOpen[], latest: EmailOpen | null) => void,
): () => void {
  let last: EmailOpen[] = [];
  let active = true;

  const tick = () => {
    if (!active) return;
    if (typeof document !== "undefined" && document.hidden) return;
    getDocs(query(collection(db, "tracking"), where("ownerId", "==", uid)), {
      columns: ["id", "message_id", "lead_id", "opened_at"],
      order: "opened_at.desc",
      limit: 50,
      force: true,
    })
      .then((snap) =>
        snap.docs
          .map((d) => mapOpen(d.id, d.data()))
          .sort((a, b) => a.opened_at.localeCompare(b.opened_at)),
      )
      .then((current) => {
        if (!active) return;

        // Only emit events newer than what we last handed to the caller, but
        // always report the newest row: the notification menu needs to know
        // whether anything is still unread.
        const cutoff = last.length ? last[last.length - 1].opened_at : "";
        const next = current.filter((e) => e.opened_at > cutoff);
        last = current;
        onOpen(next, current.length ? current[current.length - 1] : null);
      })
      .catch((err) => {
        if (active) handleDataError(err, OperationType.LIST, "tracking");
      });
  };

  // Prime the baseline immediately, then poll once a minute while visible.
  tick();
  const timer = setInterval(tick, 120_000);
  const onVisible = () => {
    if (!document.hidden) tick();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);

  return () => {
    active = false;
    clearInterval(timer);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
  };
}

/**
 * True when the workspace has no knowledge at all.
 *
 * The dashboard only needs to know whether knowledge exists, and the master
 * document can be hundreds of kilobytes. Reading its content to render a
 * checkmark was the single heaviest query on the home screen.
 */
export async function getKnowledgePresence(uid: string): Promise<boolean> {
  try {
    const [entries, sources] = await Promise.all([
      getDocs(query(collection(db, `users/${uid}/knowledge`), where("ownerId", "==", uid)), {
        columns: ["id", "is_master", "category"],
      }),
      getDocs(query(collection(db, `users/${uid}/knowledgeSources`), where("ownerId", "==", uid)), {
        columns: ["id"],
      }),
    ]);
    const userKnowledgeDocs = entries.docs.filter((d) => {
      const cat = String(d.data().category ?? "");
      return (
        !cat.startsWith("growth_advisor_") &&
        !cat.startsWith("system_onboarding_") &&
        !cat.startsWith("system_kb_")
      );
    });
    return userKnowledgeDocs.length === 0 && sources.docs.length === 0;
  } catch (err) {
    handleDataError(err, OperationType.LIST, `users/${uid}/knowledge`);
  }
}

export async function loadDashboardBundle(uid: string) {
  const [leads, campaigns, messages, replies, sendLogs, auditLogs, knowledgeEmpty, settings, opens] =
    await Promise.all([
      listLeadIndex(uid),
      listCampaigns(uid),
      listMessageIndex(uid),
      listReplyIndex(uid),
      listSendLogs(uid),
      listAuditLogs(uid),
      getKnowledgePresence(uid),
      getSettings(uid),
      listOpenEvents(uid),
    ]);

  const stats = computeDashboardStats({
    leads,
    campaigns,
    messages,
    replies,
    sendLogs,
    auditLogs,
    opens,
  });

  // The dashboard's send-window note: what the clocks say about the emails that
  // are already approved or queued, computed locally and never guessed.
  const userTimeZone =
    typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone : "UTC";
  const inFlightLeadIds = new Set(
    messages.filter((m) => m.status === "approved" || m.status === "scheduled").map((m) => m.lead_id),
  );
  const campaignMap = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
  const windowLeads = leads
    .filter((lead) => inFlightLeadIds.has(lead.id))
    .map((lead) => ({
      ...lead,
      campaign: lead.campaign_id ? campaignMap.get(lead.campaign_id) ?? null : null,
    }));
  const sendWindow = evaluateSendTiming(windowLeads, userTimeZone);
  // Only speaks up once the account has real results behind it. Same
  // dataset as the figures: real replies + first opens of verified sends,
  // so the sample can never exceed sends + replies.
  const bestTime = bestSendTimeInsight(
    { replies: replies.filter(isNonBounceReply), opens: stats.engagement.firstOpens },
    userTimeZone,
  );
  const nextScheduledAt =
    messages
      .filter((m) => m.status === "scheduled" && m.scheduled_for)
      .map((m) => m.scheduled_for as string)
      .sort()[0] ?? null;
  const dueScheduledCount = messages.filter(
    (m) => m.status === "scheduled" && Boolean(m.scheduled_for) && new Date(m.scheduled_for as string).getTime() <= Date.now(),
  ).length;

  return {
    ...stats,
    settings,
    knowledgeEmpty,
    // First opens of verified sends only — chart and figures share one basis.
    opens: stats.engagement.firstOpens,
    sendWindow,
    nextScheduledAt,
    dueScheduledCount,
    userTimeZone,
    bestTime,
  };
}

export async function loadAnalyticsBundle(uid: string) {
  const [leads, campaigns, messages, replies] = await Promise.all([
    listLeadIndex(uid),
    listCampaigns(uid),
    listMessageIndex(uid),
    listReplyIndex(uid),
  ]);
  return computeAnalyticsMetrics({ leads, campaigns, messages, replies });
}

export async function loadFollowupsBundle(uid: string) {
  const [leads, campaigns, messages, replies] = await Promise.all([
    listLeads(uid),
    listCampaigns(uid),
    listMessages(uid),
    listReplies(uid),
  ]);
  const due = findFollowupCandidatesFromData({ leads, campaigns, messages, replies, limit: 50 }).map(
    (c) => ({
      leadId: c.lead.id,
      business: c.lead.business,
      email: c.lead.email,
      industry: c.lead.industry,
      score: c.lead.score,
      campaignId: c.campaign.id,
      campaignName: c.campaign.name,
      step: c.step,
      daysSince: c.daysSince,
      lastContactedAt: c.lead.last_contacted_at,
    }),
  );
  const leadMap = new Map(leads.map((l) => [l.id, l]));
  const drafted = messages
    .filter((m) => m.kind === "followup" && (m.status === "pending_approval" || m.status === "approved"))
    .map((m) => {
      const lead = leadMap.get(m.lead_id);
      return {
        id: m.id,
        subject: m.subject,
        body: m.body,
        status: m.status,
        step: m.step,
        business: lead?.business ?? null,
        lead_email: lead?.email ?? null,
        created_at: m.created_at,
      };
    });
  const followupsSent = messages.filter((m) => m.kind === "followup" && m.status === "sent").length;
  return { due, drafted, followupsSent };
}

export async function loadFollowupBoard(uid: string) {
  const [leads, campaigns, messages, replies] = await Promise.all([
    listLeads(uid),
    listCampaigns(uid),
    listMessages(uid),
    listReplies(uid),
  ]);
  return buildFollowupBoard({ leads, campaigns, messages, replies });
}

export function subscribeBadgeCounts(
  uid: string,
  onChange: (counts: {
    review: number;
    replies: number;
    followups: number;
    latestReplyAt: string;
  }) => void,
) {
  let active = true;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastKey = "";
  const tick = async () => {
    if (!active) return;
    if (typeof document !== "undefined" && document.hidden) { schedule(); return; }
    try {
      // One bundled badges invocation (was four parallel /api/data calls).
      const bundle = await authedGet<{
        review: number; replies: number; followups: number; latestReplyAt: string;
      }>("/api/data?badges=1");
      const { review, replies, followups, latestReplyAt } = bundle;
      failures = 0;
      const key = `${review}|${replies}|${followups}|${latestReplyAt}`;
      if (active && key !== lastKey) { lastKey = key; onChange({ review, replies, followups, latestReplyAt }); }
    } catch { failures += 1; }
    schedule();
  };
  const schedule = () => {
    if (!active) return;
    timer = setTimeout(() => void tick(), Math.min(3 * 60_000 * 2 ** Math.min(failures, 3), 15 * 60_000));
  };
  const onRefresh = () => { if (timer) clearTimeout(timer); void tick(); };
  const onVisible = () => { if (!document.hidden) onRefresh(); };
  if (typeof window !== "undefined") {
    window.addEventListener("os:counts-refresh", onRefresh);
    document.addEventListener("visibilitychange", onVisible);
  }
  void tick();
  return () => {
    active = false;
    if (timer) clearTimeout(timer);
    if (typeof window !== "undefined") {
      window.removeEventListener("os:counts-refresh", onRefresh);
      document.removeEventListener("visibilitychange", onVisible);
    }
  };
}

// ---------------------------------------------------------------------------
// Growth Advisor persistence & execution
// ---------------------------------------------------------------------------

export async function getGrowthProfile(uid: string): Promise<GrowthProfile> {
  const docId = `growth_advisor_profile_${uid}`;
  try {
    const snap = await getDoc(doc(db, "users", uid, "knowledge", docId));
    if (!snap.exists()) return { ...EMPTY_GROWTH_PROFILE };
    const raw = JSON.parse(String(snap.data().content ?? "{}")) as Partial<GrowthProfile>;
    return {
      whoYouAre: String(raw.whoYouAre ?? ""),
      whatYouSell: String(raw.whatYouSell ?? ""),
      industry: String(raw.industry ?? ""),
      offer: String(raw.offer ?? ""),
      priceRange: String(raw.priceRange ?? ""),
      location: String(raw.location ?? ""),
      idealCustomer: String(raw.idealCustomer ?? ""),
      updatedAt: raw.updatedAt ? String(raw.updatedAt) : undefined,
    };
  } catch (err) {
    // A load failure must not pose as an empty profile the user then
    // overwrites by saving.
    handleDataError(err, OperationType.GET, `users/${uid}/knowledge/${docId}`);
  }
}

export async function saveGrowthProfile(uid: string, profile: GrowthProfile): Promise<GrowthProfile> {
  const docId = `growth_advisor_profile_${uid}`;
  const path = `users/${uid}/knowledge/${docId}`;
  const next: GrowthProfile = {
    ...profile,
    updatedAt: new Date().toISOString(),
  };
  try {
    const ref = doc(db, "users", uid, "knowledge", docId);
    const snap = await getDoc(ref);
    const serialized = JSON.stringify(next);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        category: "growth_advisor_profile",
        title: "Growth Advisor Business Profile",
        content: serialized,
        sort: 999,
        is_master: false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        category: "growth_advisor_profile",
        content: serialized,
        updatedAt: serverTimestamp(),
      });
    }
    return next;
  } catch (err) {
    handleDataError(err, OperationType.WRITE, path);
  }
}

export async function getGrowthAdvisorReport(uid: string): Promise<GrowthAdvisorReport | null> {
  const docId = `growth_advisor_report_${uid}`;
  try {
    const snap = await getDoc(doc(db, "users", uid, "knowledge", docId));
    if (!snap.exists()) return null;
    const raw = JSON.parse(String(snap.data().content ?? "null")) as GrowthAdvisorReport | null;
    if (!raw || !Array.isArray(raw.recommendations)) return null;
    return raw;
  } catch (err) {
    handleDataError(err, OperationType.GET, `users/${uid}/knowledge/${docId}`);
  }
}

export async function saveGrowthAdvisorReport(uid: string, report: GrowthAdvisorReport): Promise<void> {
  const docId = `growth_advisor_report_${uid}`;
  const path = `users/${uid}/knowledge/${docId}`;
  try {
    const ref = doc(db, "users", uid, "knowledge", docId);
    const snap = await getDoc(ref);
    const serialized = JSON.stringify(report);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        category: "growth_advisor_report",
        title: "Growth Advisor Cached Research",
        content: serialized,
        sort: 999,
        is_master: false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        category: "growth_advisor_report",
        content: serialized,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleDataError(err, OperationType.WRITE, path);
  }
}

export async function clearGrowthAdvisorReport(uid: string): Promise<void> {
  const docId = `growth_advisor_report_${uid}`;
  try {
    await deleteDoc(doc(db, "users", uid, "knowledge", docId));
  } catch (err) {
    handleDataError(err, OperationType.DELETE, `users/${uid}/knowledge/${docId}`);
  }
}

export async function commitExecutedCampaign(
  uid: string,
  blueprint: ExecutedCampaignBlueprint,
): Promise<{ campaign: Campaign; leadsCreated: number; draftsCreated: number }> {
  const selectedProspects = blueprint.prospects.filter((p) => p.selected);
  const campaign = await createCampaign(uid, {
    name: blueprint.campaignName,
    instruction: `${blueprint.goal}\nAngle: ${blueprint.messagingAngle}\nLocation: ${blueprint.targetLocation}\nChannel: ${blueprint.channel}`,
    config: {
      services: blueprint.messagingAngle ? [blueprint.messagingAngle.slice(0, 100)] : ["Growth outreach"],
      target_industry: blueprint.targetIndustry || "General",
      objective: blueprint.goal,
      tone: "consultative",
      min_score: 65,
      lead_count: selectedProspects.length,
      send_limit: blueprint.schedule.dailyLimit,
      followup_days: blueprint.schedule.followupDays,
      auto_approve_initial: false,
      auto_approve_followups: false,
      require_approval: true,
      extra_instructions: `Channel: ${blueprint.channel}\nHook: ${blueprint.hook}\nCompliance: ${blueprint.complianceChecklist.join("; ")}`,
      summary: blueprint.goal,
    },
    sheetSource: "growth_advisor",
  });

  const existingLeads = await listLeads(uid, { force: true });
  const existingEmails = new Set(existingLeads.map((l) => l.email_norm).filter(Boolean));
  let leadsCreated = 0;
  let draftsCreated = 0;
  const nowIso = new Date().toISOString();

  for (const prospect of selectedProspects) {
    const emailNorm = normalizeEmail(prospect.email);
    if (emailNorm && existingEmails.has(emailNorm)) continue;
    if (emailNorm) existingEmails.add(emailNorm);

    const leadId = randomId("lead");
    const firstName = (prospect.contactName || "there").split(/\s+/)[0];
    await setDoc(doc(db, "users", uid, "leads", leadId), {
      ownerId: uid,
      campaign_id: campaign.id,
      business: clampStr(prospect.business, 240),
      contact_name: clampStr(prospect.contactName, 160),
      role: clampStr(prospect.role, 160),
      email: emailNorm,
      email_norm: emailNorm,
      website: clampStr(normalizeWebsite(prospect.website), 500),
      phone: clampStr(prospect.phone, 64),
      location: clampStr(prospect.location, 200),
      industry: clampStr(prospect.industry, 160),
      notes: clampStr(
        `Buying Intent: ${prospect.buyingIntentScore}/100 (${prospect.buyingIntentLevel.toUpperCase()})\nReasoning: ${prospect.buyingIntentReasoning}\nCompliance: ${prospect.complianceNote}`,
        4000,
      ),
      extra: null,
      source: "growth_advisor",
      source_ref: clampStr(prospect.sourceUrl, 500),
      sheet_row: null,
      status: "qualified",
      score: prospect.buyingIntentScore,
      priority: prospect.buyingIntentLevel,
      score_reason: {
        score: prospect.buyingIntentScore,
        category: prospect.buyingIntentLevel,
        reasons: [
          prospect.buyingIntentReasoning,
          ...prospect.signals.map((s) => `${s.signal}: ${s.evidence}`),
        ].filter(Boolean),
        opportunity: blueprint.goal,
        value_tier: prospect.buyingIntentLevel,
        recommended_service: blueprint.messagingAngle || "Growth Offer",
      },
      research: {
        business_name_confirmed: true,
        industry: prospect.industry,
        summary: prospect.buyingIntentReasoning,
        website_status: prospect.website ? "reachable" : "no_site_known",
        website_facts: prospect.signals.map((s) => s.evidence).filter(Boolean),
        verified_facts: [
          ...(prospect.sourceUrl
            ? [{ fact: `Verified public profile on ${prospect.sourceDate}`, source: prospect.sourceUrl }]
            : []),
        ],
        findings: prospect.signals.map((s) => ({
          area: "Buying intent signal",
          observation: s.signal,
          severity: s.strength === "strong" ? "high" : s.strength === "moderate" ? "medium" : "low",
          evidence: s.evidence,
        })),
        inferences: [],
        opportunities: [
          {
            opportunity: blueprint.goal,
            service: blueprint.messagingAngle,
            rationale: prospect.buyingIntentReasoning,
          },
        ],
        recommended_angle: blueprint.messagingAngle,
        confidence: prospect.buyingIntentScore,
        insufficient_data: false,
        notes: `Sourced via Growth Advisor (${prospect.complianceNote})`,
        checked_at: nowIso,
        socials: prospect.socials ?? [],
        contact_source_urls: prospect.contactSourceUrls ?? [],
        verified_site_issues: prospect.verifiedSiteIssues ?? [],
        email_type: prospect.emailType,
        mx_verified: prospect.mxVerified,
        first_line: prospect.firstLine ? stripUnresolvedPlaceholders(prospect.firstLine) : undefined,
        contact_verification_status: "Verified",
      },
      research_at: nowIso,
      research_ok: true,
      manual_research: null,
      last_contacted_at: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await writeLeadEvent(uid, leadId, "growth_advisor_prospect_added", {
      campaignId: campaign.id,
      buyingIntentScore: prospect.buyingIntentScore,
    });
    leadsCreated += 1;

    if (emailNorm) {
      const subject = stripUnresolvedPlaceholders(
        (prospect.draftSubject || blueprint.subjectLine || "Quick question")
          .replace(/\{\{company\}\}/gi, prospect.business)
          .replace(/\{\{first_name\}\}/gi, firstName),
      );
      const body = stripUnresolvedPlaceholders(
        (prospect.draftBody || blueprint.sampleEmailBody || "")
          .replace(/\{\{company\}\}/gi, prospect.business)
          .replace(/\{\{first_name\}\}/gi, firstName),
      );
      if (body.trim()) {
        await createMessage(uid, {
          lead_id: leadId,
          campaign_id: campaign.id,
          step: 1,
          kind: "initial",
          subject,
          body,
          angle: blueprint.messagingAngle,
          rationale: prospect.buyingIntentReasoning,
          service: blueprint.targetIndustry,
          status: "pending_approval",
        });
        draftsCreated += 1;
      }
    }
  }

  await writeAuditLog(uid, "growth_advisor_executed", "campaign", campaign.id, {
    campaignName: campaign.name,
    leadsCreated,
    draftsCreated,
  });

  return { campaign, leadsCreated, draftsCreated };
}

// ---------------------------------------------------------------------------
// Onboarding & Structured Knowledge Base
// ---------------------------------------------------------------------------

export async function getOnboardingState(uid: string, user?: AppUser | null): Promise<OnboardingState> {
  const docId = `system_onboarding_${uid}`;
  const nowIso = new Date().toISOString();
  try {
    const snap = await getDoc(doc(db, "users", uid, "knowledge", docId));
    if (snap.exists()) {
      const parsed = JSON.parse(String(snap.data().content ?? "{}")) as Partial<OnboardingState>;
      const mergedAnswers = prefillAnswersFromUser(
        { ...DEFAULT_ONBOARDING_ANSWERS, ...(parsed.answers ?? {}) },
        user ?? null,
      );
      return {
        status:
          parsed.status === "completed" || parsed.status === "in_progress" || parsed.status === "not_started"
            ? parsed.status
            : "not_started",
        currentStep: typeof parsed.currentStep === "number" ? Math.max(1, Math.min(12, parsed.currentStep)) : 1,
        answers: mergedAnswers,
        startedAt: parsed.startedAt,
        updatedAt: parsed.updatedAt || nowIso,
        completedAt: parsed.completedAt,
      };
    }

    // No explicit onboarding record yet: distinguish brand-new Google sign-ups from
    // established returning accounts that already populated their workspace.
    const [knowledgeEmpty, campaigns, leads] = await Promise.all([
      getKnowledgePresence(uid),
      listCampaigns(uid),
      listLeadIndex(uid),
    ]);
    const isEstablishedAccount = !knowledgeEmpty || campaigns.length > 0 || leads.length > 0;

    return {
      status: isEstablishedAccount ? "completed" : "not_started",
      currentStep: isEstablishedAccount ? 12 : 1,
      answers: prefillAnswersFromUser({ ...DEFAULT_ONBOARDING_ANSWERS }, user ?? null),
      updatedAt: nowIso,
      completedAt: isEstablishedAccount ? nowIso : undefined,
    };
  } catch {
    return {
      status: "not_started",
      currentStep: 1,
      answers: prefillAnswersFromUser({ ...DEFAULT_ONBOARDING_ANSWERS }, user ?? null),
      updatedAt: nowIso,
    };
  }
}

export async function saveOnboardingState(uid: string, state: OnboardingState): Promise<OnboardingState> {
  const docId = `system_onboarding_${uid}`;
  const path = `users/${uid}/knowledge/${docId}`;
  const next: OnboardingState = {
    ...state,
    updatedAt: new Date().toISOString(),
  };
  try {
    const ref = doc(db, "users", uid, "knowledge", docId);
    const snap = await getDoc(ref);
    const serialized = JSON.stringify(next);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        category: "system_onboarding_state",
        title: "Onboarding Progress & Answers",
        content: serialized,
        sort: 999,
        is_master: false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        category: "system_onboarding_state",
        content: serialized,
        updatedAt: serverTimestamp(),
      });
    }
    return next;
  } catch (err) {
    handleDataError(err, OperationType.WRITE, path);
  }
}

export async function getStructuredKnowledgeBase(uid: string): Promise<StructuredKnowledgeBase | null> {
  const docId = `system_kb_structured_${uid}`;
  try {
    const snap = await getDoc(doc(db, "users", uid, "knowledge", docId));
    if (!snap.exists()) return null;
    const raw = JSON.parse(String(snap.data().content ?? "null")) as StructuredKnowledgeBase | null;
    if (!raw || !Array.isArray(raw.sections)) return null;
    return raw;
  } catch {
    return null;
  }
}

export async function saveStructuredKnowledgeBase(
  uid: string,
  kb: StructuredKnowledgeBase,
  authorNote = "Updated Knowledge Base",
): Promise<StructuredKnowledgeBase> {
  const docId = `system_kb_structured_${uid}`;
  const path = `users/${uid}/knowledge/${docId}`;
  const nowIso = new Date().toISOString();

  const snapshot: KnowledgeVersion = {
    id: randomId("kbv"),
    timestamp: nowIso,
    summary: `${kb.sections.length} sections · ${kb.missingGaps.length} gaps`,
    authorNote,
    sections: kb.sections.map((s) => ({ ...s })),
  };

  const nextVersions = [snapshot, ...(kb.versions ?? [])].slice(0, 25);
  const nextKb: StructuredKnowledgeBase = {
    ...kb,
    versions: nextVersions,
    updatedAt: nowIso,
  };

  try {
    const ref = doc(db, "users", uid, "knowledge", docId);
    const snap = await getDoc(ref);
    const serialized = JSON.stringify(nextKb);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        category: "system_kb_structured",
        title: "Structured Knowledge Base & History",
        content: serialized,
        sort: 999,
        is_master: false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        category: "system_kb_structured",
        content: serialized,
        updatedAt: serverTimestamp(),
      });
    }

    // Keep master_${uid} compiled cleanly so all downstream AI tools stay synced automatically.
    const compiledMaster = compileSectionsToMasterMarkdown(nextKb.sections);
    await saveMasterKnowledge(uid, compiledMaster);

    return nextKb;
  } catch (err) {
    handleDataError(err, OperationType.WRITE, path);
  }
}

export async function deleteAllUserProfileAndKnowledgeData(uid: string): Promise<void> {
  const [kSnap, sSnap] = await Promise.all([
    getDocs(query(collection(db, `users/${uid}/knowledge`), where("ownerId", "==", uid)), {
      includeInternal: true,
    }),
    getDocs(query(collection(db, `users/${uid}/knowledgeSources`), where("ownerId", "==", uid))),
  ]);
  invalidateKnowledgeBundleCache(uid);

  const batch = writeBatch(db);
  for (const d of kSnap.docs) {
    batch.delete(d.ref);
  }
  for (const d of sSnap.docs) {
    batch.delete(d.ref);
  }
  await batch.commit();
  await writeAuditLog(uid, "profile_and_knowledge_deleted", "knowledge", uid);
}
