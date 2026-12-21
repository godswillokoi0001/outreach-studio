import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyGmailHttpFailure,
  classifyGmailThrownError,
  fetchAllPages,
  workerSummaryHealth,
} from "./send-safety";
import { createRfcMessageId } from "./outreach-utils";
import {
  FAIL_CLOSED_AUTO_FOLLOWUP_SETTINGS,
  followUpAutomationState,
  followUpDelayAnchorLabel,
  getAutoFollowUpSettings,
  saveAutoFollowUpSettings,
} from "./followups/auto-sequence";
import {
  chunkSemanticBody,
  SEMANTIC_BODY_CHUNK_CHARS,
} from "./gatekeeper/semantic";
import {
  followUpGatekeeperRefusal,
  leadFromRow,
  processDueFollowUps,
  updateRowConfirmed,
} from "./scheduler-server";
import {
  GMAIL_SEND_SCOPE,
  googleConnectionStatus,
  parseGrantedScopes,
} from "./google-oauth";
import {
  countRewriteStudioItems,
  isRewriteItemReady,
  rewriteContactBlocker,
} from "./email-rewrite";
import { DEFAULT_SETTINGS, type Lead } from "./types";

test("Gmail failures classify auth vs retryable vs ambiguous vs permanent", () => {
  assert.equal(classifyGmailHttpFailure(401, "unauthenticated").kind, "auth");
  assert.equal(classifyGmailHttpFailure(403, "insufficient authentication scopes").parkForReconnect, true);
  assert.equal(classifyGmailHttpFailure(403, "forbidden").parkForReconnect, true);
  assert.equal(classifyGmailHttpFailure(429).retryable, true);
  assert.equal(classifyGmailHttpFailure(503).retryable, true);
  assert.equal(classifyGmailHttpFailure(400, "invalid recipient").kind, "permanent");

  const timeout = Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
  const cls = classifyGmailThrownError(timeout);
  assert.equal(cls.kind, "ambiguous");
  assert.equal(cls.needsReconciliation, true);
  assert.equal(cls.retryable, false);
  assert.equal(classifyGmailThrownError(new Error("fetch failed")).needsReconciliation, true);
  assert.equal(classifyGmailThrownError(new Error("invalid_grant")).kind, "auth");
});

test("cron health is honest: ok only with no failures, partial when some sent", () => {
  assert.deepEqual(workerSummaryHealth({ sent: 2, failed: 0, errors: [] }), { ok: true, partial: false });
  assert.deepEqual(workerSummaryHealth({ sent: 0, failed: 0, errors: [] }), { ok: true, partial: false });
  assert.deepEqual(workerSummaryHealth({ sent: 2, failed: 1, errors: ["x"] }), { ok: false, partial: true });
  assert.deepEqual(workerSummaryHealth({ sent: 0, failed: 1, errors: [] }), { ok: false, partial: false });
  assert.equal(workerSummaryHealth({ sent: 1, blockedReason: "reconnect" }).ok, false);
});

test("RFC Message-ID is deterministic across retries", () => {
  const a = createRfcMessageId("msg_123", "Alex@Knowrevo.Site");
  const b = createRfcMessageId("msg_123", "alex@knowrevo.site");
  assert.equal(a, b);
  assert.equal(a, "<outreach.msg_123@knowrevo.site>");
  assert.notEqual(createRfcMessageId("msg_124", "alex@knowrevo.site"), a);
});

test("fetchAllPages paginates fully and refuses truncated safety sets", async () => {
  const all = Array.from({ length: 2500 }, (_, i) => i);
  const rows = await fetchAllPages<number>(
    async (from, to) => ({ data: all.slice(from, to + 1), error: null }),
    { pageSize: 1000, label: "leads" },
  );
  assert.equal(rows.length, 2500);

  await assert.rejects(
    fetchAllPages<number>(async () => ({ data: null, error: { message: "boom" } }), { label: "suppressions" }),
    /Failed to load suppressions: boom/,
  );
  await assert.rejects(
    fetchAllPages<number>(
      async (from, to) => ({ data: Array.from({ length: to - from + 1 }, (_, i) => from + i), error: null }),
      { pageSize: 100, maxRows: 200, label: "replies" },
    ),
    /truncated replies set/,
  );
});

test("leadFromRow restores do_not_contact and verification fields", () => {
  const lead = leadFromRow({
    id: "l1",
    email: "a@b.org",
    status: "new",
    do_not_contact: true,
    email_verified: false,
    email_source: "pattern_guess",
    contact_name_verified: true,
    contact_name_evidence: { sourceUrl: "https://b.org/team", quote: "Dana", matchedRole: "", method: "live_site_quote" },
    research_ok: true,
  });
  assert.equal(lead.do_not_contact, true);
  assert.equal(lead.email_verified, false);
  assert.equal(lead.contact_name_verified, true);
  assert.equal(lead.contact_name_evidence?.sourceUrl, "https://b.org/team");
  assert.equal(lead.research_ok, true);
});

function fakeSettingsClient(result: { data: unknown; error: { message: string } | null }, upsertError: { message: string } | null = null) {
  return {
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: () => ({ maybeSingle: async () => result }),
        }),
      }),
      upsert: async () => ({ error: upsertError }),
    }),
  };
}

test("auto-follow-up settings fail closed on read error and save errors surface", async () => {
  const errClient = fakeSettingsClient({ data: null, error: { message: "db down" } });
  const settings = await getAutoFollowUpSettings("owner1", errClient);
  assert.equal(settings.autoFollowUpEnabled, false);
  assert.equal(settings.maxFollowUps, 0);
  assert.equal(settings.settingsUnavailable, true);

  const noRow = await getAutoFollowUpSettings("owner1", fakeSettingsClient({ data: null, error: null }));
  assert.equal(noRow.autoFollowUpEnabled, true); // genuine first run: documented defaults

  await assert.rejects(
    saveAutoFollowUpSettings("owner1", { autoFollowUpEnabled: false }, errClient),
    /could not be read/,
  );
  const okRead = fakeSettingsClient(
    { data: { content: JSON.stringify({ autoFollowUpEnabled: true, maxFollowUps: 3, cadenceDays: [1, 3, 5, 7, 14] }) }, error: null },
    { message: "write failed" },
  );
  await assert.rejects(
    saveAutoFollowUpSettings("owner1", { autoFollowUpEnabled: false }, okRead),
    /could not be saved: write failed/,
  );
});

test("semantic body chunking covers the whole body with no unchecked tail", () => {
  const body = Array.from({ length: 60 }, (_, i) => `Paragraph ${i}. ${"word ".repeat(30)}`).join("\n\n");
  const chunks = chunkSemanticBody(body);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((c) => c.length <= SEMANTIC_BODY_CHUNK_CHARS));
  assert.equal(chunks.join(""), body);
  assert.deepEqual(chunkSemanticBody("short"), ["short"]);
});

const baseLead = {
  id: "l1",
  campaign_id: null,
  business: "Grace Church",
  contact_name: "Dana Lee",
  contact_name_verified: true,
  contact_name_evidence: {
    sourceUrl: "https://grace.example/team",
    quote: "Pastor Dana Lee",
    matchedRole: "Pastor",
    method: "live_site_quote" as const,
  },
  website: "https://grace.example",
  role: "Pastor",
  email: "dana@grace.example",
  email_norm: "dana@grace.example",
  status: "followup_pending",
  research: null,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
} as unknown as Lead;

test("follow-up Gatekeeper holds placeholder/unverified copy, passes clean copy", () => {
  const clean = followUpGatekeeperRefusal({
    followUp: {
      id: "fu1",
      lead_id: "l1",
      subject: "Re: Quick question",
      body: "Hi Pastor Dana,\n\nJust checking my note below didn't get buried. Happy to send the quick homepage idea if helpful.\n\nBest,\nAlex",
    },
    lead: baseLead,
    senderName: "Alex",
  });
  assert.equal(clean, null);

  const placeholder = followUpGatekeeperRefusal({
    followUp: {
      id: "fu2",
      lead_id: "l1",
      subject: "Re: Quick question",
      body: "Hi Pastor Dana,\n\nFollowing up on [church name] and {{first_name}}.\n\nBest,\nAlex",
    },
    lead: baseLead,
    senderName: "Alex",
  });
  assert.match(placeholder ?? "", /Held by the Gatekeeper/);

  const unverifiedLead = { ...baseLead, contact_name_verified: false, contact_name_evidence: null } as Lead;
  const unverified = followUpGatekeeperRefusal({
    followUp: {
      id: "fu3",
      lead_id: "l1",
      subject: "Re: Quick question",
      body: "Hi Pastor Dana,\n\nJust checking in.\n\nBest,\nAlex",
    },
    lead: unverifiedLead,
    senderName: "Alex",
  });
  assert.match(unverified ?? "", /Held by the Gatekeeper/);
});

test("updateRowConfirmed is false on error or zero rows", async () => {
  const mk = (result: unknown) => ({
    from: () => ({
      update: () => ({
        eq: () => ({ eq: () => ({ select: async () => result }) }),
      }),
    }),
  });
  assert.equal(await updateRowConfirmed(mk({ data: [{ id: "x" }], error: null }), "messages", "o", "x", {}), true);
  assert.equal(await updateRowConfirmed(mk({ data: [], error: null }), "messages", "o", "x", {}), false);
  assert.equal(
    await updateRowConfirmed(mk({ data: null, error: { message: "no" } }), "messages", "o", "x", {}),
    false,
  );
});

test("Lane 2 does not claim or send when auto-follow-ups are disabled", async () => {
  let claimed = false;
  let sent = false;
  const summary = await processDueFollowUps({
    ownerId: "owner1",
    deps: {
      hasDue: async () => true,
      releaseLocks: async () => 0,
      dueOwners: async () => ["owner1"],
      loadContext: async () => ({
        ownerId: "owner1",
        settings: { ...DEFAULT_SETTINGS },
        autoFollowUpSettings: { autoFollowUpEnabled: false, maxFollowUps: 5, cadenceDays: [1, 3, 5, 7, 14] },
        leads: [],
        campaigns: [],
        messages: [],
        suppressions: new Set(),
        replies: [],
        sentToday: 0,
      }),
      claimFollowUps: async () => {
        claimed = true;
        return [];
      },
      sendFollowUp: async () => {
        sent = true;
        return { sent: true, retryable: false };
      },
      clientOverride: { from: () => ({ update: () => ({ eq: () => ({ lt: () => ({ select: async () => ({ data: [], error: null }) }) }) }) }) },
    },
  });
  assert.equal(claimed, false);
  assert.equal(sent, false);
  assert.equal(summary.skippedReason, "auto_followups_disabled");
  assert.equal(summary.errors.length, 0);
});

test("Lane 2 fail-closed settings surface an error and send nothing", async () => {
  const summary = await processDueFollowUps({
    ownerId: "owner1",
    deps: {
      hasDue: async () => true,
      releaseLocks: async () => 0,
      dueOwners: async () => ["owner1"],
      loadContext: async () => ({
        ownerId: "owner1",
        settings: { ...DEFAULT_SETTINGS },
        autoFollowUpSettings: { ...FAIL_CLOSED_AUTO_FOLLOWUP_SETTINGS },
        leads: [],
        campaigns: [],
        messages: [],
        suppressions: new Set(),
        replies: [],
        sentToday: 0,
      }),
      claimFollowUps: async () => {
        throw new Error("must not claim");
      },
      clientOverride: { from: () => ({ update: () => ({ eq: () => ({ lt: () => ({ select: async () => ({ data: [], error: null }) }) }) }) }) },
    },
  });
  assert.equal(summary.skippedReason, "auto_followup_settings_unavailable");
  assert.equal(summary.errors.length, 1);
});

test("Google connection status truthfully reports missing send scope", () => {
  const missing = googleConnectionStatus({
    configured: true,
    connected: true,
    email: "a@b.org",
    scopes: ["https://www.googleapis.com/auth/spreadsheets", "https://www.googleapis.com/auth/gmail.readonly"],
  });
  assert.equal(missing.connected, true);
  assert.equal(missing.canSendGmail, false);
  assert.equal(missing.scopeState, "missing_scopes");
  assert.equal(missing.needsReconnect, true);
  assert.ok(missing.missingScopes.includes(GMAIL_SEND_SCOPE));
  assert.match(missing.reason ?? "", /without send permission/);

  const legacy = googleConnectionStatus({ configured: true, connected: true, scopes: null });
  assert.equal(legacy.scopeState, "unknown_legacy");
  assert.equal(legacy.canSendGmail, false);
  assert.equal(legacy.needsReconnect, true);

  const ok = googleConnectionStatus({
    configured: true,
    connected: true,
    scopes: parseGrantedScopes(
      "https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/spreadsheets",
    ),
  });
  assert.equal(ok.canSendGmail, true);
  assert.equal(ok.scopeState, "verified");
  assert.equal(ok.needsReconnect, false);
});

test("follow-up automation is never live when Gmail cannot send; delays anchor to sent date", () => {
  const settings = { autoFollowUpEnabled: true, maxFollowUps: 5, cadenceDays: [1, 3, 5, 7, 14] };
  const blocked = followUpAutomationState({
    settings,
    gmail: googleConnectionStatus({ configured: true, connected: true, scopes: [] }),
  });
  assert.equal(blocked.state, "blocked_gmail_scope");
  assert.equal(blocked.canSend, false);

  const live = followUpAutomationState({
    settings,
    gmail: googleConnectionStatus({
      configured: true,
      connected: true,
      scopes: [GMAIL_SEND_SCOPE, "https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/spreadsheets"],
    }),
  });
  assert.equal(live.state, "live");

  assert.equal(
    followUpDelayAnchorLabel({ step: 1, delayDays: 3, parentSentAt: "2026-12-18T10:00:00Z" }),
    "3 days after the initial email was sent (2026-12-18)",
  );
  assert.match(
    followUpDelayAnchorLabel({ step: 2, delayDays: 1, parentSentAt: null }),
    /1 day after the previous follow-up was sent/,
  );
});

test("Studio ready never contradicts held verdict or unverified recipient", () => {
  assert.equal(isRewriteItemReady({ status: "rewritten", contactBlocker: null, gatekeeperStatus: "held" }), false);
  assert.equal(isRewriteItemReady({ status: "rewritten", contactBlocker: null, gatekeeperStatus: "blocked" }), false);
  assert.equal(isRewriteItemReady({ status: "rewritten", contactBlocker: null, gatekeeperStatus: "passed" }), true);
  assert.match(
    rewriteContactBlocker({ email: "info@fbcgt.org", status: "qualified", email_verified: false }) ?? "",
    /could not be verified/,
  );
  assert.equal(rewriteContactBlocker({ email: "info@fbcgt.org", status: "qualified", email_verified: null }), null);
  const counts = countRewriteStudioItems([
    { status: "rewritten", gatekeeperStatus: "held", gatekeeperReason: "unverified" },
    { status: "rewritten", gatekeeperStatus: "passed" },
    { status: "held_by_gatekeeper" },
  ]);
  assert.equal(counts.ready, 1);
  assert.equal(counts.blocked, 2);
});

test("Gatekeeper makes no AI fix call for a disqualified lead (extra-call regression)", async () => {
  const {
    inspectGatekeeperBatch,
    __configureGatekeeperStoreForTests,
    __configureGatekeeperAuditForTests,
  } = await import("./gatekeeper/server");
  const store = new Map<string, Record<string, unknown>>([
    [
      "msg-dq",
      {
        id: "msg-dq",
        owner_id: "owner1",
        lead_id: "lead-dq",
        subject: "A fresh homepage concept for your church",
        body: "Hi there,\n\nYou are a worshipping community of people from different backgrounds. When first-time visitors land on the homepage, there is no clear button. Your site could guide visitors to a contact point. Mind if I send a quick mockup over?\n\nBest,\nAlex",
        kind: "initial",
        status: "pending_approval",
      },
    ],
  ]);
  const leads = new Map<string, Record<string, unknown>>([
    [
      "lead-dq",
      {
        id: "lead-dq",
        business: "Grace Church",
        email: "info@grace.example",
        status: "disqualified",
        website: "https://grace.example",
        research: {
          appreciation_hooks: ["Saturday pantry for 200 families"],
          verified_site_issues: [{ issue: "No call button", proof: "homepage", severity: "major" }],
        },
      },
    ],
  ]);
  let auditCalls = 0;
  __configureGatekeeperStoreForTests({
    loadMessages: async (_o: string, ids: string[]) => ids.map((id) => store.get(id)).filter(Boolean) as Record<string, unknown>[],
    loadLeads: async (_o: string, ids: string[]) => ids.map((id) => leads.get(id)).filter(Boolean) as Record<string, unknown>[],
    loadSettings: async () => ({ sender_name: "Alex", sender_company: "Studio" }),
    updateMessage: async (_o: string, id: string, patch: Record<string, unknown>) => {
      const row = store.get(id);
      if (!row) return null;
      Object.assign(row, patch);
      return row;
    },
    loadKnowledge: async () => ({ masterKnowledge: "", samples: "" }),
  } as never);
  __configureGatekeeperAuditForTests(async () => {
    auditCalls += 1;
    return { passed: false, reasons: ["no"], estimatedTokens: 1 };
  });
  try {
    const result = await inspectGatekeeperBatch({ ownerId: "owner1", messageIds: ["msg-dq"], intent: "approve" });
    assert.equal(result.passed.length, 0);
    assert.equal(auditCalls, 0, "no semantic/fix AI call for a human-only blocker");
  } finally {
    __configureGatekeeperStoreForTests(null);
    __configureGatekeeperAuditForTests(null);
  }
});
