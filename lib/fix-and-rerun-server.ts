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
import { checkSendWindow } from "./outreach-utils";
import { enforceSingleCanonicalSignOff } from "./outreach-rules";
import {
  fastSelfHealScheduledCopy,
  repairScheduledCopy,
  type ScheduledRepairContext,
  type ScheduledRepairResult,
} from "./scheduled-repair";
import { planEmailSchedule } from "./scheduler-plan";
import {
  loadGoogleAccessToken,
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
  localMinutes,
  resolveLeadTimezoneDetail,
  statusForMoment,
  zonedParts,
} from "./send-timing";
import { supabaseServer } from "./supabase-server";
import type { Campaign, Lead, Message, Settings } from "./types";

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
}

export interface FixAndRerunResult {
  ok: boolean;
  processed: number;
  sentNowIds: string[];
  scheduledIds: string[];
  scheduledItems: FixAndRerunScheduledItem[];
  replacedEmails: FixAndRerunReplacedEmail[];
  stillFailedItems: FixAndRerunStillFailedItem[];
  summary: string;
}

export interface FixAndRerunDeps {
  loadContext: (ownerId: string) => Promise<OwnerContext>;
  loadAccessToken: (ownerId: string) => Promise<string | null>;
  verifyEmail: (input: VerifyRecoverInput) => Promise<VerifyRecoverResult>;
  ensureResearch: (ownerId: string, lead: Lead) => Promise<Lead>;
  repairCopy: (context: ScheduledRepairContext) => ScheduledRepairResult;
  selfHealCopy: (context: ScheduledRepairContext) => Promise<ScheduledRepairResult>;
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
  return { ...defaultDeps(), ...(testDeps ?? {}) };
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

function formatSummary(res: {
  sentNowIds: string[];
  scheduledIds: string[];
  stillFailedItems: FixAndRerunStillFailedItem[];
}): string {
  const parts: string[] = [];
  if (res.sentNowIds.length > 0) {
    parts.push(`${res.sentNowIds.length} sent now`);
  }
  if (res.scheduledIds.length > 0) {
    parts.push(`${res.scheduledIds.length} fixed & scheduled for prime window`);
  }
  if (res.stillFailedItems.length > 0) {
    const first = res.stillFailedItems[0];
    const label =
      first?.failureCategory === "gmail_auth"
        ? "needs Google reconnect"
        : first?.failureCategory === "invalid_email"
          ? "needs manual email"
          : "still needs attention";
    parts.push(`${res.stillFailedItems.length} ${label}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "No failed emails needed action.";
}

export async function fixAndRerunFailedMessages(input: {
  ownerId: string;
  messageIds?: string[];
  gmailToken?: string | null;
}): Promise<FixAndRerunResult> {
  const deps = depsForRun();
  const context = await deps.loadContext(input.ownerId);
  const now = deps.now ? deps.now() : new Date();

  const wantedIds =
    Array.isArray(input.messageIds) && input.messageIds.length > 0
      ? new Set(input.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean))
      : null;

  const targets = context.messages.filter((m) => {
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
  const scheduledItems: FixAndRerunScheduledItem[] = [];
  const replacedEmails: FixAndRerunReplacedEmail[] = [];
  const stillFailedItems: FixAndRerunStillFailedItem[] = [];
  let sentToday = context.sentToday;

  for (const message of targets) {
    let lead = leadMap.get(message.lead_id) ?? null;
    if (!lead) {
      const diagnosis = classifySendFailure("Missing prospect record", { email: message.to_email });
      await deps.markFailed({ ownerId: input.ownerId, message, diagnosis });
      stillFailedItems.push({
        id: message.id,
        failureCategory: diagnosis.failureCategory,
        failureReason: diagnosis.failureReason,
        recommendedAction: diagnosis.recommendedAction,
      });
      continue;
    }

    const existingDiagnosis = readFailureDiagnosisFromMessage(message, lead.email);
    const leadStatus = String(lead.status ?? "").toLowerCase();
    const replied =
      leadStatus === "replied" ||
      context.replies.some(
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
      const diagnosis = classifySendFailure("Prospect already replied or opted out.", {
        email: message.to_email ?? lead.email,
      });
      await deps.markFailed({ ownerId: input.ownerId, message, diagnosis });
      stillFailedItems.push({
        id: message.id,
        failureCategory: diagnosis.failureCategory,
        failureReason: diagnosis.failureReason,
        recommendedAction: diagnosis.recommendedAction,
      });
      continue;
    }

    // 1. Collect ALL known bounced/dead emails so we NEVER try them again.
    const currentEmail = (message.to_email || lead.email || "").trim().toLowerCase();
    const looksLikeBouncedCurrent =
      Boolean(currentEmail) &&
      (existingDiagnosis.failureCategory === "invalid_email" ||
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

    // 2. Always verify / replace email first via verifyOrRecoverRealEmail.
    const verification = await deps
      .verifyEmail({
        ownerId: input.ownerId,
        lead: lead as unknown as VerifyLeadLike,
        currentEmail: currentEmail || null,
        excludedEmails,
        forceReverify:
          Boolean(currentEmail && excludedEmails.includes(currentEmail)) ||
          existingDiagnosis.failureCategory === "invalid_email",
        timeoutMs: 8_000,
      })
      .catch(() => null);

    if (!verification || !verification.ok || !verification.email) {
      const deadLabel = excludedEmails[0] || currentEmail;
      const reason = deadLabel
        ? `Email (${deadLabel}) bounced and no valid replacement email was found on their website or online.`
        : "No valid replacement email was found on their website or online.";
      const diagnosis: SendFailureDiagnosis = {
        failureCategory: "invalid_email",
        failureReason: reason,
        recommendedAction: "Enter a verified email manually or archive this prospect.",
        ...(deadLabel ? { bouncedEmail: deadLabel } : {}),
        ...(excludedEmails.length ? { bouncedEmails: excludedEmails } : {}),
      };
      await deps.markFailed({ ownerId: input.ownerId, message, diagnosis });
      stillFailedItems.push({
        id: message.id,
        failureCategory: diagnosis.failureCategory,
        failureReason: diagnosis.failureReason,
        recommendedAction: diagnosis.recommendedAction,
      });
      continue;
    }

    const verifiedEmail = verification.email.trim().toLowerCase();
    const emailWasReplaced = Boolean(verifiedEmail && verifiedEmail !== currentEmail);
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

    // 3. Re-verify greeting + repair copy / protocol / research issues automatically.
    const appropriateGreeting = resolveAppropriateGreeting({
      contactName: lead.contact_name,
      contactTitle: lead.role,
      role: lead.role,
      verified: lead.contact_name_verified === true,
      business: lead.business,
      email: verifiedEmail,
    });
    const greetedBody = applyGreetingToBody(message.body ?? "", appropriateGreeting);
    const canonicalBody = enforceSingleCanonicalSignOff(greetedBody, context.settings.sender_name || "", {
      company: context.settings.sender_company,
      role: context.settings.sender_role,
    });

    const repairContext: ScheduledRepairContext = {
      message: {
        id: message.id,
        lead_id: message.lead_id,
        subject: message.subject,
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
    if (!repaired.passed) {
      if (!lead.research || lead.research.insufficient_data) {
        try {
          lead = await deps.ensureResearch(input.ownerId, lead);
          leadMap.set(lead.id, lead);
          repairContext.lead = lead as unknown as ScheduledRepairContext["lead"];
        } catch {
          /* continue with existing research */
        }
      }
      repaired = await deps.selfHealCopy(repairContext);
    }

    if (!repaired.passed) {
      const diagnosis = classifySendFailure(
        repaired.reasons[0] ?? "Greeting or copy failed send protocol",
        {
          email: verifiedEmail,
          gatekeeperReasons: repaired.reasons,
        },
      );
      await deps.markFailed({ ownerId: input.ownerId, message, diagnosis });
      stillFailedItems.push({
        id: message.id,
        failureCategory: diagnosis.failureCategory,
        failureReason: diagnosis.failureReason,
        recommendedAction: diagnosis.recommendedAction,
      });
      continue;
    }

    // 4. Smart Send-Now vs Schedule decision (inside prime window + under daily cap).
    const campaign = message.campaign_id ? campaignMap.get(message.campaign_id) ?? null : null;
    const insidePrime = isInsidePrimeWindowNow(lead, campaign, context.settings, now);
    const underCap = sentToday < context.settings.daily_limit;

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
        await deps.persistMessagePatch(input.ownerId, message.id, {
          subject: repaired.subject,
          body: repaired.body,
          to_email: verifiedEmail,
          gatekeeper_status: "passed",
          last_send_error: null,
          error: null,
          scheduled_for: null,
          updated_at: now.toISOString(),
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
      capacity: { usedToday: sentToday, dailyCap: context.settings.daily_limit },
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
      continue;
    }

    bookedSlots.push(entry.scheduledFor);
    const cleanedReport = mergeDiagnosisIntoGatekeeperReport(message.gatekeeper_report, {
      failureCategory: "protocol_or_copy",
      failureReason: "",
      recommendedAction: "",
      ...(excludedEmails.length ? { bouncedEmails: excludedEmails } : {}),
    });
    delete cleanedReport.failureCategory;
    delete cleanedReport.failureReason;
    delete cleanedReport.recommendedAction;

    await deps.persistMessagePatch(input.ownerId, message.id, {
      status: "scheduled",
      subject: repaired.subject,
      body: repaired.body,
      to_email: verifiedEmail,
      scheduled_for: entry.scheduledFor,
      schedule_timezone: entry.timeZone,
      schedule_reason: entry.reason,
      gatekeeper_status: "passed",
      gatekeeper_report: cleanedReport,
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
  }

  return {
    ok: stillFailedItems.length === 0,
    processed: targets.length,
    sentNowIds,
    scheduledIds,
    scheduledItems,
    replacedEmails,
    stillFailedItems,
    summary: formatSummary({ sentNowIds, scheduledIds, stillFailedItems }),
  };
}
