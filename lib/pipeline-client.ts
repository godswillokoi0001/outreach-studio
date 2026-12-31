"use client";

import { normalizeEmail } from "./columns";
import { campaignDailyCap, sentTodayByCampaign } from "./campaign-cap";
import { invalidateDataCache } from "./db-client";
import { authedPost, errorMessage, isQuotaError, sleep } from "./client";
import { ensureWorkspaceToken } from "./workspace";
import {
  addSuppression,
  createMessage,
  formatKnowledgeDigest,
  getKnowledgeBundle,
  getLeadDetail,
  getSendQuotaState,
  getSettings,
  listCampaigns,
  listLeads,
  listDismissedReplyIds,
  listMessages,
  listReplies,
  listSuppressions,
  markMessageBlockedAuth,
  markMessageFailed,
  markMessageSending,
  recordReply,
  recordSendSuccess,
  updateLeadFields,
  updateMessageStatus,
  writeAuditLog,
  writeLeadEvent,
} from "./store";
import {
  checkSendingTierDeliverability,
  DEFAULT_CAMPAIGN_MIN_SCORE,
  evaluateLeadSendEligibility,
  findCancellableFollowupMessageIds,
  resolveUserSendingTier,
} from "./guardrails";
import { checkSendWindow, createRfcMessageId, findFollowupCandidatesFromData, sanitizeId } from "./outreach-utils";
import { isBounceOrDaemonMessage } from "./gmail-bounce";
import type { ComposedEmail } from "./compose";
import {
  COMPOSE_BATCH_DEFAULT,
  COMPOSE_CONCURRENCY,
  composeDuplicateSkips,
  composeQueueDiagnostics,
  normalizeComposeLimit,
  selectComposeQueue,
  type ComposeBatchProgress,
} from "./compose-batch";
import {
  hasStoredQualificationScore,
  QUALIFY_READY_STATUSES,
  qualifyQueueDiagnostics,
  selectQualifyQueue,
} from "./qualify-batch";
import type { ReplyAnalysis } from "./intelligence";
import type { Campaign, Lead, Message, QualificationResult, ResearchResult } from "./types";
import { statusAfterQualification } from "./qualification";
import { hasVerifiedEmail } from "./email-gate";
import { fallbackSuggestedReply, sanitizeSuggestedReply } from "./suggested-reply-fallback";
import { assessResearchCompleteness } from "./research-completeness";
import { hasCompleteResearch, researchQueueDiagnostics, sortResearchQueue } from "./research-batch";
import { buildResearchLeadPatch } from "./research-persist";

export interface BatchResult {
  processed: number;
  remaining: number;
  details: string[];
  errors: string[];
  waitSeconds?: number;
  info?: string;
}

export async function buildLiveKnowledgeDigest(uid: string): Promise<string> {
  const bundle = await getKnowledgeBundle(uid);
  const urlSources = bundle.sources
    .filter((s) => s.kind === "url" && s.url)
    .slice(0, 8)
    .map((s) => ({ id: s.id, url: s.url! }));

  let fetched: Record<string, string> = {};
  if (urlSources.length) {
    try {
      const res = await authedPost<{ results: Record<string, string> }>("/api/knowledge/fetch", {
        urls: urlSources,
      });
      fetched = res.results ?? {};
    } catch {
      fetched = {};
    }
  }
  return formatKnowledgeDigest(bundle, fetched);
}

function scopeLeadsByCampaign(leads: Lead[], campaignId?: string): Lead[] {
  if (!campaignId) return leads;
  return leads.filter((l) => l.campaign_id === campaignId);
}

/**
 * Deterministic draft row id. Re-running a batch after an interruption upserts
 * the same draft instead of piling up duplicate messages for one prospect.
 */
export function composeDraftMessageId(
  leadId: string,
  campaignId: string | null | undefined,
  kind: "initial" | "followup",
  step: number,
): string {
  return sanitizeId(`${leadId}_${campaignId ?? "nocampaign"}_${kind}_${step}`, "draft");
}

export interface PreservedDraft {
  leadId: string;
  campaignId: string;
  step: number;
  kind: "initial" | "followup";
  subject: string;
  body: string;
  angle: string;
  rationale: string;
  service: string;
  preservedAt: string;
}

const PRESERVED_DRAFT_KEY = "knowrevo_preserved_drafts_v1";

/** Drafts whose model call succeeded but whose database save failed. */
export function readPreservedDrafts(): PreservedDraft[] {
  try {
    if (typeof window === "undefined" || !window.localStorage) return [];
    const raw = window.localStorage.getItem(PRESERVED_DRAFT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as PreservedDraft[]) : [];
  } catch {
    return [];
  }
}

function writePreservedDrafts(list: PreservedDraft[]): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (list.length === 0) window.localStorage.removeItem(PRESERVED_DRAFT_KEY);
    else window.localStorage.setItem(PRESERVED_DRAFT_KEY, JSON.stringify(list.slice(0, 50)));
  } catch {
    /* storage full or blocked: the in-memory return still reports the draft */
  }
}

/** Preserve generated content so a database failure never discards a draft. */
export function preserveGeneratedDraft(draft: Omit<PreservedDraft, "preservedAt">): PreservedDraft {
  const entry: PreservedDraft = { ...draft, preservedAt: new Date().toISOString() };
  const existing = readPreservedDrafts().filter(
    (row) =>
      !(
        row.leadId === entry.leadId &&
        row.campaignId === entry.campaignId &&
        row.kind === entry.kind &&
        row.step === entry.step
      ),
  );
  writePreservedDrafts([entry, ...existing]);
  return entry;
}

function clearPreservedDraft(draft: Pick<PreservedDraft, "leadId" | "campaignId" | "kind" | "step">): void {
  writePreservedDrafts(
    readPreservedDrafts().filter(
      (row) =>
        !(
          row.leadId === draft.leadId &&
          row.campaignId === draft.campaignId &&
          row.kind === draft.kind &&
          row.step === draft.step
        ),
    ),
  );
}

/**
 * Save drafts that were generated earlier but failed to persist. Runs before a
 * new batch so recovery needs no special screen or manual copy-paste.
 */
async function flushPreservedDrafts(uid: string, limit = 20): Promise<number> {
  const pending = readPreservedDrafts();
  let saved = 0;
  for (const draft of pending.slice(0, limit)) {
    try {
      await createMessage(uid, {
        id: composeDraftMessageId(draft.leadId, draft.campaignId, draft.kind, draft.step),
        lead_id: draft.leadId,
        campaign_id: draft.campaignId || null,
        step: draft.step,
        kind: draft.kind,
        subject: draft.subject,
        body: draft.body,
        angle: draft.angle,
        rationale: draft.rationale,
        service: draft.service,
        status: "pending_approval",
      });
      await updateLeadFields(uid, draft.leadId, { status: "email_generated" }).catch(() => undefined);
      await writeLeadEvent(uid, draft.leadId, "email_composed", {
        step: draft.step,
        recovered_save: true,
      }).catch(() => undefined);
      clearPreservedDraft(draft);
      saved += 1;
    } catch {
      // Stays in the recovery queue for the next run.
    }
  }
  return saved;
}

export async function runResearchBatch(
  uid: string,
  campaignId?: string,
  limit = 2,
): Promise<BatchResult> {
  const [allLeads, settings, knowledge] = await Promise.all([
    listLeads(uid),
    getSettings(uid),
    buildLiveKnowledgeDigest(uid),
  ]);
  const scoped = scopeLeadsByCampaign(allLeads, campaignId);
  // Shared priority queue: verified incomplete/not-researched first, then
  // unverified incomplete, then stale refreshes. The old queued_research-only
  // filter starved verified new/needs_research leads forever.
  const queue = sortResearchQueue(scoped);
  const diagnostics = researchQueueDiagnostics(scoped);
  const batch = queue.slice(0, Math.max(0, limit));
  const details: string[] = [];
  const errors: string[] = [];
  let processed = 0;

  for (let i = 0; i < batch.length; i++) {
    const lead = batch[i];
    try {
      const { research } = await authedPost<{ research: ResearchResult }>("/api/ai/research", {
        lead,
        knowledge,
        model: settings.model,
      });
      const insufficient = Boolean(research.insufficient_data);
      // research_ok means complete + sourced evidence, not merely
      // "the AI call returned something".
      const complete = assessResearchCompleteness({
        research,
        researchAt: research.checked_at ?? null,
      }).complete;
      const built = buildResearchLeadPatch({
        lead,
        research,
        researchAt: research.checked_at ?? new Date().toISOString(),
        complete,
      });
      await updateLeadFields(uid, lead.id, {
        research: built.lead.research,
        research_at: built.lead.research_at,
        research_ok: complete,
        // Email gate: unverified/missing contact => needs_contact (not
        // disqualified, not qualified, not drafted). Proved blank fields
        // (website/industry/decision-maker) save with the research.
        status: research.kill_switch_triggered ? "disqualified" : built.status,
        ...(built.patch.website !== undefined
          ? { website: built.patch.website as string }
          : {}),
        ...(built.patch.industry !== undefined
          ? { industry: built.patch.industry as string }
          : {}),
        ...(built.patch.contact_name !== undefined
          ? { contact_name: built.patch.contact_name as string }
          : {}),
        ...(built.patch.role !== undefined ? { role: built.patch.role as string } : {}),
      });
      await writeLeadEvent(uid, lead.id, "researched", {
        confidence: research.confidence,
        insufficient_data: insufficient,
      });
      processed += 1;
      details.push(`${lead.business ?? lead.email ?? "Prospect"} researched (${research.confidence}/100)`);
      if (i < batch.length - 1) await sleep(900);
    } catch (err) {
      const msg = errorMessage(err);
      errors.push(`${lead.business ?? lead.email ?? lead.id}: ${msg}`);
      if (isQuotaError(err)) break;
    }
  }

  if (processed > 0) {
    await writeAuditLog(uid, "research_batch", "campaign", campaignId ?? "all", { processed });
  }

  return {
    processed,
    remaining: Math.max(0, queue.length - batch.length),
    details,
    errors,
    info: diagnostics.summary,
  };
}

export async function runQualifyBatch(
  uid: string,
  campaignId?: string,
  limit = 3,
): Promise<BatchResult> {
  const [allLeads, campaigns, settings, knowledge] = await Promise.all([
    listLeads(uid),
    listCampaigns(uid),
    getSettings(uid),
    buildLiveKnowledgeDigest(uid),
  ]);
  const campaignMap = new Map<string, Campaign>(campaigns.map((c) => [c.id, c]));
  const minScoreForLead = (lead: Lead) => {
    const campaign = lead.campaign_id ? campaignMap.get(lead.campaign_id) : undefined;
    return campaign?.config.min_score ?? settings.min_score ?? DEFAULT_CAMPAIGN_MIN_SCORE;
  };
  const diagnostics = qualifyQueueDiagnostics({ leads: allLeads, campaignId, minScoreForLead });
  const scoped = scopeLeadsByCampaign(allLeads, campaignId);
  const details: string[] = [];
  const errors: string[] = [];
  let processed = 0;
  let promoted = 0;
  let belowMinimum = 0;
  let needsResearch = 0;

  // Repair stranded passes first: a stored score at/above the current
  // minimum should already be qualified; no model call is needed.
  const strandedPasses = scoped.filter(
    (lead) =>
      QUALIFY_READY_STATUSES.has(lead.status) &&
      hasVerifiedEmail(lead) &&
      hasCompleteResearch(lead) &&
      hasStoredQualificationScore(lead) &&
      (lead.score ?? 0) >= minScoreForLead(lead),
  );
  for (const lead of strandedPasses.slice(0, limit)) {
    await updateLeadFields(uid, lead.id, { status: "qualified" });
    promoted += 1;
    processed += 1;
    details.push(`${lead.business ?? lead.email ?? "Prospect"}: ${lead.score}/100 (qualified)`);
  }

  const queue = selectQualifyQueue({
    leads: allLeads,
    campaignId,
    minScoreForLead,
    limit: Number.MAX_SAFE_INTEGER,
  });
  const batch = queue.slice(0, Math.max(0, limit - promoted));

  for (let i = 0; i < batch.length; i++) {
    const queued = batch[i];
    try {
      // List reads omit heavy research. Qualify must load the full row;
      // passing the list row made every lead look research-less and sent
      // newly verified prospects to needs_research without scoring.
      const lead = queued.research
        ? queued
        : (await getLeadDetail(uid, queued.id).catch(() => null)) ?? queued;
      const campaign = lead.campaign_id ? campaignMap.get(lead.campaign_id) : undefined;
      const cfg = campaign?.config ?? {
        services: ["Website redesign"],
        target_industry: lead.industry || "any",
        objective: "Start a conversation about improving their digital presence",
        tone: "conversational and professional",
        min_score: settings.min_score,
        lead_count: 10,
        send_limit: settings.campaign_limit,
        interval_seconds: settings.interval_seconds,
        followup_days: [4, 9],
        auto_approve_initial: false,
        auto_approve_followups: false,
        require_approval: true,
        identity: "company",
        extra_instructions: "",
      };
      const minScore = minScoreForLead(lead);
      const { qualification } = await authedPost<{ qualification: QualificationResult }>(
        "/api/ai/qualify",
        {
          lead,
          research: lead.research,
          campaign: cfg,
          minScore,
          knowledge,
          model: settings.model,
        },
      );
      const nextStatus = statusAfterQualification(qualification, minScore);
      await updateLeadFields(uid, lead.id, {
        score: qualification.score ?? lead.score ?? null,
        priority: qualification.category,
        score_reason: qualification,
        status: nextStatus,
      });
      await writeLeadEvent(uid, lead.id, "qualified", {
        score: qualification.score,
        category: qualification.category,
      });
      processed += 1;
      if (nextStatus === "qualified") promoted += 1;
      else if (nextStatus === "needs_research") needsResearch += 1;
      else if (nextStatus === "researched") belowMinimum += 1;
      details.push(
        qualification.score === null || qualification.score === undefined
          ? `${lead.business ?? lead.email ?? "Prospect"}: not scored (${nextStatus})`
          : `${lead.business ?? lead.email ?? "Prospect"}: ${qualification.score}/100 (${nextStatus === "researched" ? `below minimum ${minScore}` : nextStatus})`,
      );
      if (i < batch.length - 1) await sleep(900);
    } catch (err) {
      errors.push(`${queued.business ?? queued.email ?? queued.id}: ${errorMessage(err)}`);
      if (isQuotaError(err)) break;
    }
  }

  if (processed > 0) {
    await writeAuditLog(uid, "qualify_batch", "campaign", campaignId ?? "all", { processed });
  }

  const remaining = Math.max(0, queue.length - batch.length) +
    Math.max(0, strandedPasses.length - Math.min(limit, strandedPasses.length));
  const outcome = processed
    ? `Scored/promoted ${processed}: ${promoted} qualified, ${belowMinimum} below minimum, ${needsResearch} need more research.`
    : "No new prospects qualified.";
  return {
    processed,
    remaining,
    details,
    errors,
    info: `${outcome} ${diagnostics.summary}`,
  };
}

export interface ComposeBatchOptions {
  onProgress?: (progress: ComposeBatchProgress) => void;
  shouldStop?: () => boolean;
}

/**
 * Bulk write: one run drafts a safe large batch (default 25, up to 200)
 * with capped concurrency, live progress and a stop check between chunks.
 * Drafts save as they finish, so stopping/reloading loses nothing and a
 * re-run skips prospects who already have a live first email.
 */
export async function runComposeBatch(
  uid: string,
  campaignId?: string,
  limit: number = COMPOSE_BATCH_DEFAULT,
  options: ComposeBatchOptions = {},
): Promise<BatchResult> {
  const batchLimit = normalizeComposeLimit(limit);
  const [allLeads, campaigns, messages, suppressions, settings, knowledge] = await Promise.all([
    listLeads(uid),
    listCampaigns(uid),
    listMessages(uid),
    listSuppressions(uid),
    getSettings(uid),
    buildLiveKnowledgeDigest(uid),
  ]);
  const campaignMap = new Map<string, Campaign>(campaigns.map((c) => [c.id, c]));
  const suppressedSet = new Set(suppressions.map((s) => s.email.toLowerCase()));
  const queue = selectComposeQueue({ leads: allLeads, messages, campaignId, limit: Number.MAX_SAFE_INTEGER });
  const diagnostics = composeQueueDiagnostics({ leads: allLeads, messages, campaignId, limit: batchLimit });
  const details: string[] = [];
  const errors: string[] = [];
  let processed = 0;

  // Reconcile stranded progressed leads: "Email drafted"/approved with no
  // live initial draft (draft deleted held/failed) goes back to Qualified
  // so every screen tells the truth and Write regenerates the missing
  // email. Shared-inbox leads whose sibling holds the live draft are not
  // in the queue and are untouched. Deterministic draft ids make the
  // regeneration an upsert, never a duplicate.
  const stranded = queue.filter((lead) => lead.status !== "qualified");
  if (stranded.length > 0) {
    let repaired = 0;
    for (let i = 0; i < stranded.length; i += 10) {
      await Promise.all(
        stranded.slice(i, i + 10).map(async (lead) => {
          try {
            await updateLeadFields(uid, lead.id, { status: "qualified" });
            lead.status = "qualified";
            repaired += 1;
          } catch {
            /* queue eligibility no longer depends on the stale status */
          }
        }),
      );
    }
    if (repaired > 0) {
      details.push(
        `Repaired ${repaired} prospect${repaired === 1 ? "" : "s"} marked "Email drafted" with no draft — back to Qualified for regeneration.`,
      );
    }
  }

  for (const skip of composeDuplicateSkips({ leads: allLeads, messages, campaignId })) {
    details.push(skip.reason);
  }

  // First, retry saving any draft that was generated earlier but failed to save.
  const recovered = await flushPreservedDrafts(uid).catch(() => 0);
  if (recovered > 0) {
    processed += recovered;
    details.push(`Recovered and saved ${recovered} preserved draft${recovered === 1 ? "" : "s"}`);
  }

  const runnable: { lead: Lead; campaign: Campaign }[] = [];
  let examined = 0;
  // Examine in small parallel windows: loading 25-200 full lead rows one at
  // a time made large batches crawl before drafting even started.
  const examinedQueue: Lead[] = [];
  for (let i = 0; i < queue.length && examinedQueue.length < batchLimit + 50; i += 5) {
    if (options.shouldStop?.()) break;
    const window = queue.slice(i, i + 5);
    const loaded = await Promise.all(
      window.map(async (queued) =>
        queued.research ? queued : ((await getLeadDetail(uid, queued.id).catch(() => null)) ?? queued),
      ),
    );
    examinedQueue.push(...loaded);
    if (examinedQueue.length >= batchLimit) {
      // Enough candidates for this batch unless gates reject some; the gate
      // loop below stops at batchLimit runnable and reports the rest queued.
      // Keep a small buffer window already loaded, then stop loading.
      if (examinedQueue.length >= batchLimit + 25) break;
    }
  }
  for (const lead of examinedQueue) {
    if (runnable.length >= batchLimit) break;
    examined += 1;
    if (lead.email_norm && suppressedSet.has(lead.email_norm.toLowerCase())) {
      await updateLeadFields(uid, lead.id, { status: "suppressed" });
      details.push(`${lead.email_norm} skipped (suppressed)`);
      continue;
    }
    const campaign = lead.campaign_id ? campaignMap.get(lead.campaign_id) : undefined;
    if (!campaign) {
      errors.push(`${lead.business ?? lead.id}: assign prospect to a campaign first.`);
      continue;
    }
    // Phase 5 Hard Qualification Gate before drafting/queuing
    const gate = evaluateLeadSendEligibility({
      lead,
      campaign,
      minScore: campaign.config.min_score ?? settings.min_score ?? DEFAULT_CAMPAIGN_MIN_SCORE,
      senderEmail: settings.sender_email,
      suppressedEmails: suppressedSet,
    });
    if (!gate.eligible) {
      errors.push(`${lead.business ?? lead.email ?? lead.id}: ${gate.reason}`);
      if (gate.code === "SUPPRESSED") {
        await updateLeadFields(uid, lead.id, { status: "suppressed" });
      }
      continue;
    }
    runnable.push({ lead, campaign });
  }

  const targetTotal = runnable.length;
  let attempted = 0;
  let stopped = false;
  const reportProgress = (label?: string) => {
    options.onProgress?.({
      done: attempted,
      total: targetTotal,
      processed,
      errors: errors.length,
      remaining: Math.max(0, queue.length - examined) + Math.max(0, targetTotal - attempted),
      label,
    });
  };
  reportProgress(targetTotal ? `Writing 0 of ${targetTotal} emails…` : undefined);
  // Concurrency-capped (2 max, 300ms stagger) so large batches stay inside
  // provider rate limits. Each lead is independent: one provider or save
  // failure never stops the batch; Stop is honoured between chunks.
  for (let i = 0; i < runnable.length; i += COMPOSE_CONCURRENCY) {
    if (options.shouldStop?.()) {
      stopped = true;
      break;
    }
    const chunk = runnable.slice(i, i + COMPOSE_CONCURRENCY);
    await Promise.all(
      chunk.map(async ({ lead, campaign }, idx) => {
        if (idx > 0) await sleep(300);
        const label = lead.business ?? lead.email ?? lead.id;
        let composed: ComposedEmail;
        try {
          const res = await authedPost<{ composed: ComposedEmail }>("/api/ai/compose", {
            kind: "initial",
            lead,
            research: lead.research ?? null,
            campaign: campaign.config,
            settings,
            knowledge,
            model: settings.model,
          });
          composed = res.composed;
        } catch (err) {
          errors.push(`${label}: ${errorMessage(err)}`);
          attempted += 1;
          reportProgress(label);
          return;
        }
        // The model call succeeded. From here on a failure is a SAVE failure:
        // keep the generated copy and retry persisting it, never discard it.
        const msgStatus: Message["status"] = "pending_approval";
        const draftId = composeDraftMessageId(lead.id, campaign.id, "initial", 1);
        try {
          await createMessage(uid, {
            id: draftId,
            lead_id: lead.id,
            campaign_id: campaign.id,
            step: 1,
            kind: "initial",
            subject: composed.subject,
            body: composed.body,
            angle: composed.angle,
            rationale: composed.rationale,
            service: composed.service,
            status: msgStatus,
          });
        } catch (saveErr) {
          preserveGeneratedDraft({
            leadId: lead.id,
            campaignId: campaign.id,
            step: 1,
            kind: "initial",
            subject: composed.subject,
            body: composed.body,
            angle: composed.angle ?? "",
            rationale: composed.rationale ?? "",
            service: composed.service ?? "",
          });
          errors.push(
            `${label}: email was generated but could not be saved (${errorMessage(saveErr)}). Draft preserved and will be saved on the next run.`,
          );
          attempted += 1;
          reportProgress(label);
          return;
        }
        processed += 1;
        attempted += 1;
        details.push(`Drafted email for ${label}`);
        reportProgress(label);
        // The draft is saved. Bookkeeping failures must not hide that success.
        try {
          await updateLeadFields(uid, lead.id, { status: "email_generated" });
          await writeLeadEvent(uid, lead.id, "email_composed", { step: 1, status: msgStatus });
        } catch {
          /* the saved draft is the source of truth */
        }
      }),
    );
    if (i + COMPOSE_CONCURRENCY < runnable.length) await sleep(300);
  }

  if (processed > 0) {
    await writeAuditLog(uid, "compose_batch", "campaign", campaignId ?? "all", { processed });
  }

  const remaining =
    Math.max(0, queue.length - examined) + Math.max(0, targetTotal - attempted);
  const info = stopped
    ? `Stopped after writing ${processed} draft${processed === 1 ? "" : "s"} · ${remaining} still queued. Progress is saved.`
    : processed > 0
      ? `Wrote ${processed} new draft${processed === 1 ? "" : "s"}${remaining ? ` · ${remaining} still queued` : ""}.`
      : errors.length > 0
        ? `No new drafts written. ${errors[0]}`
        : `No new drafts written. ${diagnostics.summary}`;
  if (processed === 0 && errors.length === 0) details.push(diagnostics.summary);
  return { processed, remaining, details, errors, info };
}

export async function runFollowupsBatch(
  uid: string,
  campaignId?: string,
  limit = 2,
): Promise<BatchResult> {
  const [leads, campaigns, messages, replies, settings, knowledge] = await Promise.all([
    listLeads(uid),
    listCampaigns(uid),
    listMessages(uid),
    listReplies(uid),
    getSettings(uid),
    buildLiveKnowledgeDigest(uid),
  ]);

  const candidatesAll = findFollowupCandidatesFromData({
    leads: scopeLeadsByCampaign(leads, campaignId),
    campaigns,
    messages,
    replies,
    limit: 50,
  });
  const batch = candidatesAll.slice(0, limit);
  const details: string[] = [];
  const errors: string[] = [];
  let processed = 0;

  for (let i = 0; i < batch.length; i++) {
    const candidate = batch[i];
    const sentForLead = messages
      .filter((m) => m.lead_id === candidate.lead.id && m.status === "sent")
      .sort((a, b) => (b.sent_at ?? "").localeCompare(a.sent_at ?? ""));
    const original = sentForLead[0];
    if (!original) continue;

    try {
      const { composed } = await authedPost<{ composed: ComposedEmail }>("/api/ai/compose", {
        kind: "followup",
        lead: candidate.lead,
        research: candidate.lead.research,
        campaign: candidate.config,
        settings,
        knowledge,
        original,
        step: candidate.step,
        model: settings.model,
      });
      // Follow-ups wait in Awaiting approval exactly like initial emails.
      // A deterministic id makes a retry overwrite the same draft row instead
      // of creating a second follow-up for the prospect.
      const msgStatus: Message["status"] = "pending_approval";
      try {
        await createMessage(uid, {
          id: composeDraftMessageId(candidate.lead.id, candidate.campaign.id, "followup", candidate.step),
          lead_id: candidate.lead.id,
          campaign_id: candidate.campaign.id,
          step: candidate.step,
          kind: "followup",
          subject: composed.subject,
          body: composed.body,
          angle: composed.angle,
          rationale: composed.rationale,
          service: composed.service,
          status: msgStatus,
        });
      } catch (saveErr) {
        preserveGeneratedDraft({
          leadId: candidate.lead.id,
          campaignId: candidate.campaign.id,
          step: candidate.step,
          kind: "followup",
          subject: composed.subject,
          body: composed.body,
          angle: composed.angle ?? "",
          rationale: composed.rationale ?? "",
          service: composed.service ?? "",
        });
        errors.push(
          `${candidate.lead.business ?? candidate.lead.email ?? candidate.lead.id}: follow-up was generated but could not be saved (${errorMessage(saveErr)}). Draft preserved for safe retry.`,
        );
        continue;
      }
      processed += 1;
      try {
        await updateLeadFields(uid, candidate.lead.id, { status: "email_generated" });
        await writeLeadEvent(uid, candidate.lead.id, "followup_composed", { step: candidate.step });
      } catch {
        /* the saved draft is the source of truth */
      }
      details.push(`Follow-up #${candidate.step} prepared for ${candidate.lead.business ?? candidate.lead.email}`);
      if (i < batch.length - 1) await sleep(900);
    } catch (err) {
      errors.push(`${candidate.lead.business ?? candidate.lead.id}: ${errorMessage(err)}`);
      if (isQuotaError(err)) break;
    }
  }

  return {
    processed,
    remaining: Math.max(0, candidatesAll.length - batch.length),
    details,
    errors,
  };
}

export async function runSendBatch(
  uid: string,
  campaignId?: string,
  limit = 2,
): Promise<BatchResult> {
  if (!(await ensureWorkspaceToken())) {
    throw new Error("Connect Google (click 'Connect Google' in the top bar) before sending emails.");
  }
  // Sending must never work from a cached queue: another tab may have already
  // sent one of these, and a duplicate email cannot be undone.
  invalidateDataCache();

  const [leads, campaigns, messages, suppressions, settings] = await Promise.all([
    listLeads(uid),
    listCampaigns(uid),
    listMessages(uid),
    listSuppressions(uid),
    getSettings(uid),
  ]);

  const leadMap = new Map(leads.map((l) => [l.id, l]));
  const campaignMap = new Map(campaigns.map((c) => [c.id, c]));
  const suppressedSet = new Set(suppressions.map((s) => s.email.toLowerCase()));

  // Recover any message left in "sending" cleanly before counting queue
  const stuckSending = messages.filter(
    (m) => m.status === "sending" && m.rfc_message_id && (!campaignId || m.campaign_id === campaignId),
  );
  for (const m of stuckSending.slice(0, 5)) {
    const lead = leadMap.get(m.lead_id);
    if (!lead) continue;
    try {
      const { found } = await authedPost<{ found: { id: string; threadId: string } | null }>(
        "/api/workspace/gmail",
        { action: "findSentByRfc", rfcMessageId: m.rfc_message_id },
        { requireWorkspace: true },
      );
      if (found) {
        await recordSendSuccess(uid, m, lead, found.id, found.threadId);
      }
    } catch {
      // keep looking
    }
  }

  // An email is sendable when it is approved, or when it was scheduled and its
  // window has arrived. The scheduler writes one UTC instant per prospect, so a
  // mixed-timezone batch still lands in each local morning.
  const nowMs = Date.now();
  const dueScheduled = (m: Message): boolean =>
    m.status === "scheduled" &&
    Boolean(m.scheduled_for) &&
    new Date(m.scheduled_for as string).getTime() <= nowMs;

  const queue = messages.filter((m) => {
    if (m.status !== "approved" && !dueScheduled(m)) return false;
    if (campaignId && m.campaign_id !== campaignId) return false;
    if (m.campaign_id) {
      const camp = campaignMap.get(m.campaign_id);
      if (camp && camp.status !== "approved" && camp.status !== "running") return false;
    }
    return true;
  });
  // Scheduled sends first (oldest window first), then the immediate approvals.
  queue.sort((a, b) => {
    const aDue = dueScheduled(a) ? 1 : 0;
    const bDue = dueScheduled(b) ? 1 : 0;
    if (aDue !== bDue) return bDue - aDue;
    if (aDue && bDue) return String(a.scheduled_for).localeCompare(String(b.scheduled_for));
    return 0;
  });

  if (queue.length === 0) {
    const approvedSomewhere = messages.filter(
      (m) => m.status === "approved" && (!campaignId || m.campaign_id === campaignId),
    );
    const blockedByCampaign = approvedSomewhere.length > 0;
    return {
      processed: 0,
      remaining: 0,
      details: [],
      errors: [],
      info: blockedByCampaign
        ? "These emails are approved, but their campaign is not. Approve or resume the campaign first."
        : "No approved emails waiting to send.",
    };
  }

  // A due scheduled send is an explicit decision about the prospect's clock, so
  // it is never dropped just because the sender's own window has closed.
  const windowCheck = checkSendWindow(settings);
  const sendQueue = windowCheck.allowed ? queue : queue.filter(dueScheduled);
  if (sendQueue.length === 0) {
    return {
      processed: 0,
      remaining: 0,
      details: [],
      errors: [],
      info: `${windowCheck.reason} (Local time: ${windowCheck.localTime})`,
    };
  }

  const quota = await getSendQuotaState(uid, settings);
  const remainingDaily = settings.daily_limit - quota.sendsTodayCount;
  if (remainingDaily <= 0) {
    return {
      processed: 0,
      remaining: sendQueue.length,
      details: [],
      errors: [],
      info: `Daily send limit reached (${settings.daily_limit}/day).`,
    };
  }

  if (quota.lastSendMs) {
    const elapsedSec = Math.floor((Date.now() - quota.lastSendMs) / 1000);
    if (elapsedSec < settings.interval_seconds) {
      return {
        processed: 0,
        remaining: sendQueue.length,
        details: [],
        errors: [],
        waitSeconds: settings.interval_seconds - elapsedSec,
        info: `Respecting ${settings.interval_seconds}s send interval`,
      };
    }
  }

  const profile = await authedPost<{ emailAddress: string }>(
    "/api/workspace/gmail",
    { action: "profile" },
    { requireWorkspace: true },
  );
  const senderEmail = settings.sender_email?.trim() || profile.emailAddress;
  const sendingTier = resolveUserSendingTier(senderEmail);
  const tierQuotaCheck = checkSendingTierDeliverability({
    tier: sendingTier,
    configuredDailyLimit: settings.daily_limit,
    sendsTodayCount: quota.sendsTodayCount,
  });
  const effectiveRemainingDaily = tierQuotaCheck.effectiveDailyCap - quota.sendsTodayCount;
  if (effectiveRemainingDaily <= 0) {
    return {
      processed: 0,
      remaining: sendQueue.length,
      details: [],
      errors: [],
      info: `Daily send limit reached (${tierQuotaCheck.effectiveDailyCap}/day for ${sendingTier === "free_gmail_starter" ? "Free Gmail Starter" : "Custom Domain"}).`,
    };
  }

  // Per-campaign cap basis is verified sends TODAY (UTC), same as the
  // server scheduler — counting all-time sends permanently blocked a
  // campaign once its lifetime total reached the daily limit.
  const sentPerCampaign = sentTodayByCampaign(messages, Date.now());
  const sentLeadSteps = new Set<string>();
  for (const m of messages) {
    if (m.status === "sent") {
      sentLeadSteps.add(`${m.lead_id}:${m.kind}:${m.step}`);
    }
  }

  const batch = sendQueue.slice(0, Math.min(limit, effectiveRemainingDaily));
  const details: string[] = [];
  const errors: string[] = [];
  let processed = 0;

  for (let i = 0; i < batch.length; i++) {
    const msg = batch[i];
    const lead = leadMap.get(msg.lead_id);
    if (!lead?.email) {
      await markMessageFailed(uid, msg.id, "Prospect has no email address.");
      errors.push(`${lead?.business ?? msg.lead_id}: missing email address.`);
      continue;
    }
    const dupStepKey = `${lead.id}:${msg.kind}:${msg.step}`;
    if (sentLeadSteps.has(dupStepKey)) {
      await updateMessageStatus(uid, msg.id, "cancelled", {
        error: `Duplicate-send blocked: ${msg.kind} step ${msg.step} already sent to this prospect.`,
      });
      errors.push(`${lead.business ?? lead.email}: already sent (${msg.kind} step ${msg.step}).`);
      continue;
    }
    // Mandatory pre-send kill-switch for queued follow-ups: a reply, bounce or
    // opt-out that reached the account must stop the message, not race it.
    if (dueScheduled(msg) && msg.kind === "followup") {
      const suppressed = suppressedSet.has((lead.email_norm || lead.email || "").toLowerCase());
      const stoppedStatus = ["replied", "unsubscribed", "bounced", "suppressed", "converted"].includes(
        lead.status,
      );
      if (suppressed || stoppedStatus) {
        const reason =
          lead.status === "replied"
            ? "Stopped automatically — prospect replied"
            : "Stopped automatically — prospect opted out or bounced";
        await updateMessageStatus(uid, msg.id, "cancelled", { error: reason });
        details.push(`${lead.business ?? lead.email}: ${reason}`);
        continue;
      }
    }
    const camp = msg.campaign_id ? campaignMap.get(msg.campaign_id) ?? null : null;
    const gate = evaluateLeadSendEligibility({
      lead,
      campaign: camp,
      minScore: camp?.config.min_score ?? settings.min_score ?? DEFAULT_CAMPAIGN_MIN_SCORE,
      senderEmail,
      suppressedEmails: suppressedSet,
    });
    if (!gate.eligible) {
      await markMessageFailed(uid, msg.id, gate.reason ?? "Blocked by qualification/deliverability guardrail.");
      if (gate.code === "SUPPRESSED") {
        await updateLeadFields(uid, lead.id, { status: "suppressed" });
      }
      errors.push(`${lead.business ?? lead.email}: ${gate.reason}`);
      continue;
    }
    if (camp) {
      const cap = campaignDailyCap({ campaignSendLimit: camp.config.send_limit, settingsCampaignLimit: settings.campaign_limit });
      const used = sentPerCampaign.get(msg.campaign_id!) ?? 0;
      if (used >= cap) {
        errors.push(`Campaign limit (${cap}) reached for ${camp.name ?? msg.campaign_id}.`);
        continue;
      }
    }

    const msgDeliv = checkSendingTierDeliverability({
      tier: sendingTier,
      subject: msg.subject,
      body: msg.body,
      isColdTouch1: msg.kind === "initial",
    });

    const rfcMessageId = createRfcMessageId(msg.id, senderEmail);
    const previousSent = messages
      .filter((m) => m.lead_id === lead.id && m.status === "sent")
      .sort((a, b) => (b.sent_at ?? "").localeCompare(a.sent_at ?? ""))[0];

    try {
      await markMessageSending(uid, msg.id, rfcMessageId);
      const sent = await authedPost<{ id: string; threadId: string; deliverabilityWarnings?: string[] }>(
        "/api/workspace/gmail",
        {
          action: "send",
          email: {
            to: lead.email,
            from: senderEmail,
            fromName: settings.sender_name || settings.sender_company || senderEmail,
            subject: msg.subject ?? "(no subject)",
            body: msg.body ?? "",
            rfcMessageId,
            inReplyTo: msg.kind === "followup" ? previousSent?.rfc_message_id ?? null : null,
            threadId: msg.kind === "followup" ? previousSent?.thread_id ?? null : null,
            plainTextOnly: msgDeliv.preferPlainText,
            tracking: { enabled: true, messageId: msg.id, leadId: lead.id },
          },
        },
        { requireWorkspace: true },
      );
      await recordSendSuccess(uid, msg, lead, sent.id, sent.threadId, rfcMessageId);
      await authedPost("/api/follow-ups", { action: "on_send", messageId: msg.id }, { silent: true }).catch(() => undefined);
      sentLeadSteps.add(dupStepKey);
      if (msg.campaign_id) {
        sentPerCampaign.set(msg.campaign_id, (sentPerCampaign.get(msg.campaign_id) ?? 0) + 1);
      }
      processed += 1;
      const warnSuffix = msgDeliv.warnings.length ? ` (Warning: ${msgDeliv.warnings[0]})` : "";
      details.push(`Sent to ${lead.email}${warnSuffix}`);
      if (i < batch.length - 1) {
        await sleep(settings.interval_seconds * 1000);
      }
    } catch (err) {
      const text = errorMessage(err);
      if ((err as { code?: string })?.code === "SENDER_NOT_VERIFIED") {
        // Configuration refusal, not a send failure: park this row and stop
        // the batch — every remaining email would hit the same wall, and
        // none of them may be marked failed for it.
        await markMessageBlockedAuth(uid, msg.id, text);
        errors.push(text);
        break;
      }
      await markMessageFailed(uid, msg.id, text);
      errors.push(`${lead.email}: ${text}`);
    }
  }

  return {
    processed,
    remaining: Math.max(0, sendQueue.length - batch.length),
    details,
    errors,
  };
}

export async function cancelScheduledMessages(
  uid: string,
  options: { messageIds?: string[]; recoverAllCancelled?: boolean } = {},
): Promise<{
  ok: boolean;
  updatedIds: string[];
  updatedMessages: Array<{
    id: string;
    lead_id: string;
    status: Message["status"];
    subject: string | null;
    body: string | null;
    to_email: string | null;
    approved_at: string | null;
    scheduled_for: string | null;
  }>;
  info: string;
}> {
  void uid;
  const result = await authedPost<{
    ok: boolean;
    updatedIds: string[];
    updatedMessages: Array<{
      id: string;
      lead_id: string;
      status: Message["status"];
      subject: string | null;
      body: string | null;
      to_email: string | null;
      approved_at: string | null;
      scheduled_for: string | null;
    }>;
    info: string;
  }>("/api/emails/cancel-schedule", options);
  invalidateDataCache("messages");
  invalidateDataCache("leads");
  return result;
}

/**
 * Queue every approved email for its prospect's next prime local window.
 * Returns the earliest queued instant so the UI can say when the first one goes.
 */
export async function scheduleApprovedMessages(
  uid: string,
  options: { campaignId?: string; limit?: number; ids?: string[]; now?: Date } = {},
): Promise<{ scheduled: number; nextAt: string | null; info: string }> {
  void uid;
  void options.now;
  const result = await authedPost<{
    scheduled: number;
    nextAt: string | null;
    info: string;
  }>("/api/emails/schedule", {
    campaignId: options.campaignId,
    messageIds: options.ids,
    limit: options.limit,
  });
  invalidateDataCache("messages");
  invalidateDataCache("leads");
  return result;
}

/**
 * Convenience fallback for the dashboard and review page: if anything is due
 * right now, send one small batch without blocking the page.
 */
export async function flushDueScheduledSends(
  uid: string,
  options: { limit?: number } = {},
): Promise<BatchResult> {
  try {
    const messages = await listMessages(uid);
    const nowMs = Date.now();
    const due = messages.some(
      (message) =>
        message.status === "scheduled" &&
        Boolean(message.scheduled_for) &&
        new Date(message.scheduled_for as string).getTime() <= nowMs,
    );
    if (!due) {
      return { processed: 0, remaining: 0, details: [], errors: [] };
    }
    return await drainSendQueue(uid, { limit: options.limit ?? 2 });
  } catch (err) {
    return { processed: 0, remaining: 0, details: [], errors: [errorMessage(err)] };
  }
}

export interface ProcessDueResult {
  ok: boolean; processed: number; sentCount: number; skippedReason: string | null;
  blockedReason: string | null; dailyCapReached: boolean; dailyCap?: number | null;
  sentToday?: number | null; deferred?: number; rescheduled?: number;
  nextEligibleAt?: string | null; nextDueAt: string | null; errors: string[];
}

export async function processDueScheduledSends(
  uid: string,
  options: { limit?: number } = {},
): Promise<ProcessDueResult> {
  void uid;
  const result = await authedPost<ProcessDueResult>("/api/emails/process-due", { limit: options.limit ?? 8 }, { attachWorkspace: true, timeoutMs: 35_000 });
  invalidateDataCache("messages");
  return result;
}

/**
 * Send until the queue is empty, honouring the send interval. Shared by the
 * review confirmation and any other caller that needs the full drain.
 */
export async function drainSendQueue(
  uid: string,
  options: { campaignId?: string; limit?: number; maxRounds?: number } = {},
): Promise<BatchResult> {
  const limit = options.limit ?? 2;
  const maxRounds = options.maxRounds ?? 100;
  const errors: string[] = [];
  let total = 0;
  let remaining = 0;
  let info: string | undefined;

  for (let round = 0; round < maxRounds; round += 1) {
    const result = await runSendBatch(uid, options.campaignId, limit);
    total += result.processed;
    remaining = result.remaining;
    info = result.info ?? info;
    errors.push(...result.errors);

    if (result.processed === 0 && result.remaining === 0) break;
    if (result.waitSeconds) {
      await sleep(Math.min(result.waitSeconds, 60) * 1000);
      continue;
    }
    if (result.processed === 0) break;
  }

  return {
    processed: total,
    remaining,
    details: [],
    errors: errors.slice(0, 5),
    info: info ?? (total ? `Sent ${total} email${total === 1 ? "" : "s"}.` : "Nothing to send."),
  };
}

/** Send one specific approved email immediately (the per-message Send now action). */
export async function sendMessageNow(
  uid: string,
  messageId: string,
): Promise<{ processed: number; info: string }> {
  if (!(await ensureWorkspaceToken())) {
    throw new Error("Connect Google (click 'Connect Google' in the top bar) before sending emails.");
  }
  invalidateDataCache();

  const [leads, campaigns, messages, suppressions, settings] = await Promise.all([
    listLeads(uid),
    listCampaigns(uid),
    listMessages(uid),
    listSuppressions(uid),
    getSettings(uid),
  ]);

  const msg = messages.find((m) => m.id === messageId);
  if (!msg) throw new Error("That email no longer exists. Reload and try again.");
  if (msg.status === "sent") return { processed: 0, info: "That email was already sent." };
  if (msg.status === "sending") throw new Error("That email is already being sent.");
  if (msg.status !== "approved" && msg.status !== "scheduled") {
    throw new Error("Approve the email before sending it.");
  }

  const lead = leads.find((l) => l.id === msg.lead_id);
  if (!lead?.email) throw new Error("This prospect has no email address.");
  const duplicateSent = messages.some(
    (m) => m.id !== msg.id && m.lead_id === lead.id && m.status === "sent" && m.kind === msg.kind && m.step === msg.step,
  );
  if (duplicateSent) {
    throw new Error(`Duplicate-send blocked: ${msg.kind} step ${msg.step} was already sent to this prospect.`);
  }

  let sendCamp: Campaign | null = null;
  if (msg.campaign_id) {
    const camp = campaigns.find((c) => c.id === msg.campaign_id);
    if (camp && camp.status !== "approved" && camp.status !== "running") {
      throw new Error(
        `Campaign "${camp.name}" is ${camp.status}. Approve or resume it before sending its emails.`,
      );
    }
    sendCamp = camp ?? null;
  }

  const profile = await authedPost<{ emailAddress: string }>(
    "/api/workspace/gmail",
    { action: "profile" },
    { requireWorkspace: true },
  );
  const senderEmail = settings.sender_email?.trim() || profile.emailAddress;

  const gate = evaluateLeadSendEligibility({
    lead,
    campaign: sendCamp,
    minScore: sendCamp?.config.min_score ?? settings.min_score ?? DEFAULT_CAMPAIGN_MIN_SCORE,
    senderEmail,
    suppressedEmails: suppressions.map((s) => s.email),
  });
  if (!gate.eligible) {
    throw new Error(gate.reason || "Prospect is blocked from sending by qualification/deliverability guardrails.");
  }

  const quota = await getSendQuotaState(uid, settings);
  const sendingTier = resolveUserSendingTier(senderEmail);
  const delivCheck = checkSendingTierDeliverability({
    tier: sendingTier,
    subject: msg.subject,
    body: msg.body,
    configuredDailyLimit: settings.daily_limit,
    sendsTodayCount: quota.sendsTodayCount,
    isColdTouch1: msg.kind === "initial",
  });
  if (delivCheck.dailyCapExceeded) {
    throw new Error(`Daily send limit reached (${delivCheck.effectiveDailyCap}/day).`);
  }

  const rfcMessageId = createRfcMessageId(msg.id, senderEmail);
  const previousSent = messages
    .filter((m) => m.lead_id === lead.id && m.status === "sent")
    .sort((a, b) => (b.sent_at ?? "").localeCompare(a.sent_at ?? ""))[0];

  try {
    await markMessageSending(uid, msg.id, rfcMessageId);
    const sent = await authedPost<{ id: string; threadId: string }>(
      "/api/workspace/gmail",
      {
        action: "send",
        email: {
          to: lead.email,
          from: senderEmail,
          fromName: settings.sender_name || settings.sender_company || senderEmail,
          subject: msg.subject ?? "(no subject)",
          body: msg.body ?? "",
          rfcMessageId,
          inReplyTo: msg.kind === "followup" ? previousSent?.rfc_message_id ?? null : null,
          threadId: msg.kind === "followup" ? previousSent?.thread_id ?? null : null,
          plainTextOnly: delivCheck.preferPlainText,
          tracking: { enabled: true, messageId: msg.id, leadId: lead.id },
        },
      },
      { requireWorkspace: true },
    );
    await recordSendSuccess(uid, msg, lead, sent.id, sent.threadId, rfcMessageId);
    await authedPost("/api/follow-ups", { action: "on_send", messageId: msg.id }, { silent: true }).catch(() => undefined);
    const warnNote = delivCheck.warnings.length ? ` Deliverability note: ${delivCheck.warnings[0]}` : "";
    return { processed: 1, info: `Sent to ${lead.email}.${warnNote}` };
  } catch (err) {
    const text = errorMessage(err);
    if ((err as { code?: string })?.code === "SENDER_NOT_VERIFIED") {
      // Parked, not failed: fixing the sending address lets it send.
      await markMessageBlockedAuth(uid, msg.id, text);
    } else {
      await markMessageFailed(uid, msg.id, text);
    }
    throw new Error(text);
  }
}

function extractEmailAddress(header: string | undefined): string | null {
  if (!header) return null;
  const match = header.match(/[^\s<>]+@[^\s<>]+\.[a-z]{2,}/i);
  return match ? normalizeEmail(match[0]) : null;
}

export async function runSyncBatch(uid: string, limit = 15): Promise<BatchResult> {
  if (!(await ensureWorkspaceToken())) {
    throw new Error("Connect Google (click 'Connect Google' in the top bar) to sync Gmail replies.");
  }

  const [leads, messages, replies, settings, knowledge, dismissed] = await Promise.all([
    listLeads(uid),
    listMessages(uid),
    listReplies(uid),
    getSettings(uid),
    buildLiveKnowledgeDigest(uid),
    listDismissedReplyIds(uid),
  ]);

  // Replies the user deleted stay deleted: the records are gone, so their Gmail
  // ids are remembered separately and skipped when the inbox is read again.
  const seenGmailIds = new Set([
    ...replies.map((r) => r.gmail_id),
    ...Array.from(dismissed),
  ]);
  const leadByEmail = new Map<string, Lead>();
  for (const l of leads) {
    if (l.email_norm) leadByEmail.set(l.email_norm.toLowerCase(), l);
  }
  const leadByThread = new Map<string, Lead>();
  const leadMap = new Map(leads.map((l) => [l.id, l]));
  for (const m of messages) {
    if (m.thread_id && m.status === "sent") {
      const lead = leadMap.get(m.lead_id);
      if (lead) leadByThread.set(m.thread_id, lead);
    }
  }

  const listed = await authedPost<{ messages: { id: string; threadId: string }[] }>(
    "/api/workspace/gmail",
    { action: "list", q: "in:inbox newer_than:21d", maxResults: Math.max(15, limit * 2) },
    { requireWorkspace: true },
  );

  const details: string[] = [];
  const errors: string[] = [];
  const detectedBounces: Array<{
    gmailId: string;
    threadId: string | null;
    from: string | null;
    subject: string | null;
    snippet: string | null;
    body: string | null;
    headers: Record<string, string>;
  }> = [];
  let processed = 0;

  for (const item of listed.messages) {
    if (seenGmailIds.has(item.id)) continue;
    try {
      const full = await authedPost<{
        id: string;
        threadId: string;
        snippet: string;
        internalDate: string;
        headers: Record<string, string>;
        body: string;
      }>("/api/workspace/gmail", { action: "get", id: item.id }, { requireWorkspace: true });

      const fromEmail = extractEmailAddress(full.headers.from);
      const receivedAt = new Date(Number(full.internalDate) || Date.now()).toISOString();

      // Never record automated bounce / NDR notices as prospect replies.
      if (
        isBounceOrDaemonMessage({
          from: full.headers.from ?? fromEmail,
          subject: full.headers.subject,
          snippet: full.snippet,
          body: full.body,
          headers: full.headers,
        })
      ) {
        detectedBounces.push({
          gmailId: full.id,
          threadId: full.threadId ?? null,
          from: full.headers.from ?? fromEmail,
          subject: full.headers.subject ?? null,
          snippet: full.snippet ?? null,
          body: full.body ?? null,
          headers: full.headers,
        });
        seenGmailIds.add(full.id);
        continue;
      }

      const matchedLead =
        (fromEmail ? leadByEmail.get(fromEmail.toLowerCase()) : undefined) ??
        leadByThread.get(full.threadId);
      if (!matchedLead) continue;

      const leadThreadMsgs = messages.filter((m) => m.lead_id === matchedLead.id);
      const { analysis } = await authedPost<{ analysis: ReplyAnalysis }>("/api/ai/analyse-reply", {
        replyText: full.body || full.snippet,
        lead: matchedLead,
        settings,
        knowledge,
        model: settings.model,
        threadMessages: leadThreadMsgs,
      });

      const actionTag = `[${analysis.reply_class} · ${analysis.sequence_action}${
        analysis.snooze_until ? ` until ${analysis.snooze_until}` : ""
      }]`;

      await recordReply(uid, {
        lead_id: matchedLead.id,
        thread_id: full.threadId,
        gmail_id: full.id,
        from_email: fromEmail ?? matchedLead.email,
        subject: full.headers.subject ?? "",
        snippet: full.snippet,
        body: full.body,
        received_at: receivedAt,
        classification: analysis.classification,
        summary: analysis.summary,
        recommended_action: `${actionTag} ${analysis.recommended_action}`.trim(),
        draft_reply:
          sanitizeSuggestedReply((analysis.suggested_reply || analysis.draft_reply || "").trim(), {
            classification: analysis.classification, body: full.body || full.snippet,
            business: matchedLead.business, contactName: matchedLead.contact_name,
            contactNameVerified: matchedLead.contact_name_verified === true && Boolean(matchedLead.contact_name_evidence?.quote?.trim()),
            senderName: settings.sender_name,
          }) ||
          fallbackSuggestedReply({
            classification: analysis.classification,
            body: full.body || full.snippet,
            business: matchedLead.business,
            contactName: matchedLead.contact_name,
            contactNameVerified: matchedLead.contact_name_verified === true && Boolean(matchedLead.contact_name_evidence?.quote?.trim()),
            senderName: settings.sender_name,
          }),
      });

      // Halt or snooze unsent active follow-ups for this prospect immediately
      const cancellableIds = findCancellableFollowupMessageIds(messages, matchedLead.id);
      for (const msgId of cancellableIds) {
        await updateMessageStatus(uid, msgId, "cancelled", {
          scheduled_for: null,
          schedule_timezone: null,
          schedule_reason: null,
          processing_started_at: null,
          error:
            analysis.sequence_action === "SNOOZE" && analysis.snooze_until
              ? `Snoozed until ${analysis.snooze_until} (${analysis.reply_class})`
              : `Stopped by reply triage (${analysis.reply_class} -> ${analysis.sequence_action})`,
        });
      }

      const isUnsub =
        analysis.sequence_action === "GLOBAL_SUPPRESS" ||
        analysis.suppress ||
        analysis.classification === "unsubscribe";
      await updateLeadFields(uid, matchedLead.id, {
        status: isUnsub ? "unsubscribed" : "replied",
      });
      if (isUnsub && matchedLead.email_norm) {
        await addSuppression(uid, matchedLead.email_norm, `Opt-out (${analysis.reply_class})`);
      }
      await writeLeadEvent(uid, matchedLead.id, "reply_received", {
        classification: analysis.classification,
        reply_class: analysis.reply_class,
        sequence_action: analysis.sequence_action,
        snooze_until: analysis.snooze_until,
      });
      await writeAuditLog(uid, "email_replied", "reply", full.id, {
        lead_id: matchedLead.id,
        thread_id: full.threadId,
        from_email: fromEmail ?? matchedLead.email,
        prospect_name: matchedLead.business ?? matchedLead.contact_name ?? fromEmail ?? "Prospect",
        subject: full.headers.subject ?? "(no subject)",
        snippet: (full.snippet ?? "").slice(0, 180),
        received_at: receivedAt,
      }).catch(() => undefined);
      processed += 1;
      details.push(`Reply from ${matchedLead.business ?? matchedLead.email} (${analysis.reply_class} -> ${analysis.sequence_action})`);
    } catch (err) {
      errors.push(errorMessage(err));
      if (isQuotaError(err)) break;
    }
  }

  // Reconcile any detected bounce notices straight to `failed` and purge any
  // legacy false bounce rows from `replies` / Conversations.
  let bounceProcessed = 0;
  try {
    const bounceRes = await authedPost<{ bounced?: number; purgedReplies?: number }>(
      "/api/emails/sync-bounces",
      { detectedBounces },
      { silent: true, requireWorkspace: true },
    );
    bounceProcessed = (bounceRes.bounced ?? 0) + (bounceRes.purgedReplies ?? 0);
    if (bounceRes.bounced) {
      details.push(`${bounceRes.bounced} bounced email(s) moved to Failed.`);
    }
  } catch {
    /* non-blocking: bounce sync also runs on Sent / Conversations / worker */
  }

  return {
    processed: processed + bounceProcessed,
    remaining: 0,
    details,
    errors,
    info: processed
      ? `Synced ${processed} new repl${processed === 1 ? "y" : "ies"}.`
      : bounceProcessed
        ? `Moved ${bounceProcessed} bounced notice(s) out of replies into Failed.`
        : "Inbox is up to date.",
  };
}

export async function writebackCampaignStatuses(
  uid: string,
  campaignId: string,
): Promise<{ updated: number; column: string }> {
  const leads = await listLeads(uid);
  const campLeads = leads.filter((l) => l.campaign_id === campaignId && l.source_ref && l.sheet_row);
  if (!campLeads.length) return { updated: 0, column: "" };

  const grouped = new Map<string, { spreadsheetId: string; tab: string; rows: { row: number; status: string }[] }>();
  for (const lead of campLeads) {
    const [spreadsheetId, tab] = String(lead.source_ref).split("|");
    if (!spreadsheetId || !tab || !lead.sheet_row) continue;
    const key = `${spreadsheetId}|${tab}`;
    const entry = grouped.get(key) ?? { spreadsheetId, tab, rows: [] };
    entry.rows.push({ row: lead.sheet_row, status: lead.status });
    grouped.set(key, entry);
  }

  let totalUpdated = 0;
  let lastColumn = "";
  for (const group of grouped.values()) {
    const res = await authedPost<{ updated: number; column: string }>(
      "/api/workspace/sheets",
      {
        action: "writeback",
        spreadsheetId: group.spreadsheetId,
        tab: group.tab,
        rows: group.rows,
      },
      { requireWorkspace: true },
    );
    totalUpdated += res.updated;
    lastColumn = res.column || lastColumn;
  }
  return { updated: totalUpdated, column: lastColumn };
}
