/**
 * Smart recovery engine for failed / bounced emails ("Fix & Re-run").
 *
 * For each failed message:
 *   1. Reads its failure diagnosis and any previously bounced emails on that lead.
 *   2. Runs `verifyOrRecoverRealEmail` with `excludedEmails` so a bounced or
 *      guessed address is replaced with a verified live-site/public-web address
 *      (and NEVER reuses a dead address). Refuses to send if no valid email
 *      exists anywhere online.
 *   3. Deterministically repairs greeting/sign-off/copy (and runs fast self-heal
 *      if needed) so it passes the full 5-stage outreach protocol.
 *   4. Decides via `lib/send-timing.ts` + `lib/scheduler-plan.ts`:
 *      - INSIDE prospect's local prime window & under daily cap -> sends NOW
 *      - OUTSIDE prime window or at daily cap -> schedules for next prime slot
 */

import {
  verifyOrRecoverRealEmail,
  type VerifyLeadLike,
  type VerifyRecoverInput,
  type VerifyRecoverResult,
} from "./email-verification/verifyAndRecover";
import { ensureLeadMicroResearch } from "./micro-research";
import { MAX_PROCESS_ATTEMPTS } from "./resilience/policy";
import { checkSendWindow } from "./outreach-utils";
import { enforceSingleCanonicalSignOff, validateAndNormalizeSubject } from "./outreach-rules";
import {
  fastSelfHealScheduledCopy,
  repairScheduledCopy,
  type ScheduledRepairContext,
  type ScheduledRepairResult,
} from "./scheduled-repair";
import { planEmailSchedule } from "./scheduler-plan";
import { campaignCapDecision } from "./campaign-cap";
import {
  ensureSentTodayByCampaign,
  loadGoogleAccessToken,
  recordCampaignSend,
  loadOwnerContext,
  markServerMessageFailed,
  sendWithGmail,
  type OwnerContext,
  type SendOutcome,
} from "./scheduler-server";
import { applyGreetingToBody, resolveAppropriateGreeting } from "./search/decisionMaker";
import {
  classifySendFailure,
  getLeadBouncedEmails,
  mergeDiagnosisIntoGatekeeperReport,
  readFailureDiagnosisFromMessage,
  type FailureCategory,
  type SendFailureDiagnosis,
} from "./send-failure";
import {
  classifyAudienceSchedule,
  formatInTimeZone,
  localMinutes,
  resolveLeadTimezoneDetail,
  statusForMoment,
  zonedParts,
} from "./send-timing";
import { supabaseServer } from "./supabase-server";
import { inspectGatekeeperBatch } from "./gatekeeper/server";
import { isInitialOutreachMessage, type Campaign, type Lead, type Message, type Settings } from "./types";

export interface FixAndRerunScheduledItem {
  id: string;
  scheduledFor: string;
  timeZone: string | null;
  reason: string;
}

export interface FixAndRerunReplacedEmail {
  messageId: string;
  leadId: string;
  previousEmail: string;
  newEmail: string;
}

export interface FixAndRerunStillFailedItem {
  id: string;
  failureCategory: FailureCategory;
  failureReason: string;
  recommendedAction: string;
  cantBeFixed?: boolean;
  cantBeFixedReason?: string;
}

export type FixAndRerunOutcomeKind =
  | "sent_now"
  | "scheduled"
  | "approved"
  | "cant_be_fixed"
  | "still_failed";

export interface FixAndRerunItemReceipt {
  id: string;
  leadId: string;
  business: string;
  outcome: FixAndRerunOutcomeKind;
  recipientEmail: string | null;
  previousEmail?: string | null;
  subject?: string | null;
  scheduledFor?: string | null;
  timeZone?: string | null;
  scheduleReason?: string | null;
  fixesApplied: string[];
  cantBeFixed?: boolean;
  reason?: string;
  recommendedAction?: string;
}

export interface FixAndRerunResult {
  ok: boolean;
  processed: number;
  sentNowIds: string[];
  scheduledIds: string[];
  approvedIds: string[];
  cantBeFixedIds: string[];
  needsRetryIds: string[];
  retryReason?: string;
  scheduledItems: FixAndRerunScheduledItem[];
  replacedEmails: FixAndRerunReplacedEmail[];
  stillFailedItems: FixAndRerunStillFailedItem[];
  receipts: FixAndRerunItemReceipt[];
  summary: string;
}

export interface FixAndRerunDeps {
  loadContext: (ownerId: string) => Promise<OwnerContext>;
  loadAccessToken: (ownerId: string) => Promise<string | null>;
  verifyEmail: (input: VerifyRecoverInput) => Promise<VerifyRecoverResult>;
  ensureResearch: (ownerId: string, lead: Lead) => Promise<Lead>;
  repairCopy: (context: ScheduledRepairContext) => ScheduledRepairResult;
  selfHealCopy: (
    context: ScheduledRepairContext,
    options?: {
      timeoutMs?: number;
      extraFailedReasons?: string[];
      attempt?: number;
      forceRewrite?: boolean;
    },
  ) => Promise<ScheduledRepairResult>;
  sendNow: (input: {
    ownerId: string;
    accessToken: string;
    message: Message;
    lead: Lead;
    campaign: Campaign | null;
    settings: Settings;
    context: OwnerContext;
    approvedBody: string;
    approvedSubject: string;
    recipientEmail: string;
  }) => Promise<SendOutcome>;
  persistLeadRecovery: (ownerId: string, lead: Lead, newEmail: string) => Promise<void>;
  persistMessagePatch: (ownerId: string, messageId: string, patch: Record<string, unknown>) => Promise<void>;
  inspectGatekeeper: typeof inspectGatekeeperBatch;
  markFailed: (input: {
    ownerId: string;
    message: Pick<Message, "id" | "send_attempts" | "gatekeeper_report">;
    diagnosis: SendFailureDiagnosis;
  }) => Promise<void>;
  now?: () => Date;
}

let testDeps: Partial<FixAndRerunDeps> | null = null;

export function __configureFixAndRerunDepsForTests(deps: Partial<FixAndRerunDeps> | null): void {
  testDeps = deps;
}

function defaultDeps(): FixAndRerunDeps {
  return {
    loadContext: loadOwnerContext,
    loadAccessToken: loadGoogleAccessToken,
    verifyEmail: verifyOrRecoverRealEmail,
    ensureResearch: (ownerId, lead) => ensureLeadMicroResearch(ownerId, lead),
    repairCopy: repairScheduledCopy,
    inspectGatekeeper: inspectGatekeeperBatch,
    selfHealCopy: fastSelfHealScheduledCopy,
    sendNow: sendWithGmail,
    persistLeadRecovery: async (ownerId, lead, newEmail) => {
      if (!supabaseServer) return;
      const nowIso = new Date().toISOString();
      const patch: Record<string, unknown> = {
        email: newEmail,
        email_norm: newEmail.toLowerCase(),
        email_verified: true,
        updated_at: nowIso,
      };
      if (lead.status === "bounced") {
        patch.status = "approved";
        patch.do_not_contact = false;
      }
      await supabaseServer
        .from("leads")
        .update(patch as never)
        .eq("owner_id", ownerId)
        .eq("id", lead.id);
    },
    persistMessagePatch: async (ownerId, messageId, patch) => {
      if (!supabaseServer) return;
      const { error } = await supabaseServer
        .from("messages")
        .update(patch as never)
        .eq("owner_id", ownerId)
        .eq("id", messageId);
      if (error && /gatekeeper_report/.test(error.message)) {
        const fallback = { ...patch };
        delete fallback.gatekeeper_report;
        await supabaseServer
          .from("messages")
          .update(fallback as never)
          .eq("owner_id", ownerId)
          .eq("id", messageId);
      }
    },
    markFailed: async ({ ownerId, message, diagnosis }) => {
      await markServerMessageFailed({ ownerId, message, diagnosis });
    },
    now: () => new Date(),
  };
}

function depsForRun(): FixAndRerunDeps {
  const deps = { ...defaultDeps(), ...(testDeps ?? {}) };
  if (testDeps && !testDeps.inspectGatekeeper) {
    deps.inspectGatekeeper = async (input) => ({
      passed: input.messageIds.map((id) => ({ messageId: id }) as never),
      held: [],
      blocked: [],
    });
  }
  return deps;
}

function isInsidePrimeWindowNow(
  lead: Lead,
  campaign: Campaign | null,
  settings: Settings,
  now: Date,
): boolean {
  const resolved = resolveLeadTimezoneDetail(lead, campaign);
  if (!resolved) {
    return checkSendWindow(settings, now.getTime()).allowed;
  }
  const profile = classifyAudienceSchedule(lead, campaign);
  const parts = zonedParts(now, resolved.timeZone);
  return statusForMoment(profile, parts.weekday, localMinutes(parts)) === "optimal";
}

function formatEvidenceSourceLabel(
  evidenceUrl?: string | null,
  source?: string | null,
): string {
  if (evidenceUrl) {
    try {
      const parsed = new URL(evidenceUrl);
      const path = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "";
      if (parsed.hostname.includes("facebook.com")) return "verified on Facebook";
      return path ? `verified on ${path}` : `verified on ${parsed.hostname.replace(/^www\./, "")}`;
    } catch {
      /* fall back */
    }
  }
  if (source === "public_web_exact") return "verified via public web search";
  if (source === "live_site") return "verified on website";
  return "verified via MX";
}

function buildExhaustedHuntReason(
  deadLabel: string,
  huntSummary?: { pagesChecked: number; sitemapChecked: boolean; webSearched: boolean },
): string {
  const pages = huntSummary?.pagesChecked ?? 0;
  const sources: string[] = [];
  if (pages > 0) {
    sources.push(`website (${pages} page${pages === 1 ? "" : "s"})`);
  } else {
    sources.push("website");
  }
  if (huntSummary?.sitemapChecked !== false) {
    sources.push("sitemap");
  }
  sources.push("public web/Facebook");
  const joined =
    sources.length >= 2
      ? `${sources.slice(0, -1).join(", ")}, and ${sources[sources.length - 1]}`
      : sources[0] ?? "website and public web";
  return deadLabel
    ? `${deadLabel} bounced — searched ${joined}; no valid replacement email exists.`
    : `Searched ${joined}; no valid replacement email exists for this prospect.`;
}

function formatSummary(res: {
  sentNowIds: string[];
  scheduledIds: string[];
  approvedIds: string[];
  cantBeFixedIds: string[];
  stillFailedItems: FixAndRerunStillFailedItem[];
}): string {
  const parts: string[] = [];
  if (res.sentNowIds.length > 0) {
    parts.push(`${res.sentNowIds.length} sent now`);
  }
  if (res.scheduledIds.length > 0) {
    parts.push(`${res.scheduledIds.length} fixed & scheduled for prime window`);
  }
  if (res.approvedIds.length > 0) {
    parts.push(`${res.approvedIds.length} fixed & moved to Approved`);
  }
  if (res.cantBeFixedIds.length > 0) {
    parts.push(`${res.cantBeFixedIds.length} can't be fixed`);
  }
  const otherFailed = res.stillFailedItems.filter((item) => !item.cantBeFixed);
  if (otherFailed.length > 0) {
    const first = otherFailed[0];
    const label =
      first?.failureCategory === "gmail_auth"
        ? "needs Google reconnect"
        : first?.failureCategory === "invalid_email" ||
            first?.failureCategory === "missing_email" ||
            first?.failureCategory === "unverifiable_recipient"
          ? "needs manual email"
          : "still needs attention";
    parts.push(`${otherFailed.length} ${label}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "No failed emails needed action.";
}

export async function fixAndRerunFailedMessages(input: {
  ownerId: string;
  messageIds?: string[];
  gmailToken?: string | null;
  mode?: "send_or_schedule" | "approve_only";
  attempt?: number;
  maxAttempts?: number;
}): Promise<FixAndRerunResult> {
  const deps = depsForRun();
  const context = await deps.loadContext(input.ownerId);
  const now = deps.now ? deps.now() : new Date();
  const mode = input.mode ?? "send_or_schedule";
  const attempt = Math.max(1, Math.floor(input.attempt ?? 1));
  const maxAttempts = Math.max(1, Math.min(MAX_PROCESS_ATTEMPTS, Math.floor(input.maxAttempts ?? MAX_PROCESS_ATTEMPTS)));

  const wantedIds =
    Array.isArray(input.messageIds) && input.messageIds.length > 0
      ? new Set(input.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean))
      : null;

  const targets = context.messages.filter((m) => {
    if (!isInitialOutreachMessage(m)) return false;
    if (wantedIds && !wantedIds.has(m.id)) return false;
    return m.status === "failed" || m.status === "bounced";
  });

  const leadMap = new Map(context.leads.map((l) => [l.id, l]));
  const campaignMap = new Map(context.campaigns.map((c) => [c.id, c]));
  const bookedSlots = context.messages
    .filter((m) => (m.status === "scheduled" || m.status === "sending") && m.scheduled_for)
    .map((m) => m.scheduled_for as string)
    .filter(Boolean);

  let accessToken: string | null = input.gmailToken ?? null;
  let authError = "";
  if (!accessToken) {
    try {
      accessToken = await deps.loadAccessToken(input.ownerId);
    } catch (err) {
      authError = err instanceof Error ? err.message : String(err);
      accessToken = null;
    }
  }

  const sentNowIds: string[] = [];
  const scheduledIds: string[] = [];
  const approvedIds: string[] = [];
  const cantBeFixedIds: string[] = [];
  const needsRetryIds: string[] = [];
  let retryReason: string | undefined;
  const scheduledItems: FixAndRerunScheduledItem[] = [];
  const replacedEmails: FixAndRerunReplacedEmail[] = [];
  const stillFailedItems: FixAndRerunStillFailedItem[] = [];
  const receipts: FixAndRerunItemReceipt[] = [];
  let sentToday = context.sentToday;

  for (const message of targets) {
    let lead = leadMap.get(message.lead_id) ?? null;
    if (!lead) {
      const reason = "Missing prospect record — no contact or website exists to recover.";
      const diagnosis: SendFailureDiagnosis = {
        failureCategory: "invalid_email",
        failureReason: reason,
        recommendedAction: "Delete this orphaned failed email.",
        cantBeFixed: true,
        cantBeFixedReason: reason,
      };
      await deps.markFailed({ ownerId: input.ownerId, message, diagnosis });
      cantBeFixedIds.push(message.id);
      stillFailedItems.push({
        id: message.id,
        failureCategory: diagnosis.failureCategory,
        failureReason: diagnosis.failureReason,
        recommendedAction: diagnosis.recommendedAction,
        cantBeFixed: true,
        cantBeFixedReason: reason,
      });
      receipts.push({
        id: message.id,
        leadId: message.lead_id,
        business: "Missing prospect",
        outcome: "cant_be_fixed",
        recipientEmail: message.to_email ?? null,
        fixesApplied: [],
        cantBeFixed: true,
        reason,
        recommendedAction: diagnosis.recommendedAction,
      });
      continue;
    }

    const businessName = (lead.business ?? "Untitled prospect").trim();
    const existingDiagnosis = readFailureDiagnosisFromMessage(message, lead.email);
    const leadStatus = String(lead.status ?? "").toLowerCase();
    const replied =
      leadStatus === "replied" ||
      (context.replies ?? []).some(
        (r) => r.lead_id === lead!.id || (message.thread_id && r.thread_id === message.thread_id),
      );
    if (
      existingDiagnosis.failureCategory === "suppressed_or_replied" ||
      replied ||
      leadStatus === "unsubscribed" ||
      leadStatus === "suppressed" ||
      leadStatus === "converted" ||
      (lead.do_not_contact && leadStatus !== "bounced")
    ) {
      const reason = "Prospect already replied or opted out — must not be emailed again.";
      const diagnosis: SendFailureDiagnosis = {
        failureCategory: "suppressed_or_replied",
        failureReason: reason,
        recommendedAction: "Delete this failed row or review conversation.",
        cantBeFixed: true,
        cantBeFixedReason: reason,
      };
      await deps.markFailed({ ownerId: input.ownerId, message, diagnosis });
      cantBeFixedIds.push(message.id);
      stillFailedItems.push({
        id: message.id,
        failureCategory: diagnosis.failureCategory,
        failureReason: diagnosis.failureReason,
        recommendedAction: diagnosis.recommendedAction,
        cantBeFixed: true,
        cantBeFixedReason: reason,
      });
      receipts.push({
        id: message.id,
        leadId: lead.id,
        business: businessName,
        outcome: "cant_be_fixed",
        recipientEmail: message.to_email ?? lead.email ?? null,
        fixesApplied: [],
        cantBeFixed: true,
        reason,
        recommendedAction: diagnosis.recommendedAction,
      });
      continue;
    }

    // Human-only dead ends: disqualified contact, or spam-filter block where
    // the sender is the problem. Never auto-retry either — a rewrite cannot
    // qualify a disqualified lead, and resending deepens a spam block.
    if (leadStatus === "disqualified" || existingDiagnosis.failureCategory === "spam_blocked") {
      const diagnosis: SendFailureDiagnosis =
        existingDiagnosis.failureCategory === "spam_blocked"
          ? {
              ...existingDiagnosis,
              cantBeFixed: true,
              cantBeFixedReason:
                existingDiagnosis.cantBeFixedReason ??
                "Spam-filter blocked: suppressed from auto-retry so the same sender/content is never resent.",
            }
          : {
              failureCategory: "not_qualified",
              failureReason: "Contact is disqualified / not qualified.",
              recommendedAction:
                "Can't be fixed automatically — review the lead in Leads (re-qualify it only if the evidence changed) or delete this email.",
              cantBeFixed: true,
              cantBeFixedReason: "Contact is disqualified / not qualified.",
            };
      await deps.markFailed({ ownerId: input.ownerId, message, diagnosis });
      cantBeFixedIds.push(message.id);
      stillFailedItems.push({
        id: message.id,
        failureCategory: diagnosis.failureCategory,
        failureReason: diagnosis.failureReason,
        recommendedAction: diagnosis.recommendedAction,
        cantBeFixed: true,
        cantBeFixedReason: diagnosis.cantBeFixedReason,
      });
      receipts.push({
        id: message.id,
        leadId: lead.id,
        business: businessName,
        outcome: "cant_be_fixed",
        recipientEmail: message.to_email ?? lead.email ?? null,
        fixesApplied: [],
        cantBeFixed: true,
        reason: diagnosis.failureReason,
        recommendedAction: diagnosis.recommendedAction,
      });
      continue;
    }

    // 1. Collect ALL known bounced/dead emails so we NEVER try them again.
    const currentEmail = (message.to_email || lead.email || "").trim().toLowerCase();
    const looksLikeBouncedCurrent =
      Boolean(currentEmail) &&
      (existingDiagnosis.failureCategory === "invalid_email" ||
        existingDiagnosis.failureCategory === "unverifiable_recipient" ||
        message.status === "bounced" ||
        leadStatus === "bounced" ||
        /bounced|address not found|550|does not exist|user unknown|rejected/i.test(
          `${message.last_send_error ?? ""} ${message.error ?? ""}`,
        ));

    const excludedEmails = Array.from(
      new Set(
        [
          ...getLeadBouncedEmails(lead),
          ...(existingDiagnosis.bouncedEmails ?? []),
          ...(existingDiagnosis.bouncedEmail ? [existingDiagnosis.bouncedEmail] : []),
          ...(looksLikeBouncedCurrent && currentEmail ? [currentEmail] : []),
        ]
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean),
      ),
    );

    // 2. Always verify / replace email first via deep 4-tier verifyOrRecoverRealEmail.
    const verification = await deps
      .verifyEmail({
        ownerId: input.ownerId,
        lead: lead as unknown as VerifyLeadLike,
        currentEmail: currentEmail || null,
        excludedEmails,
        forceReverify:
          Boolean(currentEmail && excludedEmails.includes(currentEmail)) ||
          existingDiagnosis.failureCategory === "invalid_email" ||
          existingDiagnosis.failureCategory === "unverifiable_recipient",
        deepHunt: true,
        timeoutMs: 18_000,
      })
      .catch(() => null);

    if (!verification || !verification.ok || !verification.email) {
      const deadLabel = excludedEmails[0] || currentEmail;
      const reason = buildExhaustedHuntReason(deadLabel, verification?.huntSummary);
      const diagnosis: SendFailureDiagnosis = {
        failureCategory: "invalid_email",
        failureReason: reason,
        recommendedAction: "Delete this unfixable email or enter a manually verified email address.",
        cantBeFixed: true,
        cantBeFixedReason: reason,
        ...(deadLabel ? { bouncedEmail: deadLabel } : {}),
        ...(excludedEmails.length ? { bouncedEmails: excludedEmails } : {}),
      };
      await deps.markFailed({ ownerId: input.ownerId, message, diagnosis });
      cantBeFixedIds.push(message.id);
      stillFailedItems.push({
        id: message.id,
        failureCategory: diagnosis.failureCategory,
        failureReason: diagnosis.failureReason,
        recommendedAction: diagnosis.recommendedAction,
        cantBeFixed: true,
        cantBeFixedReason: reason,
      });
      receipts.push({
        id: message.id,
        leadId: lead.id,
        business: businessName,
        outcome: "cant_be_fixed",
        recipientEmail: currentEmail || null,
        previousEmail: currentEmail || null,
        fixesApplied: [],
        cantBeFixed: true,
        reason,
        recommendedAction: diagnosis.recommendedAction,
      });
      continue;
    }

    const fixesApplied: string[] = [];
    const verifiedEmail = verification.email.trim().toLowerCase();
    const emailWasReplaced = Boolean(verifiedEmail && verifiedEmail !== currentEmail);
    if (emailWasReplaced) {
      const srcLabel = formatEvidenceSourceLabel(verification.evidenceUrl, verification.source);
      fixesApplied.push(
        `Replaced ${currentEmail ? `bounced/invalid email ${currentEmail}` : "missing email"} → ${verifiedEmail} (${srcLabel})`,
      );
    } else {
      fixesApplied.push(`Verified recipient email ${verifiedEmail} (MX & deliverability confirmed)`);
    }

    if (emailWasReplaced || verification.recovered || leadStatus === "bounced") {
      lead = {
        ...lead,
        email: verifiedEmail,
        email_norm: verifiedEmail,
        email_verified: true,
        email_source: verification.source ?? lead.email_source,
        email_evidence_url: verification.evidenceUrl ?? lead.email_evidence_url,
        ...(lead.status === "bounced" ? { status: "approved", do_not_contact: false } : {}),
      };
      leadMap.set(lead.id, lead);
      await deps.persistLeadRecovery(input.ownerId, lead, verifiedEmail);
      await deps.persistMessagePatch(input.ownerId, message.id, {
        to_email: verifiedEmail,
        updated_at: now.toISOString(),
      });
      if (emailWasReplaced) {
        replacedEmails.push({
          messageId: message.id,
          leadId: lead.id,
          previousEmail: currentEmail,
          newEmail: verifiedEmail,
        });
      }
    }

    // 3. Re-verify greeting + subject + single sign-off + protocol compliance.
    const originalBody = message.body ?? "";
    const originalSubject = (message.subject ?? "").trim();
    const subjCheck = validateAndNormalizeSubject(originalSubject, {
      companyName: lead.business,
      contactName: lead.contact_name,
    });
    const subjectForRepair =
      subjCheck.normalizedSubject && (subjCheck.valid || subjCheck.onlyCaseFixed)
        ? subjCheck.normalizedSubject
        : originalSubject;

    const appropriateGreeting = resolveAppropriateGreeting({
      contactName: lead.contact_name,
      contactTitle: lead.role,
      role: lead.role,
      verified: lead.contact_name_verified === true,
      business: lead.business,
      email: verifiedEmail,
    });
    const greetedBody = applyGreetingToBody(originalBody, appropriateGreeting);
    const canonicalBody = enforceSingleCanonicalSignOff(greetedBody, context.settings.sender_name || "", {
      company: context.settings.sender_company,
      role: context.settings.sender_role,
    });

    const repairContext: ScheduledRepairContext = {
      message: {
        id: message.id,
        lead_id: message.lead_id,
        subject: subjectForRepair,
        body: canonicalBody,
        kind: message.kind,
        status: "approved",
      },
      lead: lead as unknown as ScheduledRepairContext["lead"],
      senderName: context.settings.sender_name,
      senderCompany: context.settings.sender_company,
      senderRole: context.settings.sender_role,
    };

    let repaired = deps.repairCopy(repairContext);
    const hasPriorCopyFailure = existingDiagnosis.failureCategory === "protocol_or_copy";
    const priorCopyReason = hasPriorCopyFailure ? existingDiagnosis.failureReason : "";
    if (!repaired.passed || hasPriorCopyFailure) {
      if (!lead.research || lead.research.insufficient_data) {
        try {
          lead = await deps.ensureResearch(input.ownerId, lead);
          leadMap.set(lead.id, lead);
          repairContext.lead = lead as unknown as ScheduledRepairContext["lead"];
        } catch {
          /* continue with existing research */
        }
      }
      const healed = await deps.selfHealCopy(repairContext, {
        timeoutMs: 25_000,
        extraFailedReasons: priorCopyReason ? [priorCopyReason] : undefined,
        attempt,
        forceRewrite: hasPriorCopyFailure,
      });
      if (hasPriorCopyFailure || healed.passed || !repaired.passed) {
        repaired = healed;
      }
    }

    if (!repaired.passed) {
      const reason = repaired.reasons[0] ?? priorCopyReason ?? "Greeting or copy failed send protocol after repair attempts.";
      const isPermanentMissingResearch = Boolean(!lead.research || lead.research.insufficient_data);
      if (!isPermanentMissingResearch && attempt < maxAttempts) {
        needsRetryIds.push(message.id);
        retryReason = reason;
        const retryDiag = classifySendFailure(reason, {
          email: verifiedEmail,
          gatekeeperReasons: repaired.reasons,
        });
        await deps.persistMessagePatch(input.ownerId, message.id, {
          subject: repaired.subject || subjectForRepair,
          body: repaired.body || canonicalBody,
          last_send_error: reason,
          gatekeeper_report: mergeDiagnosisIntoGatekeeperReport(message.gatekeeper_report, retryDiag),
          updated_at: now.toISOString(),
        });
        continue;
      }
      const diagnosis: SendFailureDiagnosis = {
        ...classifySendFailure(reason, {
          email: verifiedEmail,
          gatekeeperReasons: repaired.reasons,
        }),
        cantBeFixed: isPermanentMissingResearch,
        ...(isPermanentMissingResearch ? { cantBeFixedReason: reason } : {}),
      };
      await deps.markFailed({ ownerId: input.ownerId, message, diagnosis });
      if (isPermanentMissingResearch) cantBeFixedIds.push(message.id);
      stillFailedItems.push({
        id: message.id,
        failureCategory: diagnosis.failureCategory,
        failureReason: diagnosis.failureReason,
        recommendedAction: diagnosis.recommendedAction,
        ...(isPermanentMissingResearch ? { cantBeFixed: true, cantBeFixedReason: reason } : {}),
      });
      receipts.push({
        id: message.id,
        leadId: lead.id,
        business: businessName,
        outcome: isPermanentMissingResearch ? "cant_be_fixed" : "still_failed",
        recipientEmail: verifiedEmail,
        previousEmail: currentEmail || null,
        subject: repaired.subject || originalSubject || null,
        fixesApplied,
        cantBeFixed: isPermanentMissingResearch,
        reason: diagnosis.failureReason,
        recommendedAction: diagnosis.recommendedAction,
      });
      continue;
    }

    if (repaired.subject && repaired.subject.trim() !== originalSubject) {
      fixesApplied.push(`Updated subject: "${repaired.subject.trim()}"`);
    } else if (repaired.subject) {
      fixesApplied.push(`Verified human subject: "${repaired.subject.trim()}"`);
    }
    if (greetedBody !== originalBody) {
      fixesApplied.push(`Updated greeting (${appropriateGreeting})`);
    }
    if (canonicalBody !== greetedBody || repaired.source === "self_heal" || repaired.body !== originalBody) {
      fixesApplied.push("Verified clean copy, non-SVG links & single canonical sign-off");
    }
    // Full Gatekeeper on the exact repaired copy before any approve/send/
    // schedule. Deterministic repair alone never mints a pass.
    await deps.persistMessagePatch(input.ownerId, message.id, {
      status: "pending_approval",
      approved_at: null,
      subject: repaired.subject,
      body: repaired.body,
      to_email: verifiedEmail,
      scheduled_for: null,
      schedule_timezone: null,
      schedule_reason: null,
      gatekeeper_status: "pending",
      gatekeeper_verified_hash: null,
      processing_started_at: null,
      updated_at: now.toISOString(),
    });
    let gatePassed = false;
    let gateReason = "Held by the Gatekeeper. Fix the flagged issue and re-run the check.";
    try {
      const inspection = await deps.inspectGatekeeper({
        ownerId: input.ownerId,
        messageIds: [message.id],
        intent: "send",
      });
      gatePassed = inspection.passed.some((entry) => entry.messageId === message.id);
      const failedEntry = [...inspection.held, ...(inspection.blocked ?? [])].find(
        (entry) => entry.messageId === message.id,
      );
      gateReason = failedEntry?.report?.checks?.find((check) => !check.passed)?.reason ?? gateReason;
    } catch (err) {
      gateReason = `Gatekeeper check could not run: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (!gatePassed) {
      const diagnosis = classifySendFailure(gateReason, { email: verifiedEmail });
      stillFailedItems.push({
        id: message.id,
        failureCategory: diagnosis.failureCategory,
        failureReason: gateReason,
        recommendedAction: "Fix the Gatekeeper issue in Email Review, then re-run.",
      });
      receipts.push({
        id: message.id,
        leadId: lead.id,
        business: businessName,
        outcome: "still_failed",
        recipientEmail: verifiedEmail,
        previousEmail: currentEmail || null,
        subject: repaired.subject,
        fixesApplied,
        cantBeFixed: false,
        reason: gateReason,
        recommendedAction: "Fix the Gatekeeper issue in Email Review, then re-run.",
      });
      continue;
    }
    fixesApplied.push("Passed the full Gatekeeper check");

    const buildCleanReport = () => {
      const cleaned = mergeDiagnosisIntoGatekeeperReport(message.gatekeeper_report, {
        failureCategory: "protocol_or_copy",
        failureReason: "",
        recommendedAction: "",
        cantBeFixed: false,
        fixesApplied,
        ...(excludedEmails.length ? { bouncedEmails: excludedEmails } : {}),
      });
      delete cleaned.failureCategory;
      delete cleaned.failureReason;
      delete cleaned.recommendedAction;
      return cleaned;
    };

    // Approve-only mode: park cleanly in Approved without sending/scheduling yet.
    if (mode === "approve_only") {
      fixesApplied.push("Moved back to Approved — ready to Send Now or Re-schedule");
      await deps.persistMessagePatch(input.ownerId, message.id, {
        status: "approved",
        subject: repaired.subject,
        body: repaired.body,
        to_email: verifiedEmail,
        scheduled_for: null,
        schedule_timezone: null,
        schedule_reason: null,
        gatekeeper_status: "passed",
        gatekeeper_report: buildCleanReport(),
        gatekeeper_checked_at: now.toISOString(),
        last_send_error: null,
        error: null,
        processing_started_at: null,
        send_attempts: 0,
        updated_at: now.toISOString(),
      });
      approvedIds.push(message.id);
      receipts.push({
        id: message.id,
        leadId: lead.id,
        business: businessName,
        outcome: "approved",
        recipientEmail: verifiedEmail,
        previousEmail: currentEmail || null,
        subject: repaired.subject,
        fixesApplied,
      });
      continue;
    }

    // 4. Smart Send-Now vs Schedule decision (inside prime window + under daily cap).
    const campaign = message.campaign_id ? campaignMap.get(message.campaign_id) ?? null : null;
    const insidePrime = isInsidePrimeWindowNow(lead, campaign, context.settings, now);
    const campaignCap = campaignCapDecision({
      campaignId: message.campaign_id,
      campaignName: campaign?.name,
      campaignSendLimit: campaign?.config?.send_limit,
      settingsCampaignLimit: context.settings.campaign_limit,
      sentTodayByCampaign: ensureSentTodayByCampaign(context, now.getTime()),
    });
    const underCap = sentToday < context.settings.daily_limit && !campaignCap.capped;

    if (existingDiagnosis.failureCategory === "gmail_auth" && !accessToken) {
      const diagnosis = classifySendFailure(
        authError || "Gmail connection expired or disconnected.",
        { email: verifiedEmail },
      );
      await deps.markFailed({ ownerId: input.ownerId, message, diagnosis });
      stillFailedItems.push({
        id: message.id,
        failureCategory: diagnosis.failureCategory,
        failureReason: diagnosis.failureReason,
        recommendedAction: diagnosis.recommendedAction,
      });
      receipts.push({
        id: message.id,
        leadId: lead.id,
        business: businessName,
        outcome: "still_failed",
        recipientEmail: verifiedEmail,
        previousEmail: currentEmail || null,
        subject: repaired.subject,
        fixesApplied,
        cantBeFixed: false,
        reason: diagnosis.failureReason,
        recommendedAction: diagnosis.recommendedAction,
      });
      continue;
    }

    if (insidePrime && underCap) {
      if (!accessToken) {
        const diagnosis = classifySendFailure(
          authError || "Gmail connection expired or disconnected.",
          { email: verifiedEmail },
        );
        await deps.markFailed({ ownerId: input.ownerId, message, diagnosis });
        stillFailedItems.push({
          id: message.id,
          failureCategory: diagnosis.failureCategory,
          failureReason: diagnosis.failureReason,
          recommendedAction: diagnosis.recommendedAction,
        });
        receipts.push({
          id: message.id,
          leadId: lead.id,
          business: businessName,
          outcome: "still_failed",
          recipientEmail: verifiedEmail,
          previousEmail: currentEmail || null,
          subject: repaired.subject,
          fixesApplied,
          cantBeFixed: false,
          reason: diagnosis.failureReason,
          recommendedAction: diagnosis.recommendedAction,
        });
        continue;
      }

      let outcome: SendOutcome;
      try {
        outcome = await deps.sendNow({
          ownerId: input.ownerId,
          accessToken,
          message: {
            ...message,
            subject: repaired.subject,
            body: repaired.body,
            to_email: verifiedEmail,
          },
          lead,
          campaign,
          settings: context.settings,
          context,
          approvedBody: repaired.body,
          approvedSubject: repaired.subject,
          recipientEmail: verifiedEmail,
        });
      } catch (err) {
        outcome = {
          sent: false,
          retryable: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      if (outcome.sent) {
        sentNowIds.push(message.id);
        sentToday += 1;
        recordCampaignSend(context, message.campaign_id, now.getTime());
        fixesApplied.push("Sent immediately via Gmail — confirmed");
        await deps.persistMessagePatch(input.ownerId, message.id, {
          subject: repaired.subject,
          body: repaired.body,
          to_email: verifiedEmail,
          gatekeeper_status: "passed",
          gatekeeper_report: buildCleanReport(),
          gatekeeper_checked_at: now.toISOString(),
          last_send_error: null,
          error: null,
          scheduled_for: null,
          updated_at: now.toISOString(),
        });
        receipts.push({
          id: message.id,
          leadId: lead.id,
          business: businessName,
          outcome: "sent_now",
          recipientEmail: verifiedEmail,
          previousEmail: currentEmail || null,
          subject: repaired.subject,
          fixesApplied,
        });
      } else if (outcome.kind === "auth") {
        // Configuration refusal (Gmail connection or unverified sending
        // address): park as blocked_auth with the repaired copy saved, so
        // the scheduler sends it once the sender is fixed. Not a failure.
        const reason = outcome.error || "Sending is blocked until the Gmail connection is fixed.";
        await deps.persistMessagePatch(input.ownerId, message.id, {
          subject: repaired.subject,
          body: repaired.body,
          to_email: verifiedEmail,
          status: "blocked_auth",
          gatekeeper_status: "passed",
          gatekeeper_report: buildCleanReport(),
          gatekeeper_checked_at: now.toISOString(),
          processing_started_at: null,
          last_send_error: reason,
          error: reason,
          updated_at: now.toISOString(),
        });
        stillFailedItems.push({
          id: message.id,
          failureCategory: "gmail_auth",
          failureReason: reason,
          recommendedAction: "Fix the sending address or Gmail connection, then it will send automatically.",
        });
        receipts.push({
          id: message.id,
          leadId: lead.id,
          business: businessName,
          outcome: "still_failed",
          recipientEmail: verifiedEmail,
          previousEmail: currentEmail || null,
          subject: repaired.subject,
          fixesApplied,
          cantBeFixed: false,
          reason,
          recommendedAction: "Fix the sending address or Gmail connection, then it will send automatically.",
        });
      } else {
        const diagnosis = classifySendFailure(
          outcome.error || "Send failed with no error detail returned.",
          { email: verifiedEmail },
        );
        await deps.markFailed({ ownerId: input.ownerId, message, diagnosis });
        stillFailedItems.push({
          id: message.id,
          failureCategory: diagnosis.failureCategory,
          failureReason: diagnosis.failureReason,
          recommendedAction: diagnosis.recommendedAction,
        });
        receipts.push({
          id: message.id,
          leadId: lead.id,
          business: businessName,
          outcome: "still_failed",
          recipientEmail: verifiedEmail,
          previousEmail: currentEmail || null,
          subject: repaired.subject,
          fixesApplied,
          cantBeFixed: false,
          reason: diagnosis.failureReason,
          recommendedAction: diagnosis.recommendedAction,
        });
      }
      continue;
    }

    // Outside prime window OR daily cap reached -> schedule for next prime window.
    const plan = planEmailSchedule({
      candidates: [
        {
          id: message.id,
          lead,
          campaign,
          kind: message.kind,
          step: message.step,
        },
      ],
      now,
      // Campaign-capped rows roll to the next prime day, like daily-cap rows.
      capacity: {
        usedToday: campaignCap.capped ? context.settings.daily_limit : sentToday,
        dailyCap: context.settings.daily_limit,
      },
      bookedSlots,
    });
    const entry = plan.entries[0];
    if (!entry) {
      const diagnosis = classifySendFailure("Could not calculate a prime send window.", {
        email: verifiedEmail,
      });
      await deps.markFailed({ ownerId: input.ownerId, message, diagnosis });
      stillFailedItems.push({
        id: message.id,
        failureCategory: diagnosis.failureCategory,
        failureReason: diagnosis.failureReason,
        recommendedAction: diagnosis.recommendedAction,
      });
      receipts.push({
        id: message.id,
        leadId: lead.id,
        business: businessName,
        outcome: "still_failed",
        recipientEmail: verifiedEmail,
        previousEmail: currentEmail || null,
        subject: repaired.subject,
        fixesApplied,
        cantBeFixed: false,
        reason: diagnosis.failureReason,
        recommendedAction: diagnosis.recommendedAction,
      });
      continue;
    }

    bookedSlots.push(entry.scheduledFor);
    const localTimeLabel = entry.timeZone
      ? formatInTimeZone(new Date(entry.scheduledFor), entry.timeZone)
      : entry.scheduledFor;
    fixesApplied.push(`Scheduled for ${localTimeLabel} (prime window)`);

    await deps.persistMessagePatch(input.ownerId, message.id, {
      status: "scheduled",
      subject: repaired.subject,
      body: repaired.body,
      to_email: verifiedEmail,
      scheduled_for: entry.scheduledFor,
      schedule_timezone: entry.timeZone,
      schedule_reason: entry.reason,
      gatekeeper_status: "passed",
      gatekeeper_report: buildCleanReport(),
      gatekeeper_checked_at: now.toISOString(),
      last_send_error: null,
      error: null,
      processing_started_at: null,
      send_attempts: 0,
      updated_at: now.toISOString(),
    });
    scheduledIds.push(message.id);
    scheduledItems.push({
      id: message.id,
      scheduledFor: entry.scheduledFor,
      timeZone: entry.timeZone,
      reason: entry.reason,
    });
    receipts.push({
      id: message.id,
      leadId: lead.id,
      business: businessName,
      outcome: "scheduled",
      recipientEmail: verifiedEmail,
      previousEmail: currentEmail || null,
      subject: repaired.subject,
      scheduledFor: entry.scheduledFor,
      timeZone: entry.timeZone,
      scheduleReason: entry.reason,
      fixesApplied,
    });
  }

  return {
    ok: stillFailedItems.length === 0 && needsRetryIds.length === 0,
    processed: targets.length,
    sentNowIds,
    scheduledIds,
    approvedIds,
    cantBeFixedIds,
    needsRetryIds,
    ...(retryReason ? { retryReason } : {}),
    scheduledItems,
    replacedEmails,
    stillFailedItems,
    receipts,
    summary: formatSummary({
      sentNowIds,
      scheduledIds,
      approvedIds,
      cantBeFixedIds,
      stillFailedItems,
    }),
  };
}
