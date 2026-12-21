/**
 * Autonomous "fix until pass, then promote" engine.
 *
 * Save to Approved / Save All go through the fix-and-promote path below.
 * Scheduling an already-approved email NEVER repairs or rewrites it: the exact
 * approved copy/hash is checked and queued unchanged, or held unchanged with
 * the reason. Auto-fix only happens on an explicit fix action. Other items get
 * a deterministic pre-repair, then the five-stage protocol. A passing item is promoted straight
 * to the user's chosen destination. A failing, still-fixable item is re-researched
 * and rewritten with its exact failed reasons, then re-checked in the same call.
 * Only a genuine human blocker (missing/invalid/suppressed contact, dead site)
 * or an item that still fails after `maxAttempts` is parked, always with one
 * specific reason — never "Rewrite them again".
 *
 * The endpoint processes a small chunk per request; the Studio keeps calling it
 * with the returned `needsAnotherPass` ids, so no user clicks are needed.
 */

import { stripUnresolvedPlaceholders } from "./ai/orchestrator";
import type { EmailRewriteItem, EmailRewriteWorkspaceState } from "./email-rewrite";
import {
  getRewriteStore,
  rewriteOneForPromotion,
  type PromotionRewriteResult,
  type RewriteOwnerSnapshot,
} from "./email-rewrite-server";
import { ensureLeadMicroResearch } from "./micro-research";
import {
  buildHumanFallbackSubject,
  enforceSingleCanonicalSignOff,
  humanTitleCase,
  validateAndNormalizeSubject,
} from "./outreach-rules";
import { runProtocol, type ProtocolLead, type ProtocolReceipt } from "./protocol/pipeline";
import {
  applyGreetingToBody,
  findAndVerifyDecisionMaker,
  isPollutedPersonName,
  resolveAppropriateGreeting,
  type DecisionMakerResult,
} from "./search/decisionMaker";
import { MAX_PROCESS_ATTEMPTS } from "./resilience/policy";
import { scheduleEmailsForBestWindows } from "./scheduler-server";
import {
  verifyOrRecoverRealEmail,
  type VerifyLeadLike,
} from "./email-verification/verifyAndRecover";
import { getLeadBouncedEmails } from "./send-failure";
import { supabaseServer } from "./supabase-server";
import { inspectGatekeeperBatch } from "./gatekeeper/server";
import { contentHash } from "./gatekeeper/hash";
import { checkExactScheduledCopy } from "./scheduled-repair";
import { isInitialOutreachMessage, type Lead, type Message } from "./types";

export const PROMOTE_MAX_ATTEMPTS = MAX_PROCESS_ATTEMPTS;
/** A short cooldown between self-healing passes, honoured by the client. */
export const PROMOTE_RETRY_DELAY_MS = 1_200;

export type PromoteTargetStatus = "approved" | "scheduled";

export interface PromoteItemInput {
  messageId: string;
  subject?: string;
  body?: string;
}

export interface PromotedEmail {
  id: string;
  status: Message["status"];
  subject: string;
  body: string;
  approvedAt: string | null;
  scheduledFor?: string | null;
  timeZone?: string | null;
}

export interface PromoteNeedsAnotherPass {
  id: string;
  nextAttempt: number;
  remainingReasons: string[];
  retryDelayMs: number;
  subject: string;
  body: string;
}

export interface PromoteHeldItem {
  id: string;
  /** One specific, human-readable blocker. */
  reason: string;
  cantBeFixed?: boolean;
  subject?: string;
  body?: string;
}

export interface PromoteResponse {
  ok: boolean;
  targetStatus: PromoteTargetStatus;
  promotedIds: string[];
  promoted: PromotedEmail[];
  alreadyFinalizedIds: string[];
  needsAnotherPass: PromoteNeedsAnotherPass[];
  heldItems: PromoteHeldItem[];
  workspace: EmailRewriteWorkspaceState;
  message: string;
}

export interface PromoteDeps {
  rewrite: (input: {
    ownerId: string;
    message: Message;
    lead: Lead;
    snap: RewriteOwnerSnapshot;
    existingItem?: EmailRewriteItem;
    instruction: string;
  }) => Promise<PromotionRewriteResult>;
  findDecisionMaker: typeof findAndVerifyDecisionMaker;
  ensureResearch: (ownerId: string, lead: Lead) => Promise<Lead>;
  verifyEmail: typeof verifyOrRecoverRealEmail;
  schedule: (ownerId: string, messageIds: string[]) => Promise<{ scheduled: number; info: string }>;
  inspectGatekeeper: typeof inspectGatekeeperBatch;
  readScheduled: (
    ownerId: string,
    ids: string[],
  ) => Promise<
    Array<{
      id: string;
      status?: string;
      scheduled_for: string | null;
      schedule_timezone: string | null;
      schedule_reason: string | null;
      gatekeeper_status?: string | null;
      last_send_error?: string | null;
    }>
  >;
}

let testDeps: Partial<PromoteDeps> | null = null;

export function __configurePromoteDepsForTests(deps: Partial<PromoteDeps> | null): void {
  testDeps = deps;
}

function defaultDeps(): PromoteDeps {
  return {
    rewrite: rewriteOneForPromotion,
    findDecisionMaker: findAndVerifyDecisionMaker,
    ensureResearch: (ownerId, lead) => ensureLeadMicroResearch(ownerId, lead, { forceRefresh: true }),
    verifyEmail: verifyOrRecoverRealEmail,
    inspectGatekeeper: inspectGatekeeperBatch,
    schedule: async (ownerId, messageIds) => {
      const plan = await scheduleEmailsForBestWindows(ownerId, { messageIds, statuses: ["approved"] });
      return { scheduled: plan.scheduled, info: plan.info };
    },
    readScheduled: async (ownerId, ids) => {
      if (!supabaseServer || ids.length === 0) return [];
      const { data } = await supabaseServer
        .from("messages")
        .select("id, status, scheduled_for, schedule_timezone, schedule_reason, gatekeeper_status, last_send_error")
        .eq("owner_id", ownerId)
        .in("id", ids);
      return ((data ?? []) as Record<string, unknown>[]).map((row) => ({
        id: String(row.id ?? ""),
        status: String(row.status ?? ""),
        scheduled_for: row.scheduled_for ? String(row.scheduled_for) : null,
        schedule_timezone: row.schedule_timezone ? String(row.schedule_timezone) : null,
        schedule_reason: row.schedule_reason ? String(row.schedule_reason) : null,
        gatekeeper_status: row.gatekeeper_status ? String(row.gatekeeper_status) : null,
        last_send_error: row.last_send_error ? String(row.last_send_error) : null,
      }));
    },
  };
}

function depsForRun(): PromoteDeps {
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

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const STOPPED_LEAD_STATUSES = new Set([
  "do_not_contact",
  "opted_out",
  "unsubscribed",
  "bounced",
  "suppressed",
  "disqualified",
  "converted",
  "stopped",
]);

/** A blocker no amount of rewriting can clear; everything else is auto-fixable. */
function humanBlockerFor(lead: Lead | undefined): string | null {
  if (!lead) return "Missing prospect record";
  const email = String(lead.email ?? "").trim();
  if (!email) return "Missing recipient email address";
  if (!EMAIL_RE.test(email) || /\.(invalid|test|example|localhost)$/i.test(email)) return "Invalid recipient email address";
  if (STOPPED_LEAD_STATUSES.has(String(lead.status ?? "").toLowerCase())) {
    return `Contact is ${String(lead.status).replace(/_/g, " ")}`;
  }
  return null;
}

function senderNameOf(snap: RewriteOwnerSnapshot): string {
  return snap.settings.sender_name || snap.userContext.variables.USER_NAME || "";
}

function failedReasons(receipt: ProtocolReceipt): string[] {
  return receipt.stages
    .filter((stage) => !stage.passed)
    .flatMap((stage) => stage.reasons.map((reason) => `[Stage ${stage.stage} · ${stage.name}] ${reason}`));
}

function greetingFor(lead: Lead): string {
  return resolveAppropriateGreeting({
    contactName: lead.contact_name,
    contactTitle: lead.role,
    role: lead.role,
    verified: lead.contact_name_verified === true,
    business: lead.business,
    email: lead.email,
  });
}

/**
 * Deterministic, $0 repair that always runs before the protocol: verified name
 * lookup when needed, then the exact greeting, placeholders removed, and one
 * canonical sign-off.
 */
function repairCopy(input: {
  lead: Lead;
  subject: string;
  body: string;
  senderName: string;
  company?: string | null;
  role?: string | null;
}): { subject: string; body: string; greeting: string } {
  const greeting = greetingFor(input.lead);
  const greeted = applyGreetingToBody(input.body, greeting);
  const single = enforceSingleCanonicalSignOff(greeted, input.senderName, {
    company: input.company ?? "",
    role: input.role ?? "",
  });
  const strippedSubject = stripUnresolvedPlaceholders(input.subject).trim();
  const subjCheck = validateAndNormalizeSubject(strippedSubject, {
    companyName: input.lead.business,
    contactName: input.lead.contact_name,
  });
  return {
    subject: subjCheck.soundsGenerated
      ? buildHumanFallbackSubject({ companyName: input.lead.business, contactName: input.lead.contact_name, kind: "initial", issues: [input.body] })
      : subjCheck.onlyCaseFixed
        ? humanTitleCase(subjCheck.normalizedSubject)
        : strippedSubject,
    body: stripUnresolvedPlaceholders(single),
    greeting,
  };
}

function buildFixInstruction(input: {
  reasons: string[];
  greeting: string;
  lead: Lead;
  attempt: number;
  maxAttempts: number;
}): string {
  return `AUTONOMOUS SELF-HEALING PASS ${input.attempt} of ${input.maxAttempts}.
This email was rejected by the send protocol. Rewrite the whole email from scratch and fix exactly these failures, adding no new claims:
${input.reasons.map((reason) => `- ${reason}`).join("\n")}

Hard requirements:
- Start with exactly: ${input.greeting}
- Use one sign-off only, signed by the sender.
- Open with your own warm, specific sentence grounded in the verified research; never recite or lightly rewrite the prospect's own site copy and never begin with "I noticed" or "When visitors land".
- No placeholders, no marketing jargon, no call/meeting ask on Touch 1.
- Never invent facts about ${input.lead.business ?? "the prospect"} — use only the verified record.`;
}

/**
 * Resolve and promote a small chunk of Studio items.
 *
 * Nothing is deleted from `public.messages`; finalized rows are only pruned from
 * the Studio workspace and reported so the UI can remove their cards.
 */
export async function resolveAndPromote(input: {
  ownerId: string;
  items: PromoteItemInput[];
  targetStatus: PromoteTargetStatus;
  attempt?: number;
  maxAttempts?: number;
}): Promise<PromoteResponse> {
  const targetStatus: PromoteTargetStatus = input.targetStatus === "scheduled" ? "scheduled" : "approved";
  const attempt = Math.max(1, Math.floor(input.attempt ?? 1));
  const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? PROMOTE_MAX_ATTEMPTS));
  const cleanItems = Array.from(
    new Map(
      (input.items ?? [])
        .map((item) => ({ ...item, messageId: String(item?.messageId ?? "").trim() }))
        .filter((item) => Boolean(item.messageId))
        .map((item) => [item.messageId, item] as const),
    ).values(),
  );
  if (cleanItems.length === 0) {
    const err = new Error("Select at least one email to promote.") as Error & { status?: number };
    err.status = 400;
    throw err;
  }

  const store = getRewriteStore();
  const deps = depsForRun();
  const [snap, wsRaw] = await Promise.all([
    store.loadOwnerSnapshot(input.ownerId),
    store.loadWorkspace(input.ownerId),
  ]);
  const messageById = new Map(snap.messages.map((message) => [message.id, message] as const));
  const leadById = new Map(snap.leads.map((lead) => [lead.id, lead] as const));
  const workspace: EmailRewriteWorkspaceState = wsRaw ?? {
    ownerId: input.ownerId,
    activeJobId: null,
    lastScope: "all",
    pausedForQuota: false,
    pausedMessage: null,
    kbSectionsUsed: [],
    kbGaps: [],
    crossLeadSummary: null,
    itemsByMessageId: {},
    updatedAt: new Date().toISOString(),
  };
  const nextItems = { ...workspace.itemsByMessageId };
  const nowIso = new Date().toISOString();

  const promoted: PromotedEmail[] = [];
  const promotedIds: string[] = [];
  const alreadyFinalizedIds: string[] = [];
  const needsAnotherPass: PromoteNeedsAnotherPass[] = [];
  const heldItems: PromoteHeldItem[] = [];
  const senderName = senderNameOf(snap);

  const hold = async (
    item: PromoteItemInput,
    reason: string,
    subject?: string,
    body?: string,
    options?: { permanent?: boolean },
  ) => {
    const permanent = Boolean(options?.permanent);
    heldItems.push({
      id: item.messageId,
      reason,
      ...(permanent ? { cantBeFixed: true } : {}),
      subject,
      body,
    });
    const existing = nextItems[item.messageId];
    if (existing) {
      nextItems[item.messageId] = {
        ...existing,
        ...(subject !== undefined ? { rewrittenSubject: subject } : {}),
        ...(body !== undefined ? { rewrittenBody: body } : {}),
        status: "rewritten",
        statusReason: reason,
        updatedAt: nowIso,
      };
    }
    if (supabaseServer && messageById.has(item.messageId)) {
      const heldReport = {
        checkedAt: nowIso,
        passed: false,
        score: 0,
        checks: [],
        reasons: [reason],
        fixable: permanent ? "human_only_blocker" : "auto_fixable",
        ...(permanent ? { cantBeFixed: true, cantBeFixedReason: reason } : {}),
        ...(subject ? { suggestedSubject: subject } : {}),
        ...(body ? { suggestedBody: body } : {}),
      };
      const patch: Record<string, unknown> = {
        gatekeeper_status: "held",
        gatekeeper_score: 0,
        gatekeeper_report: heldReport,
        gatekeeper_checked_at: nowIso,
        last_send_error: reason,
        updated_at: nowIso,
      };
      const { error } = await supabaseServer
        .from("messages")
        .update(patch as never)
        .eq("owner_id", input.ownerId)
        .eq("id", item.messageId);
      if (error && /gatekeeper_report|last_send_error/.test(error.message)) {
        delete patch.gatekeeper_report;
        delete patch.last_send_error;
        await supabaseServer
          .from("messages")
          .update(patch as never)
          .eq("owner_id", input.ownerId)
          .eq("id", item.messageId);
      }
    }
  };

  for (const item of cleanItems) {
    const id = item.messageId;
    const message = messageById.get(id);
    const existingItem = nextItems[id];

    if (!message) {
      await hold(item, "Email not found", undefined, undefined, { permanent: true });
      continue;
    }
    if (!isInitialOutreachMessage(message)) {
      alreadyFinalizedIds.push(id);
      delete nextItems[id];
      continue;
    }
    // 1. Finalized rows are reported, never rewritten and never written.
    const alreadyFinalized =
      (targetStatus === "scheduled" && message.status === "scheduled" && Boolean(message.scheduled_for)) ||
      (targetStatus === "approved" && message.status === "approved") ||
      (message.status === "sent" && Boolean(message.gmail_id));
    if (alreadyFinalized) {
      alreadyFinalizedIds.push(id);
      delete nextItems[id];
      continue;
    }

    // Scheduling approved mail: exact approved copy only. No client/workspace
    // draft substitution, recipient hunt, decision-maker lookup, research,
    // deterministic repair, or AI rewrite — those belong to explicit Fix.
    if (targetStatus === "scheduled" && message.status === "approved") {
      const exactSubject = message.subject ?? "";
      const exactBody = message.body ?? "";
      const exactLead = leadById.get(message.lead_id);
      const storedHash =
        message.gatekeeper_verified_hash || message.gatekeeper_report?.verifiedContentHash || null;
      const blocker = humanBlockerFor(exactLead);
      if (blocker) {
        await hold(item, blocker, undefined, undefined, { permanent: true });
        continue;
      }
      if (message.gatekeeper_status !== "passed") {
        await hold(
          item,
          "Not Gatekeeper-passed: the exact approved copy is held unchanged. Run an explicit fix or Gatekeeper check before scheduling.",
        );
        continue;
      }
      if (storedHash && storedHash !== contentHash(exactSubject, exactBody)) {
        await hold(
          item,
          "The approved copy changed after its Gatekeeper pass, so it is held unchanged for a fresh check.",
        );
        continue;
      }
      const exactCheck = checkExactScheduledCopy({
        message: { id, lead_id: message.lead_id, subject: exactSubject, body: exactBody, kind: message.kind, status: message.status },
        lead: exactLead as never,
        senderName,
        senderCompany: snap.settings.sender_company,
        senderRole: snap.settings.sender_role,
        verifiedHash: storedHash,
      });
      if (!exactCheck.passed) {
        await hold(item, exactCheck.reasons[0] ?? "The exact approved copy did not pass the scheduling check.");
        continue;
      }
      let plan: { scheduled: number; info: string } = { scheduled: 0, info: "" };
      try {
        plan = await deps.schedule(input.ownerId, [id]);
      } catch {
        plan = { scheduled: 0, info: "" };
      }
      const rows = await deps.readScheduled(input.ownerId, [id]);
      const scheduledRow = rows.find((entry) => entry.id === id);
      const isScheduled =
        plan.scheduled > 0 &&
        (scheduledRow?.status === "scheduled" || scheduledRow?.status === undefined) &&
        Boolean(scheduledRow?.scheduled_for);
      if (!isScheduled) {
        const exactReason = scheduledRow?.last_send_error?.trim() ?? "";
        await hold(
          item,
          exactReason
            ? `Held before scheduling: ${exactReason}`
            : `Database did not confirm status=scheduled with scheduled_for after scheduling (${plan.info || "no scheduler confirmation"}).`,
        );
        continue;
      }
      promoted.push({
        id,
        status: "scheduled",
        subject: exactSubject,
        body: exactBody,
        approvedAt: message.approved_at ?? null,
        scheduledFor: scheduledRow?.scheduled_for ?? null,
        timeZone: scheduledRow?.schedule_timezone ?? null,
      });
      promotedIds.push(id);
      delete nextItems[id];
      continue;
    }

    let baseLead = leadById.get(message.lead_id);
    let failedEmailVerifyReason: string | null = null;
    if (baseLead) {
      const offlineTestMode = Boolean(testDeps && !testDeps.verifyEmail);
      const verification = await deps
        .verifyEmail({
          ownerId: input.ownerId,
          lead: baseLead as unknown as VerifyLeadLike,
          currentEmail: message.to_email ?? baseLead.email,
          excludedEmails: getLeadBouncedEmails(baseLead),
          deepHunt: targetStatus === "scheduled",
          timeoutMs: targetStatus === "scheduled" ? 12_000 : 6_000,
          ...(offlineTestMode ? { skipDns: true, skipSiteFetch: true, skipWebSearch: true, persist: false } : {}),
        })
        .catch(() => null);
      if (verification?.ok && verification.email) {
        baseLead = {
          ...baseLead,
          email: verification.email,
          email_norm: verification.email,
          email_verified: true,
          ...(baseLead.status === "bounced" ? { status: "approved", do_not_contact: false } : {}),
        };
        leadById.set(baseLead.id, baseLead);
      } else if (verification && !verification.ok && !offlineTestMode) {
        failedEmailVerifyReason =
          verification.reason ?? "No valid replacement email exists on their website or online.";
      }
    }
    const blocker = humanBlockerFor(baseLead) ?? failedEmailVerifyReason;
    if (blocker) {
      await hold(item, blocker, undefined, undefined, { permanent: true });
      continue;
    }
    let lead = baseLead!;

    // 2. Deterministic pre-repair: hunt for the real decision maker first when
    //    the stored name is missing or polluted, then repair greeting + sign-off.
    if (
      lead.contact_name_verified !== true ||
      isPollutedPersonName(lead.contact_name, lead.business)
    ) {
      try {
        const found: DecisionMakerResult = await deps.findDecisionMaker({
          business: lead.business,
          website: lead.website,
          email: lead.email,
          location: lead.location,
          ownerId: input.ownerId,
          leadId: lead.id,
        });
        if (found.name) {
          lead = {
            ...lead,
            contact_name: found.name,
            role: found.title ?? lead.role,
            contact_name_verified: true,
            contact_name_evidence: found.evidence
              ? {
                  sourceUrl: found.evidence.sourceUrl,
                  quote: found.evidence.quote,
                  matchedRole: found.title ?? "Decision Maker",
                  method: found.method === "own_domain" ? "live_site_quote" : "linkedin_match",
                }
              : null,
          };
          leadById.set(lead.id, lead);
        }
      } catch {
        /* a lookup failure never blocks the safe greeting */
      }
    }

    let subject = stripUnresolvedPlaceholders(
      (item.subject ?? existingItem?.rewrittenSubject ?? message.subject ?? "").trim(),
    );
    let body = stripUnresolvedPlaceholders(
      (item.body ?? existingItem?.rewrittenBody ?? message.body ?? "").trim(),
    );
    if (!subject || !body) {
      await hold(item, "This email has no subject or body to save.", undefined, undefined, { permanent: true });
      continue;
    }

    let repaired = repairCopy({
      lead,
      subject,
      body,
      senderName,
      company: snap.settings.sender_company,
      role: snap.settings.sender_role,
    });
    subject = repaired.subject;
    body = repaired.body;

    const runCheck = (): ProtocolReceipt =>
      runProtocol({
        message: { id, subject, body, kind: message.kind, status: message.status },
        lead: lead as unknown as ProtocolLead,
        senderName,
        senderCompany: snap.settings.sender_company,
        senderRole: snap.settings.sender_role,
        intent: targetStatus === "scheduled" ? "schedule" : "send",
        explicitIds: [id],
      });

    // 3. Full five-stage protocol on the repaired copy.
    let receipt = runCheck();
    let lastReasons = failedReasons(receipt);

    // 4. Auto-fixable failure: ONE live re-research + protocol-guided rewrite
    //    per pass. If it still fails, the client runs the next pass; one weak
    //    provider response can never burn the whole allowance inside a request.
    if (!receipt.passed && attempt < maxAttempts) {
      const researchFailed = receipt.stages.some((stage) => stage.stage === 2 && !stage.passed);
      if (researchFailed) {
        try {
          lead = await deps.ensureResearch(input.ownerId, lead);
          leadById.set(lead.id, lead);
        } catch {
          /* keep the stored record; the rewrite still uses whatever is verified */
        }
      }

      let rewritten: PromotionRewriteResult | null = null;
      try {
        rewritten = await deps.rewrite({
          ownerId: input.ownerId,
          message: { ...message, subject, body },
          lead,
          snap,
          existingItem: nextItems[id],
          instruction: buildFixInstruction({
            reasons: lastReasons,
            greeting: repaired.greeting,
            lead,
            attempt,
            maxAttempts,
          }),
        });
      } catch {
        rewritten = null;
      }

      if (!rewritten) {
        lastReasons = [
          ...lastReasons,
          "The AI rewrite could not be completed; it will be retried automatically.",
        ];
      } else {
        repaired = repairCopy({
          lead,
          subject: rewritten.subject,
          body: rewritten.body,
          senderName,
          company: snap.settings.sender_company,
          role: snap.settings.sender_role,
        });
        const postSubj = validateAndNormalizeSubject(repaired.subject, {
          companyName: lead.business,
          contactName: lead.contact_name,
        });
        if (postSubj.soundsGenerated) {
          repaired = {
            ...repaired,
            subject: buildHumanFallbackSubject({
              companyName: lead.business,
              contactName: lead.contact_name,
              hooks: lead.research?.appreciation_hooks,
              issues: (lead.research?.verified_site_issues ?? []).map((issue) => String(issue.issue ?? "")),
              kind: message.kind,
            }),
          };
        } else if (postSubj.onlyCaseFixed && postSubj.normalizedSubject) {
          repaired = { ...repaired, subject: postSubj.normalizedSubject };
        }
        subject = repaired.subject;
        body = repaired.body;
        receipt = runCheck();
        lastReasons = failedReasons(receipt);
      }
    }

    if (receipt.passed) {
      // 5. Save exact copy as awaiting approval, run the full Gatekeeper
      // (deterministic + research + semantic), and only then approve.
      // Protocol alone never mints a Gatekeeper pass.
      const candidateSubject = receipt.subject || subject;
      const candidateBody = receipt.body || body;
      const savedPending = await store.updateMessageFields(input.ownerId, id, {
        subject: candidateSubject,
        body: candidateBody,
        angle: existingItem?.analysis?.chosenPattern.framework ?? message.angle,
        rationale: existingItem?.analysis?.chosenPattern.overallReason ?? message.rationale,
        status: "pending_approval",
        approved_at: null,
        gatekeeper_status: "pending",
      });
      if (!savedPending) {
        await hold(item, "The email changed on the server before it could be saved.", subject, body);
        continue;
      }
      let inspection;
      try {
        inspection = await deps.inspectGatekeeper({
          ownerId: input.ownerId,
          messageIds: [id],
          intent: targetStatus === "scheduled" ? "schedule" : "send",
        });
      } catch (err) {
        await hold(item, `Gatekeeper check could not run: ${err instanceof Error ? err.message : String(err)}`, candidateSubject, candidateBody);
        continue;
      }
      if (!inspection.passed.some((entry) => entry.messageId === id)) {
        const failed = [...inspection.held, ...(inspection.blocked ?? []) ].find((entry) => entry.messageId === id);
        const reason = failed?.report?.checks?.find((check) => !check.passed)?.reason
          ?? "Held by the Gatekeeper. Fix the flagged issue and re-run the check.";
        await hold(item, reason, candidateSubject, candidateBody);
        continue;
      }
      const approvedAt = new Date().toISOString();
      const row = await store.updateMessageFields(input.ownerId, id, {
        subject: candidateSubject,
        body: candidateBody,
        status: "approved",
        approved_at: approvedAt,
        gatekeeper_status: "passed",
      });
      if (!row || row.status !== "approved") {
        await hold(item, "The email changed on the server before it could be saved.", subject, body);
        continue;
      }
      const savedSubject = row.subject ?? subject;
      const savedBody = row.body ?? body;

      if (targetStatus === "scheduled") {
        let plan: { scheduled: number; info: string } = { scheduled: 0, info: "" };
        try {
          plan = await deps.schedule(input.ownerId, [id]);
        } catch {
          plan = { scheduled: 0, info: "" };
        }
        const rows = await deps.readScheduled(input.ownerId, [id]);
        const scheduledRow = rows.find((entry) => entry.id === id);
        const isScheduled =
          plan.scheduled > 0 &&
          (scheduledRow?.status === "scheduled" || scheduledRow?.status === undefined) &&
          Boolean(scheduledRow?.scheduled_for);
        if (!isScheduled) {
          // The scheduler holds a row on purpose when its copy or recipient
          // cannot pass (the exact reason is already written on the row), so a
          // protocol hold is never reported as a database failure. Only a row
          // with no hold reason at all is a real database error.
          const exactReason = scheduledRow?.last_send_error?.trim() ?? "";
          const heldByProtocol =
            scheduledRow?.gatekeeper_status === "held" || Boolean(exactReason);
          await hold(
            item,
            heldByProtocol
              ? `Held before scheduling: ${exactReason || "the outreach protocol did not pass this copy."}`
              : `Database did not confirm status=scheduled with scheduled_for after scheduling (${plan.info || "no scheduler confirmation"}).`,
            savedSubject,
            savedBody,
          );
          continue;
        }
        promoted.push({
          id,
          status: "scheduled",
          subject: savedSubject,
          body: savedBody,
          approvedAt: row.approved_at ?? approvedAt,
          scheduledFor: scheduledRow?.scheduled_for ?? null,
          timeZone: scheduledRow?.schedule_timezone ?? null,
        });
      } else {
        promoted.push({
          id,
          status: "approved",
          subject: savedSubject,
          body: savedBody,
          approvedAt: row.approved_at ?? approvedAt,
        });
      }

      promotedIds.push(id);
      delete nextItems[id];
      continue;
    }

    // 6. Still failing: hand the improved draft back for the next automatic
    //    pass, or park it after maxAttempts with the exact remaining reason.
    if (attempt < maxAttempts) {
      const retryDelayMs = PROMOTE_RETRY_DELAY_MS;
      needsAnotherPass.push({
        id,
        nextAttempt: attempt + 1,
        remainingReasons: lastReasons,
        retryDelayMs,
        subject,
        body,
      });
      const existing = nextItems[id];
      if (existing) {
        nextItems[id] = {
          ...existing,
          rewrittenSubject: subject,
          rewrittenBody: body,
          status: "rewritten",
          statusReason: lastReasons[0] ?? "Still being verified",
          check: {
            passed: false,
            attempts: attempt,
            issues: lastReasons,
            criteria: existing.check?.criteria ?? {
              kbGroundedOnly: false,
              noPlaceholdersOrWrongNames: false,
              matchesBrandVoice: false,
              clearCtaAndLengthFit: false,
              compliancePresent: false,
            },
          },
          updatedAt: nowIso,
        };
      }
      continue;
    }

    await hold(
      item,
      lastReasons[0] ??
        `Still failed the send protocol after ${maxAttempts} automatic rewrites.`,
      subject,
      body,
      { permanent: false },
    );
  }

  // Prune finalized rows from the persisted queue exactly like the other Studio
  // actions do; never touch the messages themselves.
  const nextWorkspace: EmailRewriteWorkspaceState = {
    ...workspace,
    itemsByMessageId: nextItems,
    updatedAt: new Date().toISOString(),
  };
  await store.saveWorkspace(input.ownerId, nextWorkspace);

  const destination = targetStatus === "scheduled" ? "Scheduled" : "Approved";
  const parts: string[] = [];
  if (promotedIds.length > 0) {
    parts.push(`Moved ${promotedIds.length} email${promotedIds.length === 1 ? "" : "s"} to ${destination}`);
  }
  if (alreadyFinalizedIds.length > 0) {
    parts.push(
      `removed ${alreadyFinalizedIds.length} already-scheduled/sent email${alreadyFinalizedIds.length === 1 ? "" : "s"} from Studio`,
    );
  }
  if (needsAnotherPass.length > 0) {
    parts.push(`${needsAnotherPass.length} still auto-fixing`);
  }
  if (heldItems.length > 0) {
    parts.push(`${heldItems.length} held (${heldItems[0]?.reason})`);
  }

  return {
    ok: promotedIds.length > 0 || alreadyFinalizedIds.length > 0,
    targetStatus,
    promotedIds,
    promoted,
    alreadyFinalizedIds,
    needsAnotherPass,
    heldItems,
    workspace: nextWorkspace,
    message: parts.length > 0 ? parts.join(" · ") : "Nothing was changed.",
  };
}
