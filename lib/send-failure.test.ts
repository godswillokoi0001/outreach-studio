import assert from "node:assert/strict";
import test from "node:test";
import {
  classifySendFailure,
  isFailureUnfixable,
  mergeDiagnosisIntoGatekeeperReport,
  readFailureDiagnosisFromMessage,
} from "./send-failure";

test("disqualified / not qualified / below minimum are human-only, never copy repair", () => {
  for (const text of [
    "Contact is disqualified (score 12/100 · not qualified)",
    "Prospect status/classification (disqualified) triggered disqualification kill-switch.",
    "Prospect score (20/100) is below the campaign minimum score (50/100).",
    "BELOW_MIN_SCORE",
    "not_qualified",
    "This contact cannot be emailed (status: disqualified).",
  ]) {
    const diag = classifySendFailure(text, { email: "pastor@church.org" });
    assert.equal(diag.failureCategory, "not_qualified", text);
    assert.equal(diag.cantBeFixed, true, text);
    assert.match(diag.recommendedAction, /Can't be fixed automatically/, text);
    assert.match(diag.recommendedAction, /review the lead|delete/i, text);
    assert.doesNotMatch(diag.recommendedAction, /auto-repair/i, text);
  }
});

test("disqualification spelled out only in Gatekeeper reasons still wins over copy", () => {
  const diag = classifySendFailure("Held by the Gatekeeper.", {
    email: "pastor@church.org",
    gatekeeperReasons: [
      "Paragraph 2 jumps in with no connection to the first.",
      'This contact is marked "disqualified". Emailing them again could hurt your sender reputation.',
    ],
  });
  assert.equal(diag.failureCategory, "not_qualified");
  assert.equal(diag.cantBeFixed, true);
});

test("unscored / infrastructure failure needs re-qualification, not deletion", () => {
  for (const text of [
    "Qualification previously failed for infrastructure/research reasons, so this lead needs research and re-qualification — it was not disqualified on evidence.",
    "Prospect has not been qualified yet (minimum required score: 50).",
  ]) {
    const diag = classifySendFailure(text, { email: "pastor@church.org" });
    assert.equal(diag.failureCategory, "not_qualified", text);
    assert.equal(diag.cantBeFixed, false, text);
    assert.match(diag.recommendedAction, /re-qualification/i, text);
  }
});

test("missing email is distinct from invalid, fixable until the hunt runs dry", () => {
  const fixable = classifySendFailure("Prospect has no email address.");
  assert.equal(fixable.failureCategory, "missing_email");
  assert.equal(fixable.cantBeFixed, false);
  assert.match(fixable.recommendedAction, /searches their website/i);

  const gatekeeper = classifySendFailure("Held by Gatekeeper", {
    gatekeeperReasons: ["Recipient email address is missing."],
  });
  assert.equal(gatekeeper.failureCategory, "missing_email");

  const exhausted = classifySendFailure("Missing recipient email address", {
    searchExhausted: true,
  });
  assert.equal(exhausted.failureCategory, "missing_email");
  assert.equal(exhausted.cantBeFixed, true);
  assert.match(exhausted.recommendedAction, /Can't be fixed automatically/);

  // A missing subject is copy, not a missing address.
  const subject = classifySendFailure("Missing email subject line.");
  assert.equal(subject.failureCategory, "protocol_or_copy");
});

test("unverifiable recipient is fixable by a hunt, human-only after exhaustion", () => {
  const fixable = classifySendFailure(
    "Recipient email could not be verified — find a real email on their website or online before approving",
    { email: "info@church.org" },
  );
  assert.equal(fixable.failureCategory, "unverifiable_recipient");
  assert.equal(fixable.cantBeFixed, false);

  const exhausted = classifySendFailure("Recipient email could not be verified (info@church.org)", {
    email: "info@church.org",
    searchExhausted: true,
  });
  assert.equal(exhausted.failureCategory, "unverifiable_recipient");
  assert.equal(exhausted.cantBeFixed, true);
  assert.match(exhausted.recommendedAction, /Can't be fixed automatically/);

  const exhaustedText = classifySendFailure(
    "Could not verify current email; searched website and public web, no valid replacement email exists.",
    { email: "info@church.org" },
  );
  assert.equal(exhaustedText.cantBeFixed, true);

  // An unverified greeting name is copy-fixable, never an unverifiable recipient.
  const greeting = classifySendFailure("Greeting addresses an unverified name; use a safe greeting.", {
    email: "info@church.org",
  });
  assert.equal(greeting.failureCategory, "protocol_or_copy");
});

test("bounced address with an exhausted hunt is can't-be-fixed; without, it is huntable", () => {
  const huntable = classifySendFailure("Email bounced: address not found", {
    email: "old@church.org",
    isBounce: true,
  });
  assert.equal(huntable.failureCategory, "invalid_email");
  assert.equal(huntable.cantBeFixed, false);

  const exhausted = classifySendFailure(
    "old@church.org bounced — searched website (4 pages), sitemap and public web/Facebook; no valid replacement email exists.",
    { email: "old@church.org", isBounce: true },
  );
  assert.equal(exhausted.failureCategory, "invalid_email");
  assert.equal(exhausted.cantBeFixed, true);
});

test("copy placeholder is copy; placeholder address is an address problem", () => {
  assert.equal(
    classifySendFailure("Unresolved placeholder or empty value left in the copy").failureCategory,
    "protocol_or_copy",
  );
  assert.equal(
    classifySendFailure("Needs Contact Verification: synthetic/placeholder email (x@church.org) is blocked from sending.")
      .failureCategory,
    "unverifiable_recipient",
  );
});

test("existing categories are unchanged for copy, Gmail auth, transient and suppressed", () => {
  assert.equal(
    classifySendFailure("Paragraph 2 jumps in with no connection to the first").failureCategory,
    "protocol_or_copy",
  );
  assert.equal(classifySendFailure("invalid_grant: token expired").failureCategory, "gmail_auth");
  assert.equal(classifySendFailure("socket hang up").failureCategory, "transient_send");
  const suppressed = classifySendFailure("Prospect already replied or opted out");
  assert.equal(suppressed.failureCategory, "suppressed_or_replied");
  assert.equal(suppressed.cantBeFixed, true);
});

test("isFailureUnfixable covers human-only rows and spares fixable ones", () => {
  const base = { status: "failed" as const, to_email: "pastor@church.org", gatekeeper_report: null };
  assert.equal(
    isFailureUnfixable({ ...base, error: "Contact is disqualified", last_send_error: "Contact is disqualified" }),
    true,
  );
  assert.equal(
    isFailureUnfixable({
      ...base,
      error: "below the campaign minimum score",
      last_send_error: "Prospect score (20/100) is below the campaign minimum score (50/100).",
    }),
    true,
  );
  assert.equal(
    isFailureUnfixable({
      ...base,
      error: null,
      last_send_error: null,
      gatekeeper_report: {
        failureCategory: "protocol_or_copy",
        failureReason: "Contact is disqualified (score 12/100)",
        recommendedAction: "Auto-repair the email copy/greeting and resend or schedule.",
      } as never,
    }),
    true,
    "legacy copy-labelled disqualified row",
  );
  assert.equal(
    isFailureUnfixable({
      ...base,
      error: "Prospect has not been qualified yet (minimum required score: 50).",
      last_send_error: "Prospect has not been qualified yet (minimum required score: 50).",
    }),
    false,
    "unscored can still be re-qualified",
  );
  assert.equal(
    isFailureUnfixable({ ...base, error: "Prospect has no email address.", last_send_error: "Prospect has no email address." }),
    false,
    "missing email can still be hunted",
  );
  assert.equal(
    isFailureUnfixable({
      ...base,
      error: "Recipient email could not be verified (info@church.org)",
      last_send_error: "Recipient email could not be verified (info@church.org)",
      gatekeeper_report: { cantBeFixed: true, cantBeFixedReason: "hunt exhausted" } as never,
    }),
    true,
  );
  assert.equal(
    isFailureUnfixable({ ...base, error: "Paragraph 2 jumps in", last_send_error: "Paragraph 2 jumps in" }),
    false,
  );
});

test("readFailureDiagnosisFromMessage self-heals legacy mislabels", () => {
  const legacyCopyLabel = readFailureDiagnosisFromMessage(
    {
      status: "failed",
      error: "Contact is disqualified",
      last_send_error: "Contact is disqualified",
      to_email: "pastor@church.org",
      gatekeeper_report: {
        failureCategory: "protocol_or_copy",
        failureReason: "Contact is disqualified (score 12/100)",
        recommendedAction: "Auto-repair the email copy/greeting and resend or schedule.",
      } as never,
    },
    "pastor@church.org",
  );
  assert.equal(legacyCopyLabel.failureCategory, "not_qualified");
  assert.equal(legacyCopyLabel.cantBeFixed, true);
  assert.match(legacyCopyLabel.recommendedAction, /Can't be fixed automatically/);

  const legacyInvalidLabel = readFailureDiagnosisFromMessage(
    {
      status: "failed",
      error: "Recipient email address is missing.",
      last_send_error: "Recipient email address is missing.",
      to_email: null,
      gatekeeper_report: {
        failureCategory: "invalid_email",
        failureReason: "Incorrect or undeliverable email address (unknown address)",
        recommendedAction: "Find a valid email on their website/online, replace it, and resend or schedule.",
      } as never,
    },
    null,
  );
  assert.equal(legacyInvalidLabel.failureCategory, "missing_email");
  assert.equal(legacyInvalidLabel.cantBeFixed, false);

  const storedNewCategory = readFailureDiagnosisFromMessage(
    {
      status: "failed",
      error: null,
      last_send_error: null,
      to_email: "info@church.org",
      gatekeeper_report: {
        failureCategory: "unverifiable_recipient",
        failureReason: "Recipient email could not be verified (info@church.org).",
        recommendedAction: "Add a verified address in Leads.",
        cantBeFixed: true,
        cantBeFixedReason: "Recipient email could not be verified (info@church.org).",
      } as never,
    },
    "info@church.org",
  );
  assert.equal(storedNewCategory.failureCategory, "unverifiable_recipient");
  assert.equal(storedNewCategory.cantBeFixed, true);
});

test("merging a fresh fixable diagnosis clears a stale can't-be-fixed flag", () => {
  for (const [text, category] of [
    ["Paragraph 2 jumps in with no connection to the first", "protocol_or_copy"],
    ["Prospect has no email address.", "missing_email"],
  ] as const) {
    const merged = mergeDiagnosisIntoGatekeeperReport(
      { cantBeFixed: true, cantBeFixedReason: "old dead end", reasons: ["old"] },
      classifySendFailure(text),
    );
    assert.equal(merged.cantBeFixed, undefined, text);
    assert.equal(merged.cantBeFixedReason, undefined, text);
    assert.equal(merged.failureCategory, category, text);
  }
});
