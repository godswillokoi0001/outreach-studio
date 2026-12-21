import assert from "node:assert/strict";
import test from "node:test";
import { evaluateGreetingName } from "./contact-name";
import { diagnoseHeldMessage, MAX_AUTO_FIX_ATTEMPTS } from "./held-diagnosis";
import {
  classifySendFailure,
  isFailureUnfixable,
  mergeDiagnosisIntoGatekeeperReport,
  readFailureDiagnosisFromMessage,
} from "./send-failure";
import { verifyGatekeeperCopy } from "./gatekeeper/repair";
import type { GatekeeperLead, GatekeeperMessageInput } from "./gatekeeper/types";

const LIVE_SPAM =
  "This didn't send: Email address blocked by spam filter — this usually means the recipient domain blocks outreach emails, or our sender address is flagged. The email did not go through.";

const RESEARCH = {
  summary: "Shiloh Baptist Church runs Sunday services and a food pantry.",
  website_status: "reachable",
  insufficient_data: false,
  checked_at: new Date().toISOString(),
  verified_facts: [
    { fact: "Weekly food pantry serves 200 families", source: "https://shbcwv.com/about" },
  ],
  appreciation_hooks: ["Weekly food pantry serves 200 families"],
  verified_site_issues: [
    {
      category: "performance_mobile",
      severity: "major" as const,
      issue: "Mobile menu is unusable",
      proof: "tap targets are 18px",
      fix: "Rebuild the navigation",
    },
  ],
};

function lead(overrides: Partial<GatekeeperLead> = {}): GatekeeperLead {
  return {
    id: "lead-1",
    business: "Shiloh Baptist Church",
    email: "dlanier@shbcwv.com",
    website: "https://shbcwv.com",
    status: "new",
    contact_name: "Dana Lanier",
    contact_name_verified: true,
    contact_name_evidence: {
      sourceUrl: "https://shbcwv.com/about",
      quote: "Dana Lanier, Senior Pastor",
      matchedRole: "Senior Pastor",
      method: "live_site_quote",
    },
    research: RESEARCH,
    research_at: new Date().toISOString(),
    ...overrides,
  };
}

function message(greeting: string): GatekeeperMessageInput {
  return {
    id: "msg-1",
    lead_id: "lead-1",
    subject: "A quick idea for Shiloh",
    kind: "initial",
    status: "pending_approval",
    to_email: "dlanier@shbcwv.com",
    body: `${greeting}\n\nYour food pantry serves 200 families every week, and that steady care is rare.\n\nLooking at how people reach you on a phone, the menu is unusable: the tap targets are 18px, so visitors can't find your service times.\n\nI help churches fix exactly that. Would you like me to send a quick example?\n\nBest,\nGodswill Okoi`,
  };
}

test("greeting must name the verified contact: Pastor New fails everywhere", () => {
  const mismatch = evaluateGreetingName({
    greetingName: "Pastor New",
    contactName: "Dana Lanier",
    companyName: "Shiloh Baptist Church",
    role: "Senior Pastor",
    verified: true,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.problem, "unverified_name");
  assert.equal(mismatch.suggested, "Hi Pastor Dana,");

  assert.equal(
    evaluateGreetingName({
      greetingName: "Pastor Dana",
      contactName: "Dana Lanier",
      companyName: "Shiloh Baptist Church",
      role: "Senior Pastor",
      verified: true,
    }).ok,
    true,
  );
  // Same name, but not verified: still not allowed.
  assert.equal(
    evaluateGreetingName({
      greetingName: "Pastor Dana",
      contactName: "Dana Lanier",
      companyName: "Shiloh Baptist Church",
      role: "Senior Pastor",
      verified: false,
    }).ok,
    false,
  );

  // The fix-path verdict itself rejects the exact live copy.
  const verdict = verifyGatekeeperCopy({
    message: message("Hi Pastor New,"),
    lead: lead(),
    senderName: "Godswill Okoi",
    senderCompany: "Apex Web",
    allowCallAsk: false,
  });
  assert.equal(verdict.passed, false);
  assert.ok(
    verdict.reasons.some((r) => /unverified name \(Pastor New\)/.test(r)),
    verdict.reasons.join(" | "),
  );
});

test("fix verdict includes research completeness, like full inspection", () => {
  const verdict = verifyGatekeeperCopy({
    message: message("Hi Pastor Dana,"),
    lead: lead({ research: null, research_at: null }),
    senderName: "Godswill Okoi",
    senderCompany: "Apex Web",
    allowCallAsk: false,
  });
  assert.equal(verdict.passed, false);
  assert.ok(verdict.reasons.some((r) => /Research is incomplete/.test(r)));
});

test("spam-blocked classification is deterministic on every read", () => {
  assert.equal(classifySendFailure(LIVE_SPAM).failureCategory, "spam_blocked");
  assert.equal(classifySendFailure(LIVE_SPAM).cantBeFixed, true);
  // Stored only in Gatekeeper reasons:
  assert.equal(
    classifySendFailure("Held by the Gatekeeper", { gatekeeperReasons: [LIVE_SPAM] })
      .failureCategory,
    "spam_blocked",
  );
  // A copy critique merely mentioning spam is NOT a spam block.
  assert.notEqual(
    classifySendFailure("Held by the Gatekeeper", {
      gatekeeperReasons: ["The copy reads like spam and needs a warmer opener."],
    }).failureCategory,
    "spam_blocked",
  );

  const row = {
    status: "failed" as const,
    error: null,
    last_send_error: LIVE_SPAM,
    gatekeeper_report: {
      checkedAt: new Date().toISOString(),
      passed: false,
      score: 0,
      checks: [],
      reasons: ["Greeting needs fixes"],
    },
    to_email: "office@fairviewpca.org",
  };
  assert.equal(readFailureDiagnosisFromMessage(row).failureCategory, "spam_blocked");
  assert.equal(isFailureUnfixable(row), true);

  // Sticky through merges that try to clear cantBeFixed.
  const merged = mergeDiagnosisIntoGatekeeperReport(
    { failureCategory: "spam_blocked", cantBeFixed: true },
    {
      failureCategory: "protocol_or_copy",
      failureReason: "Greeting needs fixes",
      recommendedAction: "Rewrite",
      cantBeFixed: false,
    },
  );
  assert.equal(merged.failureCategory, "spam_blocked");
  assert.equal(merged.cantBeFixed, true);

  // Held diagnosis: stored category, reasons, or send error all agree.
  for (const input of [
    { gatekeeperReport: { failureCategory: "spam_blocked", reasons: [] } },
    { gatekeeperReport: { reasons: [LIVE_SPAM] } },
    { gatekeeperReport: { reasons: [] }, lastSendError: LIVE_SPAM },
  ]) {
    const diag = diagnoseHeldMessage({
      gatekeeperStatus: "held",
      leadEmail: "office@fairviewpca.org",
      leadStatus: "new",
      ...input,
    });
    assert.equal(diag.autoFixable, false, JSON.stringify(input));
    assert.equal(diag.category, "human_only");
    assert.equal(diag.shortLabel, "spam-filter blocked");
  }
});

test("exhausted auto-fix attempts become needs-a-person with latest reason", () => {
  const diag = diagnoseHeldMessage({
    gatekeeperStatus: "held",
    gatekeeperReport: {
      reasons: ["Recipient email could not be verified (office@grandcentralchurch.com)."],
      autoFixAttempts: MAX_AUTO_FIX_ATTEMPTS,
    },
    leadEmail: "office@grandcentralchurch.com",
    leadStatus: "new",
  });
  assert.equal(diag.autoFixable, false);
  assert.equal(diag.shortLabel, "auto-fix exhausted");
  assert.match(diag.reason, /grandcentralchurch/);

  const fresh = diagnoseHeldMessage({
    gatekeeperStatus: "held",
    gatekeeperReport: { reasons: ["Paragraph 2 jumps in with no connection."], autoFixAttempts: 1 },
    leadEmail: "office@grandcentralchurch.com",
    leadStatus: "new",
    leadEmailVerified: true,
  });
  assert.equal(fresh.autoFixable, true);
});

test("apply-fix never claims ready when recipient verification fails", async () => {
  const {
    applyGatekeeperFixes,
    inspectGatekeeperBatch,
    __configureGatekeeperStoreForTests,
    __configureGatekeeperAuditForTests,
    __configureGatekeeperRecipientVerifierForTests,
  } = await import("./gatekeeper/server");

  const rows = new Map<string, Record<string, unknown>>([
    [
      "msg-1",
      {
        id: "msg-1",
        lead_id: "lead-1",
        subject: "A quick idea for Shiloh",
        body: message("Hi Pastor Dana,").body,
        kind: "initial",
        status: "pending_approval",
        to_email: "office@grandcentralchurch.com",
        gatekeeper_status: "held",
        gatekeeper_report: {
          reasons: ["Recipient email could not be verified (office@grandcentralchurch.com)."],
          suggestedSubject: "A quick idea for Shiloh",
          suggestedBody: message("Hi Pastor Dana,").body,
        },
      },
    ],
  ]);
  const leads = new Map([["lead-1", lead({ email: "office@grandcentralchurch.com" })]]);
  __configureGatekeeperStoreForTests({
    loadMessages: async (_o, ids) =>
      ids.map((id) => rows.get(id)).filter(Boolean) as Record<string, unknown>[],
    loadLeads: async (_o, ids) =>
      ids.map((id) => leads.get(id)).filter(Boolean) as unknown as Record<string, unknown>[],
    loadSettings: async () => ({ sender_name: "Godswill Okoi", sender_company: "Apex Web" }),
    updateMessage: async (_o, id, patch) => {
      const row = rows.get(id);
      if (!row) return null;
      Object.assign(row, patch);
      return row;
    },
    loadKnowledge: async () => ({ masterKnowledge: "", samples: "" }),
  });
  __configureGatekeeperAuditForTests(async () => ({ passed: true, reasons: [], estimatedTokens: 1 }));
  __configureGatekeeperRecipientVerifierForTests(async () => ({
    ok: false,
    email: null,
    previousEmail: "office@grandcentralchurch.com",
    recovered: false,
    reason:
      "Recipient email could not be verified (office@grandcentralchurch.com), and searching their website and the public web found no valid replacement.",
  }));
  try {
    const fixed = await applyGatekeeperFixes({
      ownerId: "owner-1",
      messageIds: ["msg-1"],
      intent: "schedule",
    });
    assert.deepEqual(fixed.ready, [], "unverifiable recipient is never ready");
    assert.equal(fixed.held.length, 1);
    assert.match(fixed.held[0]!.reasons[0]!, /could not be verified/);
    assert.equal(rows.get("msg-1")!.gatekeeper_status, "held");

    // Full inspection agrees: same copy, same verdict.
    const inspected = await inspectGatekeeperBatch({
      ownerId: "owner-1",
      messageIds: ["msg-1"],
      intent: "schedule",
    });
    assert.equal(inspected.passed.length, 0);
    assert.equal(inspected.held.length, 1);
    assert.equal(inspected.held[0]!.report.fixable, "human_only_blocker");
  } finally {
    __configureGatekeeperStoreForTests(null);
    __configureGatekeeperAuditForTests(null);
    __configureGatekeeperRecipientVerifierForTests(null);
  }
});

test("repeated fix failures are bounded at 3 and attempts survive workspace reload merge", async () => {
  const {
    applyGatekeeperFixes,
    __configureGatekeeperStoreForTests,
    __configureGatekeeperAuditForTests,
    __configureGatekeeperRecipientVerifierForTests,
  } = await import("./gatekeeper/server");
  const { mergeGatekeeperReportAttempts } = await import("./held-diagnosis");

  const rows = new Map<string, Record<string, unknown>>([
    [
      "msg-1",
      {
        id: "msg-1",
        lead_id: "lead-1",
        subject: "A quick idea for Shiloh",
        body: message("Hi Pastor Dana,").body,
        kind: "initial",
        status: "pending_approval",
        to_email: "dlanier@shbcwv.com",
        gatekeeper_status: "held",
        gatekeeper_report: {
          reasons: ["Greeting uses an unverified name (Pastor New) instead of the verified contact name."],
          suggestedSubject: "A quick idea for Shiloh",
          suggestedBody: message("Hi Pastor Dana,").body,
          autoFixAttempts: 0,
        },
      },
    ],
  ]);
  const leads = new Map([["lead-1", lead({ research: null, research_at: null })]]);
  __configureGatekeeperStoreForTests({
    loadMessages: async (_o, ids) =>
      ids.map((id) => rows.get(id)).filter(Boolean) as Record<string, unknown>[],
    loadLeads: async (_o, ids) =>
      ids.map((id) => leads.get(id)).filter(Boolean) as unknown as Record<string, unknown>[],
    loadSettings: async () => ({ sender_name: "Godswill Okoi", sender_company: "Apex Web" }),
    updateMessage: async (_o, id, patch) => {
      const row = rows.get(id);
      if (!row) return null;
      Object.assign(row, patch);
      return row;
    },
    loadKnowledge: async () => ({ masterKnowledge: "", samples: "" }),
  });
  let auditCalls = 0;
  __configureGatekeeperAuditForTests(async () => {
    auditCalls += 1;
    throw new Error("AI provider unavailable");
  });
  __configureGatekeeperRecipientVerifierForTests(null);
  try {
    for (let run = 1; run <= MAX_AUTO_FIX_ATTEMPTS; run += 1) {
      const result = await applyGatekeeperFixes({
        ownerId: "owner-1",
        messageIds: ["msg-1"],
        intent: "schedule",
      });
      assert.deepEqual(result.ready, []);
      assert.equal(result.held.length, 1);
      assert.equal(result.held[0]!.attempts, run);
      assert.equal(result.held[0]!.maxAttempts, MAX_AUTO_FIX_ATTEMPTS);
      const stored = rows.get("msg-1")!.gatekeeper_report as Record<string, unknown>;
      assert.equal(stored.autoFixAttempts, run);

      // Simulate a workspace reload carrying a stale copy (attempts reset
      // to 0) merging over the stored report: attempts must not regress.
      const staleWorkspaceCopy = { reasons: ["stale"], autoFixAttempts: 0 };
      rows.get("msg-1")!.gatekeeper_report = mergeGatekeeperReportAttempts(
        stored,
        staleWorkspaceCopy,
      );
      assert.equal(
        (rows.get("msg-1")!.gatekeeper_report as Record<string, unknown>).autoFixAttempts,
        run,
      );
      // Restore a fixable report shape for the next run, attempts intact.
      if (run < MAX_AUTO_FIX_ATTEMPTS) rows.get("msg-1")!.gatekeeper_report = {
        ...(rows.get("msg-1")!.gatekeeper_report as Record<string, unknown>),
        reasons: ["Greeting uses an unverified name (Pastor New) instead of the verified contact name."],
        suggestedSubject: "A quick idea for Shiloh",
        suggestedBody: message("Hi Pastor Dana,").body,
      };
    }

    const stored = rows.get("msg-1")!.gatekeeper_report as Record<string, unknown>;
    assert.equal(stored.autoFixAttempts, MAX_AUTO_FIX_ATTEMPTS);
    assert.equal(stored.cantBeFixed, true);
    const diag = diagnoseHeldMessage({
      gatekeeperStatus: "held",
      gatekeeperReport: stored,
      leadEmail: "dlanier@shbcwv.com",
      leadStatus: "new",
      leadEmailVerified: true,
    });
    assert.equal(diag.autoFixable, false);
    assert.equal(diag.category, "human_only");
    assert.equal(diag.autoFixAttempts, MAX_AUTO_FIX_ATTEMPTS);

    // A fourth run is terminal needs-a-person: no further repair attempt.
    const callsBefore = auditCalls;
    const fourth = await applyGatekeeperFixes({
      ownerId: "owner-1",
      messageIds: ["msg-1"],
      intent: "schedule",
    });
    assert.equal(fourth.held.length, 1);
    assert.equal(fourth.held[0]!.attempts, MAX_AUTO_FIX_ATTEMPTS);
    assert.match(fourth.held[0]!.reasons[0]!, /won't be attempted again/);
    assert.equal(auditCalls, callsBefore, "exhausted email must not burn another repair");
  } finally {
    __configureGatekeeperStoreForTests(null);
    __configureGatekeeperAuditForTests(null);
    __configureGatekeeperRecipientVerifierForTests(null);
  }
});
