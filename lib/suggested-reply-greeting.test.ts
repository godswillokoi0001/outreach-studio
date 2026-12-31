import assert from "node:assert/strict";
import test from "node:test";
import {
  fallbackSuggestedReply,
  sanitizeSuggestedReply,
  suggestedReplyNeedsRegeneration,
} from "./suggested-reply-fallback";

test("unverified fragment He and provenance label never enter suggestion", () => {
  const draft = fallbackSuggestedReply({
    classification: "interested",
    body: "Sounds interesting.",
    business: "Verified Google listing",
    contactName: "He",
    contactNameVerified: false,
    senderName: "Godswill",
  });
  assert.doesNotMatch(draft, /^Hi He,/);
  assert.doesNotMatch(draft, /Verified Google listing|glad it caught your eye/i);
  assert.match(draft, /^Thanks for replying\./);
});

test("even a plausible name is omitted unless verified; verified name may greet", () => {
  assert.doesNotMatch(
    fallbackSuggestedReply({ classification: "interested", contactName: "Mark", senderName: "Godswill" }),
    /Hi Mark/,
  );
  assert.match(
    fallbackSuggestedReply({
      classification: "interested",
      contactName: "Pastor Mark",
      contactNameVerified: true,
      senderName: "Godswill",
    }),
    /^Hi Mark,/,
  );
  assert.doesNotMatch(
    fallbackSuggestedReply({
      classification: "interested",
      contactName: "He",
      contactNameVerified: true,
      senderName: "Godswill",
    }),
    /Hi He/,
  );
});

test("AI/stored bad draft is sanitized and marked stale", () => {
  const bad =
    "Hi He,\n\nThank you for getting back to me — I'm glad it caught your eye. Would it help if I put together a quick homepage concept for Verified Google listing so you can see what I have in mind?\n\nBest,\nGodswill";
  const input = { business: "Verified Google listing", contactName: "He", contactNameVerified: false };
  const clean = sanitizeSuggestedReply(bad, input);
  assert.doesNotMatch(clean, /Hi He|Verified Google listing/);
  assert.match(clean, /^Thank you/);
  assert.equal(suggestedReplyNeedsRegeneration(bad, input), true);
});

test("question and decline contexts stay natural, no generic pitch", () => {
  const question = fallbackSuggestedReply({
    classification: "interested",
    body: "What exactly would you change?",
    business: "Verified Google listing",
    contactName: "She",
    senderName: "Godswill",
  });
  assert.match(question, /answer that properly/);
  assert.doesNotMatch(question, /Hi She|homepage concept|Verified Google/);
  const decline = fallbackSuggestedReply({
    classification: "interested",
    body: "No interest. We already have a website.",
    contactName: "He",
    senderName: "Godswill",
  });
  assert.match(decline, /close the loop/);
  assert.doesNotMatch(decline, /^Hi|homepage/);
});
