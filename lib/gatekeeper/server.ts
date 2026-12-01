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
import { enforceSingleCanonicalSignOff } from "../outreach-rules";
import { receiptReasons, runProtocol, type ProtocolLead } from "../protocol/pipeline";
import { splitSenderName } from "../signoff";
import { inspectEmailDeterministically } from "./inspect";
import { auditEmailSemantics, type GatekeeperSemanticInput } from "./semantic";
import type {
  GatekeeperCheck,
  GatekeeperFix,
  GatekeeperInspection,
  GatekeeperLead,
  GatekeeperMessageInput,
  GatekeeperReport,
} from "./types";

export type GatekeeperIntent = "send" | "schedule";

export interface GatekeeperBatchResult {
  passed: GatekeeperInspection[];
  held: GatekeeperInspection[];
}

function mapMessageRow(row: Record<string, unknown>): GatekeeperMessageInput {
  return {
    id: String(row.id ?? ""),
    lead_id: String(row.lead_id ?? ""),
    subject: row.subject === null || row.subject === undefined ? null : String(row.subject),
    body: row.body === null || row.body === undefined ? null : String(row.body),
    kind: row.kind === "followup" ? "followup" : row.kind === "reply" ? "reply" : "initial",
    status: String(row.status ?? ""),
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
    research: (row.research as GatekeeperLead["research"]) ?? null,
    research_at: row.research_at ? String(row.research_at) : null,
  };
}

async function loadKnowledgeDigest(ownerId: string): Promise<{ masterKnowledge: string; samples: string }> {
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
  status: "passed" | "held",
  report: GatekeeperReport,
): Promise<void> {
  if (!supabaseServer) return;
  try {
    await supabaseServer
      .from("messages")
      .update({
        gatekeeper_status: status,
        gatekeeper_score: report.score,
        gatekeeper_report: report,
        gatekeeper_checked_at: report.checkedAt,
      } as never)
      .eq("owner_id", ownerId)
      .eq("id", messageId);
  } catch {
    // Pre-migration databases still work: the report is returned to the UI and
    // the held email is simply not persisted across a reload.
  }
}

function scoreChecks(checks: GatekeeperCheck[]): number {
  const failed = checks.filter((check) => !check.passed).length;
  return Math.max(0, Math.min(100, 100 - failed * 18));
}

/** Repair a suggestion so it can never introduce a fresh deterministic fault. */
function sanitizeSuggested(
  input: { subject: string; body: string },
  senderName: string,
  senderCompany: string,
): GatekeeperFix | null {
  const sender = splitSenderName(senderName);
  let body = input.body.trim();
  if (sender.full) {
    body = enforceSingleCanonicalSignOff(body, sender.full, { company: senderCompany });
  }
  const subject = input.subject.trim() || "A quick thought";
  if (body.length < 40) return null;
  return { subject, body, summary: "Rewrote the copy from your verified research and Master Knowledge" };
}

async function checkOne(input: {
  ownerId: string;
  message: GatekeeperMessageInput;
  lead: GatekeeperLead | null;
  senderName: string;
  senderCompany: string;
  allowCallAsk: boolean;
  knowledge: { masterKnowledge: string; samples: string };
}): Promise<GatekeeperInspection> {
  const { ownerId, message, senderName, senderCompany } = input;
  let lead = input.lead;
  const reasons: string[] = [];

  if (!lead) {
    const report: GatekeeperReport = {
      checkedAt: new Date().toISOString(),
      passed: false,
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
    };
    return { messageId: message.id, report, status: "held" };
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

  const deterministic = inspectEmailDeterministically({
    message,
    lead,
    senderName,
    senderCompany,
    allowCallAsk: input.allowCallAsk,
  });
  const checks: GatekeeperCheck[] = [...deterministic.checks];
  for (const check of checks) if (!check.passed && check.reason) reasons.push(check.reason);

  let fix: GatekeeperFix | null = deterministic.fix;

  // A suggested fix is only ever shown when it passes Layer 1 itself. A copy
  // rewrite gets up to two judged attempts; nothing is offered on trust.
  const judgeEmail = (feedback?: string[]): GatekeeperSemanticInput => ({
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
    ...(feedback && feedback.length > 0 ? { feedback } : {}),
  });

  const passesLayerOne = (candidate: GatekeeperFix): boolean =>
    inspectEmailDeterministically({
      message: { ...message, subject: candidate.subject, body: candidate.body },
      lead,
      senderName,
      senderCompany,
      allowCallAsk: input.allowCallAsk,
    }).passed;

  const generateVerifiedFix = async (seed: string[]): Promise<GatekeeperFix | null> => {
    let feedback = seed.slice(0, 4);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const semantic = await auditEmailSemantics({
        ownerId,
        email: judgeEmail(feedback),
      });
      if (!semantic.suggested) return null;
      const candidate = sanitizeSuggested(semantic.suggested, senderName, senderCompany);
      if (!candidate) return null;
      if (passesLayerOne(candidate)) return candidate;
      const recheck = inspectEmailDeterministically({
        message: { ...message, subject: candidate.subject, body: candidate.body },
        lead,
        senderName,
        senderCompany,
        allowCallAsk: input.allowCallAsk,
      });
      feedback = recheck.checks
        .filter((check) => !check.passed && check.reason)
        .map((check) => check.reason as string)
        .slice(0, 4);
    }
    return null;
  };

  if (deterministic.passed) {
    const semantic = await auditEmailSemantics({ ownerId, email: judgeEmail() });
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
          ? sanitizeSuggested(semantic.suggested, senderName, senderCompany)
          : null;
        fix = candidate && passesLayerOne(candidate) ? candidate : await generateVerifiedFix(semantic.reasons);
      }
    }
  } else {
    // Deterministic failure: a quality rewrite is generated only when the
    // stored proof is solid enough to rebuild from.
    const hasStoredProof =
      (lead.research?.appreciation_hooks?.length ?? 0) > 0 ||
      (lead.research?.verified_site_issues?.length ?? 0) > 0;
    if (!fix && deterministic.needsCopyRewrite && hasStoredProof) {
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
    intent: "draft",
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

  const passed = checks.every((check) => check.passed) && protocol.passed;
  const report: GatekeeperReport = {
    checkedAt: new Date().toISOString(),
    passed,
    score: scoreChecks(checks),
    checks,
    reasons: passed ? [] : Array.from(new Set(reasons)).slice(0, 6),
    fixable: deterministic.fixable,
    ...(fix
      ? {
          suggestedSubject: fix.subject,
          suggestedBody: fix.body,
          fixSummary: fix.summary,
        }
      : {}),
    verifiedProofUrl: deterministic.verifiedProofUrl,
  };
  return { messageId: message.id, report, status: passed ? "passed" : "held" };
}

/** Inspect up to a handful of emails (the API route chunks larger batches). */
export async function inspectGatekeeperBatch(input: {
  ownerId: string;
  messageIds: string[];
  intent: GatekeeperIntent;
}): Promise<GatekeeperBatchResult> {
  if (!supabaseServer) throw new Error("The workspace database is not configured.");
  const ids = Array.from(new Set(input.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  if (ids.length === 0) return { passed: [], held: [] };

  const [{ data: messageRows, error: messageError }, settings, knowledge] = await Promise.all([
    supabaseServer.from("messages").select("*").eq("owner_id", input.ownerId).in("id", ids),
    getSupabaseSettingsServer(input.ownerId),
    loadKnowledgeDigest(input.ownerId),
  ]);
  if (messageError) throw new Error(`Could not read the selected emails: ${messageError.message}`);

  const messages = new Map<string, GatekeeperMessageInput>();
  for (const row of (messageRows ?? []) as Record<string, unknown>[]) {
    const message = mapMessageRow(row);
    if (message.id) messages.set(message.id, message);
  }
  const leadIds = Array.from(new Set(Array.from(messages.values()).map((message) => message.lead_id).filter(Boolean)));
  const leads = new Map<string, GatekeeperLead>();
  if (leadIds.length > 0) {
    const { data: leadRows } = await supabaseServer
      .from("leads")
      .select("*")
      .eq("owner_id", input.ownerId)
      .in("id", leadIds);
    for (const row of (leadRows ?? []) as Record<string, unknown>[]) {
      const lead = mapLeadRow(row);
      if (lead.id) leads.set(lead.id, lead);
    }
  }

  const senderName = settings?.sender_name || "";
  const senderCompany = settings?.sender_company || "";
  const allowCallAsk = /book (a|some) time|call|calendar|meeting/i.test(
    `${knowledge.masterKnowledge} ${knowledge.samples}`,
  );

  const passed: GatekeeperInspection[] = [];
  const held: GatekeeperInspection[] = [];

  for (const id of ids) {
    const message = messages.get(id);
    if (!message) continue;
    const inspection = await checkOne({
      ownerId: input.ownerId,
      message,
      lead: leads.get(message.lead_id) ?? null,
      senderName,
      senderCompany,
      allowCallAsk,
      knowledge,
    });
    await persistReport(input.ownerId, id, inspection.status, inspection.report);
    if (inspection.status === "passed") passed.push(inspection);
    else held.push(inspection);
  }

  return { passed, held };
}

export interface ApplyGatekeeperFixesResult {
  /** Emails that now pass and are safe to send/schedule immediately. */
  ready: string[];
  held: { id: string; reasons: string[] }[];
  failed: { id: string; error: string }[];
}

/**
 * Apply the stored (or user-edited) suggestion, re-run the whole Gatekeeper,
 * and return only the emails that genuinely pass. The caller then performs the
 * intended send/schedule through the same path as any other action.
 */
export async function applyGatekeeperFixes(input: {
  ownerId: string;
  messageIds: string[];
  intent: GatekeeperIntent;
  customEdits?: Record<string, { subject?: string; body?: string }>;
}): Promise<ApplyGatekeeperFixesResult> {
  if (!supabaseServer) throw new Error("The workspace database is not configured.");
  const ids = Array.from(new Set(input.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  const ready: string[] = [];
  const failed: { id: string; error: string }[] = [];

  if (ids.length === 0) return { ready, held: [], failed };

  const columns = "id, subject, body, gatekeeper_report";
  const { data } = await supabaseServer
    .from("messages")
    .select(columns)
    .eq("owner_id", input.ownerId)
    .in("id", ids);

  let rows = (data ?? []) as Record<string, unknown>[];

  // A card with no stored suggestion is not a dead end: rebuild it now, with
  // the same verification, instead of telling the user to fix it by hand.
  const missing = rows
    .filter((row) => {
      const id = String(row.id ?? "");
      const report = (row.gatekeeper_report ?? null) as GatekeeperReport | null;
      return id && !input.customEdits?.[id] && !String(report?.suggestedBody ?? "").trim();
    })
    .map((row) => String(row.id ?? ""));
  if (missing.length > 0) {
    await inspectGatekeeperBatch({ ownerId: input.ownerId, messageIds: missing, intent: input.intent });
    const refreshed = await supabaseServer
      .from("messages")
      .select(columns)
      .eq("owner_id", input.ownerId)
      .in("id", ids);
    rows = (refreshed.data ?? []) as Record<string, unknown>[];
  }

  const fixable: string[] = [];
  for (const row of rows) {
    const id = String(row.id ?? "");
    const report = (row.gatekeeper_report ?? null) as GatekeeperReport | null;
    const edit = input.customEdits?.[id];
    const subject = String(edit?.subject ?? report?.suggestedSubject ?? "").trim();
    const body = String(edit?.body ?? report?.suggestedBody ?? "").trim();
    if (!subject || !body) {
      failed.push({
        id,
        error: "We couldn't rebuild a passing version of this email. Try Auto-Fix Now again.",
      });
      continue;
    }
    const { error } = await supabaseServer
      .from("messages")
      .update({ subject, body, updated_at: new Date().toISOString() } as never)
      .eq("owner_id", input.ownerId)
      .eq("id", id);
    if (error) {
      failed.push({ id, error: error.message });
      continue;
    }
    fixable.push(id);
  }

  const rechecked = await inspectGatekeeperBatch({
    ownerId: input.ownerId,
    messageIds: fixable,
    intent: input.intent,
  });
  ready.push(...rechecked.passed.map((entry) => entry.messageId));
  return {
    ready,
    held: rechecked.held.map((entry) => ({
      id: entry.messageId,
      reasons: entry.report.reasons.slice(0, 4),
    })),
    failed,
  };
}
