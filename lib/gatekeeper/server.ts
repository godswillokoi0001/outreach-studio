/**
 * Server orchestration for the Outreach Gatekeeper.
 *
 * Inspection is chunked by the API route (3-4 emails per request), persisted
 * for every email, and never blocked by one bad row. A held email keeps its
 * report and a ready-to-apply suggestion; nothing is sent or scheduled here.
 */

import { supabaseServer } from "../supabase-server";
import { getSupabaseSettingsServer } from "../supabase-server";
import { confirmLeadResearchLive, ensureFreshResearchForDraft } from "../research";
import { researchIsStale } from "../research-batch";
import { receiptReasons, runProtocol, type ProtocolLead } from "../protocol/pipeline";
import { validateAndNormalizeSubject } from "../outreach-rules";
import { inspectEmailDeterministically } from "./inspect";
import { contentHash } from "./hash";
import { criticalGatekeeperBlocks, gatekeeperVerdict } from "./approval-gate";
import { assessResearchCompleteness } from "../research-completeness";
import {
  generateVerifiedGatekeeperFix,
  sanitizeGatekeeperCopy,
  verifyGatekeeperCopy,
  type GatekeeperAudit,
} from "./repair";
import { auditEmailSemantics } from "./semantic";
import { MAX_AUTO_FIX_ATTEMPTS, autoFixAttemptsOf, mergeGatekeeperReportAttempts } from "../held-diagnosis";
import {
  verifyOrRecoverRealEmail,
  type VerifyLeadLike,
} from "../email-verification/verifyAndRecover";
import { getLeadBouncedEmails } from "../send-failure";
import { repairUnverifiedGreeting } from "../contact-name";
import type {
  GatekeeperCheck,
  GatekeeperFix,
  GatekeeperInspection,
  GatekeeperLead,
  GatekeeperMessageInput,
  GatekeeperReport,
} from "./types";

export type GatekeeperIntent = "send" | "schedule" | "approve";

export interface GatekeeperBatchResult {
  passed: GatekeeperInspection[];
  held: GatekeeperInspection[];
  blocked: GatekeeperInspection[];
}

function mapMessageRow(row: Record<string, unknown>): GatekeeperMessageInput {
  return {
    id: String(row.id ?? ""),
    lead_id: String(row.lead_id ?? ""),
    subject: row.subject === null || row.subject === undefined ? null : String(row.subject),
    body: row.body === null || row.body === undefined ? null : String(row.body),
    kind: row.kind === "followup" ? "followup" : row.kind === "reply" ? "reply" : "initial",
    status: String(row.status ?? ""),
    to_email: row.to_email ? String(row.to_email) : null,
    priorReport:
      row.gatekeeper_report && typeof row.gatekeeper_report === "object"
        ? (row.gatekeeper_report as GatekeeperReport)
        : null,
    gatekeeper_status: row.gatekeeper_status ? String(row.gatekeeper_status) : null,
    gatekeeper_verified_hash: row.gatekeeper_verified_hash
      ? String(row.gatekeeper_verified_hash)
      : null,
  };
}

function mapLeadRow(row: Record<string, unknown>): GatekeeperLead {
  return {
    id: String(row.id ?? ""),
    business: row.business ? String(row.business) : null,
    website: row.website ? String(row.website) : null,
    email: row.email ? String(row.email) : null,
    contact_name: row.contact_name ? String(row.contact_name) : null,
    role: row.role ? String(row.role) : null,
    contact_name_verified:
      typeof row.contact_name_verified === "boolean" ? row.contact_name_verified : undefined,
    contact_name_evidence:
      row.contact_name_evidence && typeof row.contact_name_evidence === "object"
        ? (row.contact_name_evidence as GatekeeperLead["contact_name_evidence"])
        : null,
    status: row.status ? String(row.status) : null,
    email_verified: typeof row.email_verified === "boolean" ? row.email_verified : null,
    email_verified_at: row.email_verified_at ? String(row.email_verified_at) : null,
    email_source: row.email_source ? String(row.email_source) : null,
    email_evidence_url: row.email_evidence_url ? String(row.email_evidence_url) : null,
    do_not_contact: typeof row.do_not_contact === "boolean" ? row.do_not_contact : null,
    research: (row.research as GatekeeperLead["research"]) ?? null,
    research_at: row.research_at ? String(row.research_at) : null,
    research_ok: typeof row.research_ok === "boolean" ? row.research_ok : null,
  };
}

export interface GatekeeperStore {
  loadMessages: (ownerId: string, ids: string[]) => Promise<Record<string, unknown>[]>;
  loadLeads: (ownerId: string, ids: string[]) => Promise<Record<string, unknown>[]>;
  loadSettings: (ownerId: string) => Promise<{ sender_name: string; sender_company: string; sender_role?: string }>;
  updateMessage: (
    ownerId: string,
    id: string,
    patch: Record<string, unknown>,
  ) => Promise<Record<string, unknown> | null>;
  loadKnowledge?: (ownerId: string) => Promise<{ masterKnowledge: string; samples: string }>;
}

let storeOverride: GatekeeperStore | null = null;
let auditOverride: GatekeeperAudit | null = null;
let recipientVerifierOverride: typeof verifyOrRecoverRealEmail | null = null;

/** Test seam for recipient verification (same call promote/schedule makes). */
export function __configureGatekeeperRecipientVerifierForTests(
  verifier: typeof verifyOrRecoverRealEmail | null,
): void {
  recipientVerifierOverride = verifier;
}

/**
 * Recipient verification is part of the pass verdict, not a schedule-time
 * surprise: the fix path released copy as "ready" that scheduling then held
 * because the address could not be verified. Same deep-hunt call, same
 * timeout as promote-to-scheduled, so pass here means pass there.
 * In unit tests (store overridden, no verifier configured) it is skipped.
 */
async function verifyRecipient(input: {
  ownerId: string;
  lead: GatekeeperLead;
  currentEmail: string | null | undefined;
}): Promise<{ ok: boolean; email: string | null; reason: string | null }> {
  if (storeOverride && !recipientVerifierOverride) {
    return { ok: true, email: input.currentEmail ?? input.lead.email ?? null, reason: null };
  }
  const verify = recipientVerifierOverride ?? verifyOrRecoverRealEmail;
  const result = await verify({
    ownerId: input.ownerId,
    lead: input.lead as unknown as VerifyLeadLike,
    currentEmail: input.currentEmail ?? input.lead.email,
    excludedEmails: getLeadBouncedEmails(input.lead as never),
    deepHunt: true,
    timeoutMs: 12_000,
  }).catch(() => null);
  if (!result) {
    return {
      ok: false,
      email: null,
      reason: "Recipient email could not be verified — the verification check did not complete.",
    };
  }
  return {
    ok: Boolean(result.ok && result.email),
    email: result.email ?? null,
    reason: result.ok
      ? null
      : result.reason ?? "Recipient email could not be verified.",
  };
}

/** Test seams: exactly the IO the Gatekeeper performs, nothing else. */
export function __configureGatekeeperStoreForTests(store: GatekeeperStore | null): void {
  storeOverride = store;
}

export function __configureGatekeeperAuditForTests(audit: GatekeeperAudit | null): void {
  auditOverride = audit;
}

const runAudit: GatekeeperAudit = (input) => (auditOverride ?? auditEmailSemantics)(input);

function gatekeeperStore(): GatekeeperStore {
  if (storeOverride) return storeOverride;
  return {
    loadMessages: async (ownerId, ids) => {
      if (!supabaseServer) throw new Error("The workspace database is not configured.");
      const { data, error } = await supabaseServer
        .from("messages")
        .select("id, owner_id, lead_id, subject, body, kind, status, to_email, gatekeeper_status, gatekeeper_report, gatekeeper_verified_hash")
        .eq("owner_id", ownerId)
        .neq("kind", "followup")
        .in("id", ids);
      if (error) throw new Error(`Could not read the selected emails: ${error.message}`);
      return (data ?? []) as Record<string, unknown>[];
    },
    loadLeads: async (ownerId, ids) => {
      if (!supabaseServer || ids.length === 0) return [];
      const { data } = await supabaseServer
        .from("leads")
        .select("id, owner_id, business, website, email, contact_name, contact_name_verified, contact_name_evidence, role, status, email_verified, email_verified_at, email_source, email_evidence_url, do_not_contact, research, research_at, research_ok")
        .eq("owner_id", ownerId)
        .in("id", ids);
      return (data ?? []) as Record<string, unknown>[];
    },
    loadSettings: async (ownerId) => {
      const settings = await getSupabaseSettingsServer(ownerId);
      return {
        sender_name: settings?.sender_name || "",
        sender_company: settings?.sender_company || "",
        sender_role: settings?.sender_role || "",
      };
    },
    updateMessage: async (ownerId, id, patch) => {
      if (!supabaseServer) return null;
      const { data, error } = await supabaseServer
        .from("messages")
        .update(patch as never)
        .eq("owner_id", ownerId)
        .eq("id", id)
        .select("id, status, subject, body, scheduled_for")
        .maybeSingle();
      if (error) return null;
      return (data as Record<string, unknown> | null) ?? null;
    },
  };
}

async function loadKnowledgeDigest(ownerId: string): Promise<{ masterKnowledge: string; samples: string }> {
  if (storeOverride?.loadKnowledge) return storeOverride.loadKnowledge(ownerId);
  if (!supabaseServer) return { masterKnowledge: "", samples: "" };
  try {
    const { data } = await supabaseServer
      .from("knowledge")
      .select("category, title, content")
      .eq("owner_id", ownerId)
      .limit(40);
    const rows = (data ?? []) as Record<string, unknown>[];
    const master: string[] = [];
    const samples: string[] = [];
    for (const row of rows) {
      const text = String(row.content ?? "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      const label = `${String(row.category ?? "")} ${String(row.title ?? "")}`.toLowerCase();
      if (/sample|example|voice/.test(label)) samples.push(text.slice(0, 400));
      else master.push(text.slice(0, 300));
    }
    return {
      masterKnowledge: master.join(" | ").slice(0, 900),
      samples: samples.join(" | ").slice(0, 500),
    };
  } catch {
    return { masterKnowledge: "", samples: "" };
  }
}

async function persistReport(
  ownerId: string,
  messageId: string,
  status: "passed" | "held" | "blocked",
  report: GatekeeperReport,
): Promise<boolean> {
  if (!storeOverride && !supabaseServer) return false;
  try {
    // Attempts are monotonic: merge with the stored report so a stale
    // workspace copy or fresh inspection can never reset the counter and
    // resurrect an exhausted email as auto-fixable.
    let mergedReport: GatekeeperReport = report;
    try {
      const existing = await gatekeeperStore().loadMessages(ownerId, [messageId]);
      mergedReport = mergeGatekeeperReportAttempts(
        existing[0]?.gatekeeper_report,
        report as unknown as Record<string, unknown>,
      ) as unknown as GatekeeperReport;
    } catch {
      /* keep the caller's report; its own attempt count still applies */
    }
    if (
      status !== "passed" &&
      (mergedReport.autoFixAttempts ?? 0) >= MAX_AUTO_FIX_ATTEMPTS &&
      !mergedReport.cantBeFixed
    ) {
      mergedReport = {
        ...mergedReport,
        fixable: "human_only_blocker",
        cantBeFixed: true,
        cantBeFixedReason:
          mergedReport.cantBeFixedReason ??
          `Auto-fix ran ${mergedReport.autoFixAttempts} times and this email still cannot pass: ${mergedReport.reasons?.[0] ?? "see Gatekeeper reasons"}`,
      };
    }
    const saved = await gatekeeperStore().updateMessage(ownerId, messageId, {
      gatekeeper_status: status,
      gatekeeper_score: mergedReport.score,
      gatekeeper_report: mergedReport,
      gatekeeper_checked_at: mergedReport.checkedAt,
      ...(status === "passed" && mergedReport.verifiedContentHash
        ? { gatekeeper_verified_hash: mergedReport.verifiedContentHash }
        : status !== "passed"
          ? { gatekeeper_verified_hash: null }
          : {}),
    });
    return Boolean(saved);
  } catch {
    // Persistence failure is reported to the caller: a verdict that did not
    // reach the database must never be presented as passed/ready.
    return false;
  }
}

function scoreChecks(checks: GatekeeperCheck[]): number {
  const failed = checks.filter((check) => !check.passed).length;
  return Math.max(0, Math.min(100, 100 - failed * 18));
}

/** $0-clean a suggestion so it can never introduce a fresh deterministic fault. */
function sanitizeSuggested(
  input: { subject: string; body: string },
  lead: GatekeeperLead | null,
  senderName: string,
  senderCompany: string,
  senderRole = "",
): GatekeeperFix | null {
  const cleaned = sanitizeGatekeeperCopy({
    subject: input.subject,
    body: input.body,
    lead,
    senderName,
    senderCompany,
    senderRole,
  });
  if (!cleaned) return null;
  return {
    subject: cleaned.subject,
    body: cleaned.body,
    summary: "Rewrote the copy from your verified research and Master Knowledge",
  };
}

interface DeterministicGreetingCandidate {
  candidate: { subject: string; body: string };
  verdict: ReturnType<typeof verifyGatekeeperCopy>;
}

/**
 * The greeting-only candidate: repairUnverifiedGreeting + deterministic
 * sanitize/verify, no research refresh and no AI. Returns null when the
 * greeting was already clean (nothing deterministic to repair). A passing
 * verdict here means the greeting was the only blocker — research
 * completeness, Layer 1 and the protocol are all inside verifyGatekeeperCopy.
 */
function deterministicGreetingCandidate(input: {
  message: GatekeeperMessageInput;
  lead: GatekeeperLead;
  senderName: string;
  senderCompany: string;
  senderRole: string;
}): DeterministicGreetingCandidate | null {
  const { message, lead, senderName, senderCompany, senderRole } = input;
  const evidenceOk =
    Boolean(lead.contact_name_verified) && Boolean(lead.contact_name_evidence?.quote?.trim());
  const repair = repairUnverifiedGreeting(message.body ?? "", {
    contactName: lead.contact_name ?? null,
    companyName: lead.business ?? null,
    role: lead.role ?? null,
    verified: evidenceOk,
    website: lead.website ?? null,
    email: lead.email ?? null,
  });
  // Fixed-point sanitize/verify: protocol normalisation can change the
  // sign-off/subject, and sanitising that result can change it again. The
  // hash must pin the exact copy every later stage (approve, schedule, send)
  // sees unchanged, so iterate until candidate === protocol-normalised copy.
  let candidate = sanitizeGatekeeperCopy({
    subject: message.subject ?? "",
    body: repair.body,
    lead,
    senderName,
    senderCompany,
    senderRole,
  });
  if (!candidate) return null;
  let verdict = verifyGatekeeperCopy({
    message: { ...message, subject: candidate.subject, body: candidate.body },
    lead,
    senderName,
    senderCompany,
    senderRole,
    allowCallAsk: false,
  });
  for (let i = 0; i < 3; i += 1) {
    if (
      verdict.normalizedSubject === candidate.subject &&
      verdict.normalizedBody === candidate.body
    ) break;
    const next = sanitizeGatekeeperCopy({
      subject: verdict.normalizedSubject,
      body: verdict.normalizedBody,
      lead,
      senderName,
      senderCompany,
      senderRole,
    });
    if (!next) break;
    if (next.subject === candidate.subject && next.body === candidate.body) break;
    candidate = next;
    verdict = verifyGatekeeperCopy({
      message: { ...message, subject: candidate.subject, body: candidate.body },
      lead,
      senderName,
      senderCompany,
      senderRole,
      allowCallAsk: false,
    });
  }
  const copyChanged =
    candidate.subject !== (message.subject ?? "") || candidate.body !== (message.body ?? "");
  const priorReasons = message.priorReport?.reasons ?? [];
  const greetingOnlyPrior =
    priorReasons.length > 0 && priorReasons.every((reason) => /greeting/i.test(reason));
  const storedHash =
    message.gatekeeper_verified_hash || message.priorReport?.verifiedContentHash || "";
  const hashMismatch =
    Boolean(storedHash) &&
    storedHash !== contentHash(message.subject ?? "", message.body ?? "");
  // A clean "Hello team," greeting with a stale held verdict / stale hash
  // (manual or autofix edit after the verdict) must still re-verify here:
  // returning null left bulk approve at 0/N with a hash mismatch forever.
  // Unchanged copy with other prior blockers stays untouched for AI/human.
  if (!repair.changed && !copyChanged && !greetingOnlyPrior && !hashMismatch) return null;
  return { candidate, verdict };
}

export interface GreetingBlockerRepairResult {
  /** Greeting was the only blocker: repaired, Gatekeeper-passed, hash-pinned. */
  ready: string[];
  verifiedHashes: Record<string, string>;
  /** Copy persisted with the repaired greeting (ready + recipient-held). */
  repaired: string[];
  held: { id: string; reasons: string[] }[];
}

/**
 * Repair greeting-blocked emails BEFORE approval / bulk approval / an
 * autopilot mission, without research or rewrite AI.
 *
 * Only a greeting-only blocker is released: the repaired copy must pass the
 * full deterministic Gatekeeper verdict (Layer 1 + protocol + research
 * completeness) and recipient verification, then the exact copy is persisted
 * first and its pass + verifiedContentHash recorded, so approval and
 * scheduling hash-check the same text. Anything with another blocker is
 * left untouched for the normal check / fix / mission paths — never
 * approved, never AI-rewritten here.
 */
export async function repairGreetingBlockersBeforeApproval(input: {
  ownerId: string;
  messageIds: string[];
}): Promise<GreetingBlockerRepairResult> {
  const result: GreetingBlockerRepairResult = { ready: [], verifiedHashes: {}, repaired: [], held: [] };
  if (!storeOverride && !supabaseServer) return result;
  const ids = Array.from(new Set(input.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  if (ids.length === 0) return result;
  const store = gatekeeperStore();
  const [rows, settings] = await Promise.all([
    store.loadMessages(input.ownerId, ids),
    store.loadSettings(input.ownerId),
  ]);
  const rowsById = new Map(rows.map((row) => [String(row.id ?? ""), row] as const));
  const leadIds = Array.from(new Set(rows.map((row) => String(row.lead_id ?? "")).filter(Boolean)));
  const leadRows = leadIds.length > 0 ? await store.loadLeads(input.ownerId, leadIds) : [];
  const leads = new Map(leadRows.map((row) => [String(row.id ?? ""), mapLeadRow(row)] as const));
  const senderName = settings.sender_name || "";
  const senderCompany = settings.sender_company || "";
  const senderRole = settings.sender_role || "";

  const attempt = async (id: string): Promise<void> => {
    const row = rowsById.get(id);
    if (!row) return;
    const message = mapMessageRow(row);
    if (message.kind !== "initial") return;
    if (!["draft", "pending_approval", "approved"].includes(message.status)) return;
    const lead = leads.get(message.lead_id) ?? null;
    if (!lead) return;
    if (message.priorReport?.failureCategory === "spam_blocked") return;
    const criticalBlocks = criticalGatekeeperBlocks({
      recipientEmail: lead.email,
      contactStatus: lead.status,
      subject: message.subject,
      body: message.body,
    });
    if (gatekeeperVerdict({ blocks: criticalBlocks, checksPassed: false }) === "block") return;
    const greeting = deterministicGreetingCandidate({ message, lead, senderName, senderCompany, senderRole });
    if (!greeting || !greeting.verdict.passed) return;
    const { candidate, verdict } = greeting;
    const recipient = await verifyRecipient({
      ownerId: input.ownerId,
      lead,
      currentEmail: message.to_email ?? lead.email,
    });
    // Persist the exact repaired copy first; the verdict/hash below must
    // describe what the database actually holds.
    const saved = await store.updateMessage(input.ownerId, id, {
      subject: candidate.subject,
      body: candidate.body,
      ...(recipient.ok && recipient.email && recipient.email !== (message.to_email ?? lead.email)
        ? { to_email: recipient.email }
        : {}),
      updated_at: new Date().toISOString(),
    });
    if (!saved || String(saved.subject ?? "") !== candidate.subject || String(saved.body ?? "") !== candidate.body) {
      result.held.push({ id, reasons: ["The greeting repair could not be saved, so this email was not approved."] });
      return;
    }
    result.repaired.push(id);
    const priorAttempts = autoFixAttemptsOf(message.priorReport);
    if (!recipient.ok) {
      const reason = recipient.reason ?? "Recipient email could not be verified.";
      await persistReport(input.ownerId, id, "held", {
        checkedAt: new Date().toISOString(),
        passed: false,
        outcome: "review",
        score: 0,
        checks: [
          ...verdict.checks,
          { id: "contact_safety", label: "Recipient unverified", passed: false, reason, layer: "deterministic" },
        ],
        reasons: [reason],
        fixable: "human_only_blocker",
        cantBeFixed: true,
        cantBeFixedReason: reason,
        failureCategory: "unverifiable_recipient",
        failureReason: reason,
        autoFixAttempts: priorAttempts,
      });
      result.held.push({ id, reasons: [reason] });
      return;
    }
    const hash = contentHash(candidate.subject, candidate.body);
    const persisted = await persistReport(input.ownerId, id, "passed", {
      checkedAt: new Date().toISOString(),
      passed: true,
      outcome: "pass",
      score: 100,
      checks: verdict.checks,
      reasons: [],
      fixable: "auto_fixable",
      suggestedSubject: candidate.subject,
      suggestedBody: candidate.body,
      fixSummary: "Replaced the unverified greeting with “Hello team,” and rechecked Gatekeeper — no AI needed",
      verifiedContentHash: hash,
      verifiedAt: new Date().toISOString(),
      autoFixAttempts: priorAttempts,
    });
    if (!persisted) {
      result.held.push({ id, reasons: ["The greeting repair was saved but its Gatekeeper pass could not be recorded, so it was not approved."] });
      return;
    }
    result.verifiedHashes[id] = hash;
    result.ready.push(id);
  };

  // Bounded parallelism: a 66-email greeting-only bulk approval must finish
  // inside the approve route budget without 66 sequential round-trips.
  const CONCURRENCY = 16;
  for (let i = 0; i < ids.length; i += CONCURRENCY) {
    await Promise.all(ids.slice(i, i + CONCURRENCY).map((id) => attempt(id).catch(() => undefined)));
  }
  result.ready = ids.filter((id) => result.ready.includes(id));
  result.repaired = ids.filter((id) => result.repaired.includes(id));
  return result;
}

async function checkOne(input: {
  ownerId: string;
  message: GatekeeperMessageInput;
  lead: GatekeeperLead | null;
  senderName: string;
  senderCompany: string;
  senderRole?: string;
  allowCallAsk: boolean;
  knowledge: { masterKnowledge: string; samples: string };
}): Promise<GatekeeperInspection & { autoFixedCopy?: { subject: string; body: string; to_email?: string } }> {
  const { ownerId, senderName, senderCompany } = input;
  const senderRole = input.senderRole ?? "";
  let message = input.message;
  let lead = input.lead;
  const reasons: string[] = [];
  const priorReport = message.priorReport ?? null;
  const priorAttempts = autoFixAttemptsOf(priorReport);

  if (!lead) {
    const report: GatekeeperReport = {
      checkedAt: new Date().toISOString(),
      passed: false,
      outcome: "block",
      score: 0,
      fixable: "human_only_blocker",
      checks: [
        {
          id: "contact_safety",
          label: "Prospect missing",
          passed: false,
          reason: "This email has no linked prospect, so it cannot be verified.",
          layer: "deterministic",
        },
      ],
      reasons: ["This email has no linked prospect record."],
      autoFixAttempts: priorAttempts,
    };
    return { messageId: message.id, report, status: "blocked" };
  }

  // Critical issues BLOCK immediately: a message with no usable recipient, an
  // empty subject/body or a stopped contact must never reach approval.
  const criticalBlocks = criticalGatekeeperBlocks({
    recipientEmail: lead.email,
    contactStatus: lead.status,
    subject: message.subject,
    body: message.body,
  });
  if (gatekeeperVerdict({ blocks: criticalBlocks, checksPassed: false }) === "block") {
    const report: GatekeeperReport = {
      checkedAt: new Date().toISOString(),
      passed: false,
      outcome: "block",
      score: 0,
      fixable: "human_only_blocker",
      checks: criticalBlocks.map((reason) => ({
        id: "contact_safety" as const,
        label: "Critical issue",
        passed: false,
        reason,
        layer: "deterministic" as const,
      })),
      reasons: criticalBlocks.slice(0, 6),
      autoFixAttempts: priorAttempts,
    };
    return { messageId: message.id, report, status: "blocked" };
  }

  // Sticky spam block: a receiver spam-filter rejection is needs-a-person
  // forever for automation, whatever later copy checks say. Re-inspection
  // must never wash the category away and flip the row back to auto-fixable.
  if (priorReport?.failureCategory === "spam_blocked") {
    const reason =
      priorReport.failureReason ||
      "Blocked by the receiver's spam filter — do not resend the same email from the same sender.";
    const report: GatekeeperReport = {
      checkedAt: new Date().toISOString(),
      passed: false,
      outcome: "block",
      score: 0,
      fixable: "human_only_blocker",
      checks: [
        {
          id: "contact_safety",
          label: "Spam-filter blocked",
          passed: false,
          reason,
          layer: "deterministic",
        },
      ],
      reasons: [reason],
      cantBeFixed: true,
      cantBeFixedReason: reason,
      failureCategory: "spam_blocked",
      failureReason: reason,
      autoFixAttempts: priorAttempts,
    };
    return { messageId: message.id, report, status: "held" };
  }

  // Deterministic greeting repair BEFORE live name confirmation, research
  // refresh and any AI audit/rewrite. If the greeting was the only blocker,
  // the repaired copy passes the full deterministic verdict here and no
  // research/rewrite AI runs at all. Otherwise the repaired copy carries
  // into the normal check below, so AI never re-litigates the greeting.
  let autoFixedCopy: { subject: string; body: string; to_email?: string } | undefined;
  const greetingCandidate = deterministicGreetingCandidate({
    message,
    lead,
    senderName,
    senderCompany,
    senderRole,
  });
  if (greetingCandidate) {
    const { candidate, verdict } = greetingCandidate;
    message = { ...message, subject: candidate.subject, body: candidate.body };
    autoFixedCopy = { subject: candidate.subject, body: candidate.body };
    if (verdict.passed) {
      const recipient = await verifyRecipient({
        ownerId,
        lead,
        currentEmail: message.to_email ?? lead.email,
      });
      if (!recipient.ok) {
        const reason = recipient.reason ?? "Recipient email could not be verified.";
        return {
          messageId: message.id,
          status: "held",
          autoFixedCopy,
          report: {
            checkedAt: new Date().toISOString(),
            passed: false,
            outcome: "review",
            score: 0,
            checks: [
              ...verdict.checks,
              { id: "contact_safety", label: "Recipient unverified", passed: false, reason, layer: "deterministic" },
            ],
            reasons: [reason],
            fixable: "human_only_blocker",
            cantBeFixed: true,
            cantBeFixedReason: reason,
            failureCategory: "unverifiable_recipient",
            failureReason: reason,
            autoFixAttempts: priorAttempts,
          },
        };
      }
      if (recipient.email && recipient.email !== (message.to_email ?? lead.email)) {
        autoFixedCopy = { ...autoFixedCopy, to_email: recipient.email };
      }
      return {
        messageId: message.id,
        status: "passed",
        autoFixedCopy,
        report: {
          checkedAt: new Date().toISOString(),
          passed: true,
          outcome: "pass",
          score: 100,
          checks: verdict.checks,
          reasons: [],
          fixable: "auto_fixable",
          suggestedSubject: candidate.subject,
          suggestedBody: candidate.body,
          fixSummary: "Replaced the unverified greeting with “Hello team,” and rechecked Gatekeeper — no AI needed",
          verifiedContentHash: contentHash(candidate.subject, candidate.body),
          verifiedAt: new Date().toISOString(),
          autoFixAttempts: priorAttempts,
        },
      };
    }
  }

  // Live name confirmation when the stored evidence isn't enough on its own.
  const greeting = (message.body ?? "").match(/^\s*(hi|hello|hey|dear)\s+([^,\n!]{1,40})[,!]/i);
  const greetingName = greeting?.[2]?.trim() ?? "";
  const hasVerifiedName =
    Boolean(lead.contact_name_verified) &&
    Boolean(lead.contact_name_evidence?.quote) &&
    !/^(there|team|all|friends)$/i.test(greetingName);
  if (greetingName && !hasVerifiedName && !/^(there|team|all|friends)$/i.test(greetingName) && lead.website) {
    const live = await confirmLeadResearchLive({ website: lead.website }, greetingName, { timeoutMs: 4_000 });
    if (live.status === "reachable" && live.quoteConfirmed === true) {
      lead = {
        ...lead,
        contact_name_verified: true,
        contact_name_evidence: {
          sourceUrl: live.sourceUrl ?? lead.website,
          quote: greetingName,
          matchedRole: "",
          method: "live_site_quote",
        },
      };
    } else if (live.status === "unreachable") {
      reasons.push("Their website didn't respond, so the name couldn't be confirmed.");
    }
  }

  // Thin or stale research is refreshed once, live, before the proof check.
  const research = lead.research;
  const thin = !(research?.appreciation_hooks?.length ?? 0) && !(research?.verified_site_issues?.length ?? 0);
  if ((thin || researchIsStale({ research, research_at: lead.research_at } as never)) && lead.website) {
    try {
      lead = (await ensureFreshResearchForDraft(ownerId, lead as never, {
        persist: true,
      })) as unknown as GatekeeperLead;
    } catch {
      /* the deterministic proof check reports the honest failure below */
    }
  }

  const subjectVerdict = validateAndNormalizeSubject(message.subject ?? "", {
    companyName: lead.business,
    contactName: lead.contact_name,
    kind: message.kind,
  });
  if (subjectVerdict.onlyCaseFixed && subjectVerdict.normalizedSubject) {
    message = { ...message, subject: subjectVerdict.normalizedSubject };
    autoFixedCopy = {
      subject: subjectVerdict.normalizedSubject,
      body: message.body ?? "",
      ...(autoFixedCopy?.to_email ? { to_email: autoFixedCopy.to_email } : {}),
    };
  }

  const deterministic = inspectEmailDeterministically({
    message,
    lead,
    senderName,
    senderCompany,
    // Scheduling gate uses allowCallAsk=false; pass verdict must match it.
    allowCallAsk: false,
  });
  const checks: GatekeeperCheck[] = [...deterministic.checks];
  // Research evidence is mandatory: incomplete research can never pass,
  // however good the copy reads.
  const researchCheck = assessResearchCompleteness({
    research: lead.research as never,
    researchAt: lead.research_at,
    researchOk: lead.research_ok,
  });
  if (!researchCheck.complete) {
    checks.push({
      id: "proof_confirmed",
      label: "Research incomplete",
      passed: false,
      reason: `Research is incomplete (missing: ${researchCheck.missing.join(", ")}). Finish research before this email can pass.`,
      layer: "deterministic",
    });
  }
  // Recipient verification before any pass is claimed — the same deep-hunt
  // check scheduling runs, so "passed/ready" here cannot fail there.
  const recipient = await verifyRecipient({
    ownerId,
    lead,
    currentEmail: message.to_email ?? lead.email,
  });
  const recipientFailed = !recipient.ok;
  if (recipientFailed) {
    checks.push({
      id: "contact_safety",
      label: "Recipient unverified",
      passed: false,
      reason: recipient.reason ?? "Recipient email could not be verified.",
      layer: "deterministic",
    });
  } else if (recipient.email && recipient.email !== lead.email) {
    lead = { ...lead, email: recipient.email, email_verified: true };
  }
  for (const check of checks) if (!check.passed && check.reason) reasons.push(check.reason);

  let fix: GatekeeperFix | null = deterministic.fix;

  // A suggested fix is only ever shown when it passes Layer 1 AND the
  // deterministic protocol itself. A copy rewrite gets up to three reasoned
  // attempts inside the repair loop; nothing is offered on trust.
  const semanticFields = {
    subject: message.subject ?? "",
    body: message.body ?? "",
    business: lead?.business ?? "",
    contactName: lead?.contact_name ?? null,
    hooks: lead?.research?.appreciation_hooks ?? [],
    issues: (lead?.research?.verified_site_issues ?? []).map((issue) => ({
      issue: String(issue.issue ?? ""),
      proof: String(issue.proof ?? ""),
      severity: issue.severity,
    })),
    masterKnowledge: input.knowledge.masterKnowledge,
    samples: input.knowledge.samples,
  };

  const passesVerification = (candidate: GatekeeperFix): boolean =>
    verifyGatekeeperCopy({
      message: { ...message, subject: candidate.subject, body: candidate.body },
      lead,
      senderName,
      senderCompany,
      senderRole,
      allowCallAsk: false,
    }).passed;

  const generateVerifiedFix = async (seed: string[]): Promise<GatekeeperFix | null> =>
    generateVerifiedGatekeeperFix({
      ownerId,
      message,
      lead,
      senderName,
      senderCompany,
      senderRole,
      allowCallAsk: false,
      knowledge: input.knowledge,
      failedReasons: seed,
      previousBody: message.body ?? "",
      attempts: 3,
      audit: runAudit,
    });

  if (deterministic.passed && researchCheck.complete && !recipientFailed) {
    const semantic = await runAudit({ ownerId, email: semanticFields });
    if (!semantic.passed) {
      checks.push({
        id: "semantic_quality",
        label: "Copy review",
        passed: false,
        reason: semantic.reasons[0] ?? "The copy doesn't follow your Master Knowledge yet.",
        layer: "semantic",
      });
      reasons.push(...semantic.reasons);
      if (!fix) {
        const candidate = semantic.suggested
          ? sanitizeSuggested(semantic.suggested, lead, senderName, senderCompany, senderRole)
          : null;
        fix = candidate && passesVerification(candidate) ? candidate : await generateVerifiedFix(semantic.reasons);
      }
    }
  } else {
    // Deterministic failure: a quality rewrite is generated only when copy
    // rewriting can actually clear the failure. Human-only blockers
    // (stopped/disqualified contact, unverified recipient, incomplete
    // research/proof) must not burn AI calls on a suggestion that can
    // never pass verification — that was the extra Gatekeeper call in a
    // 3-email check where one lead was disqualified.
    const hasStoredProof =
      (lead.research?.appreciation_hooks?.length ?? 0) > 0 ||
      (lead.research?.verified_site_issues?.length ?? 0) > 0;
    const humanOnlyBlocker = checks.some(
      (check) => !check.passed && check.id === "contact_safety",
    );
    if (
      !fix &&
      deterministic.needsCopyRewrite &&
      hasStoredProof &&
      !humanOnlyBlocker &&
      deterministic.fixable === "auto_fixable"
    ) {
      fix = await generateVerifiedFix(reasons);
    }
  }

  // The Gatekeeper defers to the same five-stage protocol as every writer, so
  // it can never pass an email the pipeline would reject (or vice versa).
  const protocol = runProtocol({
    message: {
      id: message.id,
      subject: message.subject ?? "",
      body: message.body ?? "",
      kind: message.kind,
      status: message.status,
    },
    lead: lead as unknown as ProtocolLead,
    senderName,
    senderCompany,
    senderRole,
    intent: "schedule",
  });
  if (!protocol.passed) {
    const protocolReasons = receiptReasons(protocol);
    for (const reason of protocolReasons) if (!reasons.includes(reason)) reasons.push(reason);
    checks.push({
      id: "semantic_quality",
      label: "Protocol",
      passed: false,
      reason: protocolReasons[0] ?? "The outreach protocol rejected this copy.",
      layer: "deterministic",
    });
  }

  if (
    protocol.passed &&
    (protocol.subject !== (message.subject ?? "") || protocol.body !== (message.body ?? ""))
  ) {
    const reason =
      "Copy needs protocol normalisation (greeting, sign-off or subject) before it can pass; use the normalised copy.";
    reasons.push(reason);
    checks.push({
      id: "semantic_quality",
      label: "Protocol normalisation",
      passed: false,
      reason,
      layer: "deterministic",
    });
    if (!fix) {
      const normalized = { subject: protocol.subject, body: protocol.body };
      if (
        verifyGatekeeperCopy({
          message: { ...message, subject: normalized.subject, body: normalized.body },
          lead,
          senderName,
          senderCompany,
          senderRole,
          allowCallAsk: false,
        }).passed
      ) {
        fix = { ...normalized, summary: "Normalised greeting, sign-off and subject to the protocol form" };
      }
    }
  }

  const passed = checks.every((check) => check.passed) && protocol.passed;
  const outcome = gatekeeperVerdict({ blocks: [], checksPassed: passed });
  const report: GatekeeperReport = {
    checkedAt: new Date().toISOString(),
    passed,
    outcome,
    score: scoreChecks(checks),
    checks,
    reasons: passed ? [] : Array.from(new Set(reasons)).slice(0, 6),
    fixable: recipientFailed ? "human_only_blocker" : deterministic.fixable,
    autoFixAttempts: priorAttempts,
    ...(recipientFailed
      ? {
          cantBeFixed: true,
          cantBeFixedReason: recipient.reason ?? "Recipient email could not be verified.",
          failureCategory: "unverifiable_recipient",
          failureReason: recipient.reason ?? "Recipient email could not be verified.",
        }
      : {}),
    ...(fix
      ? {
          suggestedSubject: fix.subject,
          suggestedBody: fix.body,
          fixSummary: fix.summary,
        }
      : {}),
    verifiedProofUrl: deterministic.verifiedProofUrl,
    ...(passed
      ? {
          // The copy that just passed, pinned. Scheduling this exact text later
          // re-runs Layer 1 + this hash instead of a fresh subjective verdict.
          verifiedContentHash: contentHash(message.subject ?? "", message.body ?? ""),
          verifiedAt: new Date().toISOString(),
        }
      : fix
        ? {
            // A held email's suggestion is verified too, so applying it can be
            // trusted without asking a second provider to re-judge the copy.
            verifiedContentHash: contentHash(fix.subject, fix.body),
            verifiedAt: new Date().toISOString(),
          }
        : {}),
  };
  return {
    messageId: message.id,
    report,
    status: passed ? "passed" : "held",
    ...(autoFixedCopy ? { autoFixedCopy } : {}),
  } as GatekeeperInspection & {
    autoFixedCopy?: { subject: string; body: string; to_email?: string };
  };
}

/** Inspect up to a handful of emails (the API route chunks larger batches). */
export async function inspectGatekeeperBatch(input: {
  ownerId: string;
  messageIds: string[];
  intent: GatekeeperIntent;
}): Promise<GatekeeperBatchResult> {
  if (!storeOverride && !supabaseServer) {
    throw new Error("The workspace database is not configured.");
  }
  const ids = Array.from(new Set(input.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  if (ids.length === 0) return { passed: [], held: [], blocked: [] };

  const store = gatekeeperStore();
  const [messageRows, settings, knowledge] = await Promise.all([
    store.loadMessages(input.ownerId, ids),
    store.loadSettings(input.ownerId),
    loadKnowledgeDigest(input.ownerId),
  ]);

  const messages = new Map<string, GatekeeperMessageInput>();
  for (const row of messageRows) {
    const message = mapMessageRow(row);
    if (message.id) messages.set(message.id, message);
  }
  const leadIds = Array.from(
    new Set(Array.from(messages.values()).map((message) => message.lead_id).filter(Boolean)),
  );
  const leads = new Map<string, GatekeeperLead>();
  if (leadIds.length > 0) {
    for (const row of await store.loadLeads(input.ownerId, leadIds)) {
      const lead = mapLeadRow(row);
      if (lead.id) leads.set(lead.id, lead);
    }
  }

  const senderName = settings.sender_name || "";
  const senderCompany = settings.sender_company || "";
  const senderRole = settings.sender_role || "";
  const allowCallAsk = /book (a|some) time|call|calendar|meeting/i.test(
    `${knowledge.masterKnowledge} ${knowledge.samples}`,
  );

  const passed: GatekeeperInspection[] = [];
  const held: GatekeeperInspection[] = [];
  const blocked: GatekeeperInspection[] = [];

  const blockedReport = (reason: string, autoFixAttempts = 0): GatekeeperInspection => ({
    messageId: "",
    status: "blocked",
    report: {
      checkedAt: new Date().toISOString(),
      passed: false,
      outcome: "block",
      score: 0,
      fixable: "human_only_blocker",
      checks: [{ id: "contact_safety", label: "Cannot check", passed: false, reason, layer: "deterministic" }],
      reasons: [reason],
      autoFixAttempts,
    },
  });
  for (const id of ids) {
    const message = messages.get(id);
    if (!message) {
      blocked.push({ ...blockedReport("This email no longer exists, so it cannot be checked or approved."), messageId: id });
      continue;
    }
    if (message.kind === "followup" || message.kind === "reply") {
      blocked.push({ ...blockedReport("Follow-ups and replies are checked in their own queues, not here.", autoFixAttemptsOf(message.priorReport)), messageId: id });
      continue;
    }
    if (!["draft", "pending_approval", "approved"].includes(message.status)) {
      // Never mutate a finalized row's copy or verdict.
      blocked.push({
        ...blockedReport(`This email is ${message.status.replace(/_/g, " ")}, so the Gatekeeper will not change it.`, autoFixAttemptsOf(message.priorReport)),
        messageId: id,
      });
      continue;
    }
    const inspection = await checkOne({
      ownerId: input.ownerId,
      message,
      lead: leads.get(message.lead_id) ?? null,
      senderName,
      senderCompany,
      senderRole,
      allowCallAsk,
      knowledge,
    });
    let copySaved = true;
    if (inspection.autoFixedCopy) {
      const saved = await store
        .updateMessage(input.ownerId, id, {
          subject: inspection.autoFixedCopy.subject,
          body: inspection.autoFixedCopy.body,
          ...(inspection.autoFixedCopy.to_email ? { to_email: inspection.autoFixedCopy.to_email } : {}),
          updated_at: new Date().toISOString(),
        })
        .catch(() => null);
      copySaved = Boolean(
        saved &&
          String(saved.subject ?? "") === inspection.autoFixedCopy.subject &&
          String(saved.body ?? "") === inspection.autoFixedCopy.body,
      );
    }
    const { autoFixedCopy: _omit, ...cleanInspection } = inspection;
    void _omit;
    if (!copySaved) {
      const heldInspection: GatekeeperInspection = {
        ...cleanInspection,
        status: "held",
        report: {
          ...cleanInspection.report,
          passed: false,
          outcome: "review",
          reasons: ["The repaired greeting could not be saved, so this email is held until it can be re-checked."],
          verifiedContentHash: undefined,
        },
      };
      await persistReport(input.ownerId, id, "held", heldInspection.report);
      held.push(heldInspection);
      continue;
    }
    const persisted = await persistReport(input.ownerId, id, cleanInspection.status, cleanInspection.report);
    if (!persisted && cleanInspection.status === "passed") {
      // The database never recorded the pass: report held, never passed.
      held.push({
        ...cleanInspection,
        status: "held",
        report: {
          ...cleanInspection.report,
          passed: false,
          reasons: ["The Gatekeeper pass could not be saved to the database, so this email is held until it can be re-checked."],
        },
      });
      continue;
    }
    if (cleanInspection.status === "passed") passed.push(cleanInspection);
    else if (cleanInspection.status === "blocked") blocked.push(cleanInspection);
    else held.push(cleanInspection);
  }

  return { passed, held, blocked };
}

export interface TrustedVerificationResult {
  passed: string[];
  /** The copy changed since it was verified, so it must be inspected in full. */
  mismatched: string[];
  held: { id: string; reasons: string[] }[];
}

/**
 * Release already-verified copy without a second subjective LLM roll.
 *
 * Slice 3 of the loop fix: when `apply-fix` verified a copy it stored
 * `verifiedContentHash`. Scheduling that exact saved copy re-runs Layer 1 and
 * the deterministic protocol fresh (< 5 ms) and compares the hash — it never
 * re-asks a different provider to invent a new nitpick. If the user edited the
 * text the hash no longer matches, the email goes back through full inspection.
 */
export async function verifyTrustedCopy(input: {
  ownerId: string;
  hashes: Record<string, string>;
}): Promise<TrustedVerificationResult> {
  if (!storeOverride && !supabaseServer) {
    throw new Error("The workspace database is not configured.");
  }
  const passed: string[] = [];
  const mismatched: string[] = [];
  const held: { id: string; reasons: string[] }[] = [];
  const ids = Object.keys(input.hashes ?? {}).filter((id) => Boolean(input.hashes[id]));
  if (ids.length === 0) return { passed, mismatched, held };

  const store = gatekeeperStore();
  const [rows, settings] = await Promise.all([
    store.loadMessages(input.ownerId, ids),
    store.loadSettings(input.ownerId),
  ]);
  const leadIds = Array.from(new Set(rows.map((row) => String(row.lead_id ?? "")).filter(Boolean)));
  const leadRows = leadIds.length > 0 ? await store.loadLeads(input.ownerId, leadIds) : [];
  const leads = new Map(leadRows.map((row) => [String(row.id ?? ""), mapLeadRow(row)] as const));

  for (const id of ids) {
    const row = rows.find((candidate) => String(candidate.id ?? "") === id);
    if (!row) {
      mismatched.push(id);
      continue;
    }
    const message = mapMessageRow(row);
    const currentHash = contentHash(message.subject ?? "", message.body ?? "");
    // Client-supplied hashes prove nothing: trust only the hash + verdict
    // stored server-side when this exact copy passed.
    const storedReport = (row.gatekeeper_report ?? null) as GatekeeperReport | null;
    const storedHash =
      (typeof row.gatekeeper_verified_hash === "string" && row.gatekeeper_verified_hash) ||
      storedReport?.verifiedContentHash ||
      "";
    if (row.gatekeeper_status !== "passed" || !storedHash || storedHash !== currentHash) {
      mismatched.push(id);
      continue;
    }
    void input.hashes[id];
    const verdict = verifyGatekeeperCopy({
      message,
      lead: leads.get(message.lead_id) ?? null,
      senderName: settings.sender_name || "",
      senderCompany: settings.sender_company || "",
      senderRole: settings.sender_role || "",
      allowCallAsk: false,
    });
    if (!verdict.passed) {
      held.push({ id, reasons: verdict.reasons.slice(0, 4) });
      await persistReport(input.ownerId, id, "held", {
        checkedAt: new Date().toISOString(),
        passed: false,
        score: scoreChecks(verdict.checks),
        checks: verdict.checks,
        reasons: verdict.reasons,
        fixable: "auto_fixable",
        autoFixAttempts: autoFixAttemptsOf(storedReport),
      });
      continue;
    }
    const persisted = await persistReport(input.ownerId, id, "passed", {
      checkedAt: new Date().toISOString(),
      passed: true,
      score: 100,
      checks: verdict.checks,
      reasons: [],
      fixable: "auto_fixable",
      ...(message.subject ? { suggestedSubject: message.subject } : {}),
      ...(message.body ? { suggestedBody: message.body } : {}),
      verifiedContentHash: currentHash,
      verifiedAt: new Date().toISOString(),
      autoFixAttempts: autoFixAttemptsOf(storedReport),
    });
    if (!persisted) {
      held.push({ id, reasons: ["The Gatekeeper pass could not be saved to the database, so this email stays held."] });
      continue;
    }
    passed.push(id);
  }

  return { passed, mismatched, held };
}

export interface ApplyGatekeeperFixesResult {
  /** Emails that now pass and are safe to send/schedule immediately. */
  ready: string[];
  /** sha256 of the exact saved copy for each ready id. */
  verifiedHashes: Record<string, string>;
  held: { id: string; reasons: string[]; attempts?: number; maxAttempts?: number }[];
  failed: { id: string; error: string }[];
}

/**
 * Repair a held email and release it — without ever re-judging it with a second
 * subjective LLM pass.
 *
 * The old version wrote the suggestion and then called `inspectGatekeeperBatch`
 * again, which ran a brand-new Layer 2 audit: a different provider would invent
 * a fresh nitpick and hold the same email immediately after the fix, so clicking
 * Fix looped forever. Now:
 *
 *   1. the repaired copy is saved FIRST and verified against what the database
 *      returns (never a stale in-memory copy),
 *   2. the saved row is judged by deterministic Layer 1 + the deterministic
 *      protocol only, and
 *   3. `verifiedContentHash` is stored so scheduling this exact copy trusts it.
 *
 * A copy that cannot pass after three verified repair attempts comes back in
 * `held` with the plain-English blocker instead of looping.
 */
export async function applyGatekeeperFixes(input: {
  ownerId: string;
  messageIds: string[];
  intent: GatekeeperIntent;
  customEdits?: Record<string, { subject?: string; body?: string }>;
}): Promise<ApplyGatekeeperFixesResult> {
  if (!storeOverride && !supabaseServer) {
    throw new Error("The workspace database is not configured.");
  }
  const ids = Array.from(new Set(input.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  const ready: string[] = [];
  const verifiedHashes: Record<string, string> = {};
  const held: { id: string; reasons: string[]; attempts?: number; maxAttempts?: number }[] = [];
  const failed: { id: string; error: string }[] = [];
  if (ids.length === 0) return { ready, verifiedHashes, held, failed };

  const store = gatekeeperStore();
  const [rows, settings, knowledge] = await Promise.all([
    store.loadMessages(input.ownerId, ids),
    store.loadSettings(input.ownerId),
    loadKnowledgeDigest(input.ownerId),
  ]);
  const rowsById = new Map(rows.map((row) => [String(row.id ?? ""), row] as const));
  const leadIds = Array.from(
    new Set(
      rows
        .map((row) => String(row.lead_id ?? ""))
        .filter(Boolean),
    ),
  );
  const leadRows = leadIds.length > 0 ? await store.loadLeads(input.ownerId, leadIds) : [];
  const leads = new Map(leadRows.map((row) => [String(row.id ?? ""), mapLeadRow(row)] as const));
  const senderName = settings.sender_name || "";
  const senderCompany = settings.sender_company || "";
  const senderRole = settings.sender_role || "";

  for (const id of ids) {
    const row = rowsById.get(id);
    if (!row) {
      failed.push({ id, error: "This email no longer exists." });
      continue;
    }
    const message = mapMessageRow(row);
    if (!["draft", "pending_approval", "approved"].includes(message.status)) {
      failed.push({ id, error: `This email is ${message.status.replace(/_/g, " ")}, so it cannot be repaired or re-checked.` });
      continue;
    }
    const lead = leads.get(message.lead_id) ?? null;
    const report = (row.gatekeeper_report ?? null) as GatekeeperReport | null;
    const priorAttempts = autoFixAttemptsOf(report);

    // Spam-filter blocks are never auto-fixed or retried from the same sender.
    if (report?.failureCategory === "spam_blocked") {
      held.push({
        id,
        reasons: [
          report.failureReason ||
            "Blocked by the receiver's spam filter — do not resend the same email from the same sender.",
        ],
        attempts: priorAttempts,
        maxAttempts: MAX_AUTO_FIX_ATTEMPTS,
      });
      continue;
    }
    // Deterministic greeting repair FIRST, with no AI: an unverified/domain
    // greeting becomes exactly "Hello team," and the repaired copy is
    // Gatekeeper-rechecked. If that alone passes, it is ready for approval
    // even when earlier AI auto-fix attempts are exhausted, and it does not
    // spend another AI attempt.
    const edit = input.customEdits?.[id];
    const greetingEvidenceOk =
      Boolean(lead?.contact_name_verified) && Boolean(lead?.contact_name_evidence?.quote?.trim());
    const greetingRepair = repairUnverifiedGreeting(String(edit?.body ?? message.body ?? ""), {
      contactName: lead?.contact_name ?? null,
      companyName: lead?.business ?? null,
      role: lead?.role ?? null,
      verified: greetingEvidenceOk,
      website: lead?.website ?? null,
      email: lead?.email ?? null,
    });
    let deterministicCandidate = greetingRepair.changed
      ? sanitizeGatekeeperCopy({
          subject: String(edit?.subject ?? message.subject ?? ""),
          body: greetingRepair.body,
          lead,
          senderName,
          senderCompany,
          senderRole,
        })
      : null;
    let deterministicVerdict = deterministicCandidate
      ? verifyGatekeeperCopy({
          message: { ...message, subject: deterministicCandidate.subject, body: deterministicCandidate.body },
          lead,
          senderName,
          senderCompany,
          senderRole,
          allowCallAsk: false,
        })
      : null;
    if (
      deterministicCandidate &&
      deterministicVerdict &&
      !deterministicVerdict.passed &&
      (deterministicVerdict.normalizedSubject !== deterministicCandidate.subject ||
        deterministicVerdict.normalizedBody !== deterministicCandidate.body)
    ) {
      deterministicCandidate = {
        subject: deterministicVerdict.normalizedSubject,
        body: deterministicVerdict.normalizedBody,
      };
      deterministicVerdict = verifyGatekeeperCopy({
        message: { ...message, subject: deterministicCandidate.subject, body: deterministicCandidate.body },
        lead,
        senderName,
        senderCompany,
        senderRole,
        allowCallAsk: false,
      });
    }
    const deterministicOnly = Boolean(deterministicCandidate && deterministicVerdict?.passed);
    const effectiveAttempts = deterministicOnly ? priorAttempts : priorAttempts + 1;

    // Bounded AI auto-fix: exhausted items stay needs-a-person unless the
    // provider-free greeting repair above already passes every check.
    if (priorAttempts >= MAX_AUTO_FIX_ATTEMPTS && !deterministicOnly) {
      held.push({
        id,
        reasons: [
          `Auto-fix already ran ${priorAttempts} times without passing, so it won't be attempted again. Edit the copy or fix the contact in Leads, then check again, or delete it.`,
        ],
        attempts: priorAttempts,
        maxAttempts: MAX_AUTO_FIX_ATTEMPTS,
      });
      continue;
    }

    // Record the attempt BEFORE expensive AI repair work. Deterministic
    // greeting-only success spends no AI attempt.
    if (!deterministicOnly) {
      await persistReport(input.ownerId, id, "held", {
        ...(report ?? {}),
        checkedAt: new Date().toISOString(),
        passed: false,
        score: report?.score ?? 0,
        checks: report?.checks ?? [],
        reasons: report?.reasons?.length
          ? report.reasons
          : [`Auto-fix attempt ${priorAttempts + 1} of ${MAX_AUTO_FIX_ATTEMPTS} in progress.`],
        fixable: report?.fixable ?? "auto_fixable",
        autoFixAttempts: effectiveAttempts,
      });
    }

    try {
    // 1. Candidate copy: the user's edit, the stored verified suggestion, or a
    //    freshly generated rewrite. The rejected text is never re-submitted.
    const seedSubject = String(edit?.subject ?? report?.suggestedSubject ?? "").trim();
    const seedBody = String(edit?.body ?? report?.suggestedBody ?? "").trim();
    let candidate = deterministicCandidate ?? (seedBody
      ? sanitizeGatekeeperCopy({
          subject: seedSubject || message.subject || "",
          body: seedBody,
          lead,
          senderName,
          senderCompany,
          senderRole,
        })
      : null);
    let fixSummary = deterministicOnly
      ? "Replaced the unverified greeting with “Hello team,” and rechecked Gatekeeper — no AI needed"
      : report?.fixSummary ?? "Applied the Gatekeeper's verified fix";

    let verdict = deterministicVerdict ?? (candidate
      ? verifyGatekeeperCopy({
          message: { ...message, subject: candidate.subject, body: candidate.body },
          lead,
          senderName,
          senderCompany,
          senderRole,
          allowCallAsk: false,
        })
      : null);

    if (!verdict || !verdict.passed) {
      const generated = await generateVerifiedGatekeeperFix({
        ownerId: input.ownerId,
        message: candidate ? { ...message, subject: candidate.subject, body: candidate.body } : message,
        lead,
        senderName,
        senderCompany,
        senderRole,
        allowCallAsk: false,
        knowledge,
        failedReasons: verdict?.reasons ?? report?.reasons ?? ["The copy needs a full rewrite."],
        previousBody: candidate?.body ?? message.body ?? "",
        attempts: 3,
        audit: runAudit,
      });
      if (generated) {
        candidate = { subject: generated.subject, body: generated.body };
        fixSummary = generated.summary;
        verdict = verifyGatekeeperCopy({
          message: { ...message, subject: candidate.subject, body: candidate.body },
          lead,
          senderName,
          senderCompany,
          senderRole,
          allowCallAsk: false,
        });
      }
    }

    if (!candidate || !verdict?.passed) {
      const humanOnly = report?.fixable === "human_only_blocker";
      const reason = verdict?.reasons[0] ?? report?.reasons[0];
      held.push({
        id,
        reasons: [
          humanOnly
            ? "This one needs a valid recipient and live site research before it can pass. Add those in Leads, then check again."
            : reason ?? "We couldn't build a version that passes every check. Edit the copy by hand and try again.",
        ],
        attempts: effectiveAttempts,
        maxAttempts: MAX_AUTO_FIX_ATTEMPTS,
      });
      // Persist the LATEST reasons + attempt count on every failed fix run,
      // so held rows never show stale reasons or stay auto-fixable forever.
      const attempts = effectiveAttempts;
      const exhausted = attempts >= MAX_AUTO_FIX_ATTEMPTS;
      await persistReport(input.ownerId, id, "held", {
        checkedAt: new Date().toISOString(),
        passed: false,
        score: 0,
        checks: verdict?.checks ?? report?.checks ?? [],
        reasons: verdict?.reasons?.length
          ? verdict.reasons
          : [reason ?? "This email still cannot pass."],
        fixable: humanOnly || exhausted ? "human_only_blocker" : "auto_fixable",
        autoFixAttempts: attempts,
        ...(exhausted
          ? {
              cantBeFixed: true,
              cantBeFixedReason: `Auto-fix ran ${attempts} times and this email still cannot pass: ${reason ?? "see Gatekeeper reasons"}`,
            }
          : {}),
        ...(report?.failureCategory ? { failureCategory: report.failureCategory } : {}),
        ...(report?.failureReason ? { failureReason: report.failureReason } : {}),
      });
      continue;
    }

    // Adopt protocol-normalised copy BEFORE saving/hashing: the stored,
    // approved text must be byte-identical to what scheduling checks.
    if (
      verdict &&
      (verdict.normalizedSubject !== candidate.subject || verdict.normalizedBody !== candidate.body)
    ) {
      candidate = { subject: verdict.normalizedSubject, body: verdict.normalizedBody };
      verdict = verifyGatekeeperCopy({
        message: { ...message, subject: candidate.subject, body: candidate.body },
        lead,
        senderName,
        senderCompany,
        senderRole,
        allowCallAsk: false,
      });
      if (!verdict.passed) {
        held.push({
          id,
          reasons: verdict.reasons.slice(0, 4),
          attempts: effectiveAttempts,
          maxAttempts: MAX_AUTO_FIX_ATTEMPTS,
        });
        continue;
      }
    }

    // 2. Persist FIRST, and verify the row the database actually returns.
    const saved = await store.updateMessage(input.ownerId, id, {
      subject: candidate.subject,
      body: candidate.body,
      updated_at: new Date().toISOString(),
    });
    if (
      !saved ||
      String(saved.subject ?? "") !== candidate.subject ||
      String(saved.body ?? "") !== candidate.body
    ) {
      failed.push({ id, error: "The repaired copy could not be saved, so nothing was scheduled." });
      continue;
    }

    // 3. Judge the SAVED copy: deterministic Layer 1 + protocol, no LLM roll.
    const savedSubject = saved.subject ? String(saved.subject) : "";
    const savedBody = saved.body ? String(saved.body) : "";
    const savedMessage: GatekeeperMessageInput = { ...message, subject: savedSubject, body: savedBody };
    const finalVerdict = verifyGatekeeperCopy({
      message: savedMessage,
      lead,
      senderName,
      senderCompany,
      senderRole,
      allowCallAsk: false,
    });
    if (!finalVerdict.passed) {
      held.push({ id, reasons: finalVerdict.reasons.slice(0, 4), attempts: effectiveAttempts, maxAttempts: MAX_AUTO_FIX_ATTEMPTS });
      await persistReport(input.ownerId, id, "held", {
        checkedAt: new Date().toISOString(),
        passed: false,
        score: scoreChecks(finalVerdict.checks),
        checks: finalVerdict.checks,
        reasons: finalVerdict.reasons,
        fixable:
          effectiveAttempts >= MAX_AUTO_FIX_ATTEMPTS
            ? "human_only_blocker"
            : report?.fixable ?? "auto_fixable",
        autoFixAttempts: effectiveAttempts,
        ...(effectiveAttempts >= MAX_AUTO_FIX_ATTEMPTS
          ? {
              cantBeFixed: true,
              cantBeFixedReason: `Auto-fix ran ${effectiveAttempts} times and this email still cannot pass: ${finalVerdict.reasons[0] ?? "see Gatekeeper reasons"}`,
            }
          : {}),
        ...(report?.suggestedSubject && report?.suggestedBody
          ? {
              suggestedSubject: report.suggestedSubject,
              suggestedBody: report.suggestedBody,
              fixSummary: report.fixSummary,
            }
          : {}),
      });
      continue;
    }

    // Recipient verification before "ready" is claimed — same deep-hunt
    // check scheduling runs. A fix pass must never fail at schedule time
    // for an unverifiable address.
    if (lead) {
      const recipient = await verifyRecipient({
        ownerId: input.ownerId,
        lead,
        currentEmail: message.to_email ?? lead.email,
      });
      if (!recipient.ok) {
        const reason = recipient.reason ?? "Recipient email could not be verified.";
        held.push({ id, reasons: [reason], attempts: effectiveAttempts, maxAttempts: MAX_AUTO_FIX_ATTEMPTS });
        await persistReport(input.ownerId, id, "held", {
          checkedAt: new Date().toISOString(),
          passed: false,
          score: 0,
          checks: [
            ...finalVerdict.checks,
            {
              id: "contact_safety",
              label: "Recipient unverified",
              passed: false,
              reason,
              layer: "deterministic",
            },
          ],
          reasons: [reason],
          fixable: "human_only_blocker",
          cantBeFixed: true,
          cantBeFixedReason: reason,
          failureCategory: "unverifiable_recipient",
          failureReason: reason,
          autoFixAttempts: effectiveAttempts,
        });
        continue;
      }
      if (recipient.email && recipient.email !== (message.to_email ?? lead.email)) {
        await store
          .updateMessage(input.ownerId, id, { to_email: recipient.email })
          .catch(() => undefined);
      }
    }

    const hash = contentHash(savedMessage.subject, savedMessage.body);
    const persisted = await persistReport(input.ownerId, id, "passed", {
      checkedAt: new Date().toISOString(),
      passed: true,
      score: 100,
      checks: finalVerdict.checks,
      reasons: [],
      fixable: "auto_fixable",
      suggestedSubject: savedSubject,
      suggestedBody: savedBody,
      fixSummary,
      verifiedContentHash: hash,
      verifiedAt: new Date().toISOString(),
      autoFixAttempts: effectiveAttempts,
    });
    if (!persisted) {
      failed.push({ id, error: "The repaired copy was saved but its Gatekeeper pass could not be recorded, so it is not ready. Re-run the Gatekeeper." });
      continue;
    }
    verifiedHashes[id] = hash;
    ready.push(id);
    } catch (err) {
      // A thrown repair (provider/DB failure) still spends the attempt and
      // lands as a bounded held outcome — never a 500 the client retries
      // from zero, and never a whole-batch failure for one bad email.
      const attempts = effectiveAttempts;
      const exhausted = attempts >= MAX_AUTO_FIX_ATTEMPTS;
      const reason = err instanceof Error ? err.message : "Auto-fix could not finish for this email.";
      held.push({ id, reasons: [reason], attempts, maxAttempts: MAX_AUTO_FIX_ATTEMPTS });
      await persistReport(input.ownerId, id, "held", {
        ...(report ?? {}),
        checkedAt: new Date().toISOString(),
        passed: false,
        score: report?.score ?? 0,
        checks: report?.checks ?? [],
        reasons: [reason],
        fixable: exhausted ? "human_only_blocker" : "auto_fixable",
        autoFixAttempts: attempts,
        ...(exhausted
          ? {
              cantBeFixed: true,
              cantBeFixedReason: `Auto-fix ran ${attempts} times and this email still cannot pass: ${reason}`,
            }
          : {}),
      });
    }
  }

  return { ready, verifiedHashes, held, failed };
}
