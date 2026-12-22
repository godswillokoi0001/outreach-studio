import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { classifyReplyContext, replySuggestionNeedsContextRegeneration } from "./reply-context";
import { reviewTabCounts, reviewTabForRow } from "./review-queue";

test("thenaz-style automatic reply stored as objection needs regeneration", () => {
  const input = {
    subject: "Out of office",
    body: "Thank you for your email. I am currently out of the office and will respond when I return.",
    classification: "objection",
    draftReply: "Hello, Thank you for being honest with me — can I ask what the main concern is?",
  };
  assert.equal(classifyReplyContext(input)?.kind, "out_of_office");
  assert.equal(replySuggestionNeedsContextRegeneration(input), true);
  // Already-correct stored OOO wait suggestion does not loop.
  assert.equal(replySuggestionNeedsContextRegeneration({
    ...input,
    classification: "out_of_office",
    draftReply: "Hello, [Wait — do not send this yet. Follow up once they are back.]",
  }), false);
  const page = readFileSync(new URL("../app/conversations/page.tsx", import.meta.url), "utf8");
  assert.match(page, /replySuggestionNeedsContextRegeneration/);
  assert.match(page, /stored_classification/);
  assert.match(page, /classification: context\?\.kind \?\? r\.classification/);
});

test("review tabs partition every status: counts sum to All, nothing hidden", () => {
  const email = "a@church.org";
  const rows = [
    { status: "pending_approval", gatekeeper_status: "passed", lead_email: email },
    { status: "draft", gatekeeper_status: null, lead_email: email },
    { status: "approved", gatekeeper_status: "passed", lead_email: email },
    { status: "approved", gatekeeper_status: "held", lead_email: email },
    { status: "pending_approval", gatekeeper_status: "blocked", lead_email: null },
    { status: "scheduled", gatekeeper_status: "passed", lead_email: email },
    { status: "sending", gatekeeper_status: "passed", lead_email: email },
    { status: "blocked_auth", gatekeeper_status: "passed", lead_email: email },
    { status: "sent", gatekeeper_status: "passed", lead_email: email, gmail_id: "g1", sent_at: "2026-12-22T15:00:00Z" },
    { status: "sent", gatekeeper_status: "passed", lead_email: email, gmail_id: null, sent_at: null },
    { status: "failed", gatekeeper_status: "passed", lead_email: email },
    { status: "bounced", gatekeeper_status: "passed", lead_email: email },
    { status: "cancelled", gatekeeper_status: "passed", lead_email: email },
    { status: "skipped", gatekeeper_status: "passed", lead_email: email },
    { status: "send_unknown", gatekeeper_status: "passed", lead_email: email },
    { status: "pending_approval", gatekeeper_status: "not_checked", lead_email: null },
    { status: "weird_legacy", gatekeeper_status: null, lead_email: email },
  ];
  const counts = reviewTabCounts(rows);
  assert.equal(counts.all, 17);
  assert.equal(
    counts.pending + counts.approved + counts.held + counts.scheduled +
      counts.sent + counts.rejected + counts.missingEmail,
    counts.all,
  );
  assert.equal(counts.pending, 2); // pending + draft
  assert.equal(counts.held, 2); // approved-held + blocked-missing
  assert.equal(counts.scheduled, 3); // scheduled + sending + blocked_auth
  assert.equal(counts.sent, 1);
  assert.equal(counts.missingEmail, 1);
  assert.equal(reviewTabForRow(rows[9]), "cancelled,failed,bounced");
  const page = readFileSync(new URL("../app/review/page.tsx", import.meta.url), "utf8");
  assert.match(page, /reviewTabCounts\(inCampaign\)/);
  assert.match(page, /reviewTabForRow\(m\) === tab/);
});

test("follow-up actions wrap instead of clipping Stop (desktop + mobile)", () => {
  const css = readFileSync(new URL("../app/redesign.css", import.meta.url), "utf8");
  const mobile = readFileSync(new URL("../app/mobile-final.css", import.meta.url), "utf8");
  const page = readFileSync(new URL("../app/followups/page.tsx", import.meta.url), "utf8");
  assert.match(page, /followups-actions-cell/);
  assert.doesNotMatch(page, /whiteSpace: "nowrap"[^}]*row-actions/s);
  assert.match(css, /td\.followups-actions-cell \{[^}]*overflow: visible/);
  assert.match(css, /\.followups-table \.row-actions \{[^}]*flex-wrap: wrap/);
  assert.match(mobile, /td\.followups-actions-cell \{[^}]*overflow: visible !important/);
});
