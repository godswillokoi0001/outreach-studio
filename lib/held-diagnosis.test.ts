import assert from "node:assert/strict";
import test from "node:test";
import { diagnoseHeldMessage, summarizeHeld } from "./held-diagnosis";

const report = (reasons: string[], extra: Record<string, unknown> = {}) => ({
  checkedAt: "2026-12-21T00:00:00.000Z",
  passed: false,
  score: 40,
  checks: [],
  reasons,
  ...extra,
});

test("copy-held rows are fixable_copy with reason and next action", () => {
  const diag = diagnoseHeldMessage({
    gatekeeperStatus: "held",
    gatekeeperReport: report(["Paragraph 2 jumps in with no connection to the first."]),
    leadEmail: "pastor@church.org",
    leadStatus: "qualified",
  });
  assert.equal(diag.category, "fixable_copy");
  assert.equal(diag.autoFixable, true);
  assert.match(diag.reason, /Paragraph 2/);
  assert.match(diag.nextAction, /Auto-fix rewrites the copy/);
});

test("disqualified, opted out, replied and bounced contacts are human-only", () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ leadStatus: "disqualified" }, "disqualified"],
    [{ leadStatus: "opted_out" }, "opted out / suppressed"],
    [{ leadStatus: "replied" }, "already replied"],
    [{ leadStatus: "bounced" }, "bounced / suppressed"],
    [{ leadStatus: "qualified", leadDoNotContact: true }, "opted out / suppressed"],
  ];
  for (const [extra, label] of cases) {
    const diag = diagnoseHeldMessage({
      gatekeeperStatus: "blocked",
      gatekeeperReport: report(["This contact cannot be emailed."]),
      leadEmail: "pastor@church.org",
      ...extra,
    });
    assert.equal(diag.category, "human_only", label);
    assert.equal(diag.autoFixable, false, label);
    assert.equal(diag.shortLabel, label);
    assert.match(diag.nextAction, /Can't be fixed automatically|do not resend/i, label);
  }
});

test("human-only wording in stored reasons works even without the lead row", () => {
  for (const reason of [
    "This contact cannot be emailed (status: disqualified).",
    'This contact is marked "disqualified". Emailing them again could hurt your sender reputation.',
    "Contact is disqualified (score 12/100 · not qualified)",
    "Prospect score (20/100) is below the campaign minimum score (50/100).",
    "This contact cannot be emailed (status: bounced).",
    "Email previously bounced",
    "Contact opted out",
  ]) {
    const diag = diagnoseHeldMessage({
      gatekeeperStatus: "blocked",
      gatekeeperReport: report([reason]),
      leadEmail: "pastor@church.org",
    });
    assert.equal(diag.category, "human_only", reason);
    assert.equal(diag.autoFixable, false, reason);
  }
});

test("missing / invalid / unverifiable addresses need a contact hunt, not copy", () => {
  const missing = diagnoseHeldMessage({
    gatekeeperStatus: "blocked",
    gatekeeperReport: report(["Recipient email address is missing."]),
    leadEmail: null,
  });
  assert.equal(missing.category, "needs_research_or_contact");
  assert.equal(missing.autoFixable, true);
  assert.match(missing.nextAction, /hunts their website/);

  const noReasonMissing = diagnoseHeldMessage({
    gatekeeperStatus: "held",
    gatekeeperReport: report([]),
    leadEmail: "",
  });
  assert.equal(noReasonMissing.category, "needs_research_or_contact");
  assert.match(noReasonMissing.reason, /No email address on file/);

  const unverifiable = diagnoseHeldMessage({
    gatekeeperStatus: "held",
    gatekeeperReport: report([
      "Recipient email could not be verified — find a real email on their website or online before approving",
    ]),
    leadEmail: "info@church.org",
    leadEmailVerified: false,
  });
  assert.equal(unverifiable.category, "needs_research_or_contact");
  assert.equal(unverifiable.autoFixable, true);
});

test("exhausted hunts and recorded dead ends are human-only", () => {
  const exhausted = diagnoseHeldMessage({
    gatekeeperStatus: "held",
    gatekeeperReport: report(["Recipient email could not be verified (info@church.org)"], {
      cantBeFixed: true,
      cantBeFixedReason:
        "Recipient email could not be verified (info@church.org), and searching found no valid replacement.",
    }),
    leadEmail: "info@church.org",
  });
  assert.equal(exhausted.category, "human_only");
  assert.equal(exhausted.autoFixable, false);
  assert.equal(exhausted.shortLabel, "unverifiable recipient");
  assert.match(exhausted.nextAction, /Can't be fixed automatically/);

  const noReplacement = diagnoseHeldMessage({
    gatekeeperStatus: "held",
    gatekeeperReport: report([], {
      cantBeFixed: true,
      cantBeFixedReason: "Searched website, sitemap and public web/Facebook; no valid replacement email exists for this prospect.",
    }),
    leadEmail: null,
  });
  assert.equal(noReplacement.category, "human_only");
  assert.equal(noReplacement.autoFixable, false);
});

test("research gaps and unscored leads need research, with honest next actions", () => {
  const noProof = diagnoseHeldMessage({
    gatekeeperStatus: "held",
    gatekeeperReport: report([
      "No live-verified research exists for this prospect yet, so any detail would be a guess.",
    ]),
    leadEmail: "pastor@church.org",
    leadStatus: "qualified",
  });
  assert.equal(noProof.category, "needs_research_or_contact");
  assert.match(noProof.nextAction, /refreshes the research/);

  const proofNotUsed = diagnoseHeldMessage({
    gatekeeperStatus: "held",
    gatekeeperReport: report([
      "Nothing in this email traces back to the verified research, so the personal detail isn't proven.",
    ]),
    leadEmail: "pastor@church.org",
    leadStatus: "qualified",
  });
  assert.equal(proofNotUsed.category, "fixable_copy", "proof exists; the copy just doesn't use it");

  const unscored = diagnoseHeldMessage({
    gatekeeperStatus: "held",
    gatekeeperReport: report(["Prospect has not been qualified yet (minimum required score: 50)."]),
    leadEmail: "pastor@church.org",
  });
  assert.equal(unscored.category, "needs_research_or_contact");
  assert.equal(unscored.autoFixable, true);
});

test("blocked with no reason, and empty drafts, are never auto-attempted blind", () => {
  const blocked = diagnoseHeldMessage({
    gatekeeperStatus: "blocked",
    gatekeeperReport: report([]),
    leadEmail: "pastor@church.org",
    leadStatus: "qualified",
  });
  assert.equal(blocked.category, "human_only");
  assert.match(blocked.reason, /no reason was recorded/);

  const empty = diagnoseHeldMessage({
    gatekeeperStatus: "blocked",
    gatekeeperReport: report(["Email body is empty or incomplete."]),
    leadEmail: "pastor@church.org",
    leadStatus: "qualified",
  });
  assert.equal(empty.category, "human_only");
});

test("summarizeHeld states auto-fixable vs needs-a-person counts with reasons", () => {
  const diagnoses = [
    diagnoseHeldMessage({
      gatekeeperStatus: "held",
      gatekeeperReport: report(["Paragraph 2 jumps in with no connection to the first."]),
      leadEmail: "a@church.org",
      leadStatus: "qualified",
    }),
    diagnoseHeldMessage({
      gatekeeperStatus: "blocked",
      gatekeeperReport: report(["Recipient email address is missing."]),
      leadEmail: null,
    }),
    diagnoseHeldMessage({
      gatekeeperStatus: "blocked",
      gatekeeperReport: report(["This contact cannot be emailed (status: disqualified)."]),
      leadEmail: "b@church.org",
      leadStatus: "disqualified",
    }),
    diagnoseHeldMessage({
      gatekeeperStatus: "blocked",
      gatekeeperReport: report(["Contact opted out"]),
      leadEmail: "c@church.org",
      leadStatus: "opted_out",
    }),
  ];
  const summary = summarizeHeld(diagnoses);
  assert.equal(summary.total, 4);
  assert.equal(summary.autoFixable, 2);
  assert.equal(summary.fixableCopy, 1);
  assert.equal(summary.needsResearchOrContact, 1);
  assert.equal(summary.humanOnly, 2);
  assert.equal(
    summary.text,
    "2 can be auto-fixed · 2 need a person (disqualified, opted out / suppressed)",
  );

  assert.equal(summarizeHeld([]).text, "");
  assert.equal(
    summarizeHeld([diagnoses[2]!]).text,
    "1 needs a person (disqualified)",
  );
});
