import assert from "node:assert/strict";
import test from "node:test";
import { classifyReplyContext, replySuggestionNeedsContextRegeneration } from "./reply-context";
import { fallbackSuggestedReply } from "./suggested-reply-fallback";
import { classifyReplyFast } from "./gmail-reply-sync";

test("Twin Oaks decline is not_interested, never positive", () => {
  const body = "No interest. We already have a website.";
  assert.equal(classifyReplyContext({ body, classification: "interested" })?.kind, "not_interested");
  assert.equal(classifyReplyFast(body).classification, "not_interested");
  const draft = fallbackSuggestedReply({ body, classification: "interested", senderName: "Godswill" });
  assert.match(draft, /close the loop/);
  assert.match(draft, /won't follow up/);
  assert.doesNotMatch(draft, /homepage concept|glad it caught/i);
});

test("negated interest variants decline; reopenings do not", () => {
  for (const body of ["Not interested, thanks.", "No thanks, we're all set.", "We don't need a new website."]) {
    assert.equal(classifyReplyContext({ body })?.kind, "not_interested", body);
  }
  assert.equal(
    classifyReplyContext({ body: "Not interested in a call, but please send the concept." }),
    null,
  );
  assert.equal(classifyReplyContext({ body: "We already have a website, but what would a refresh cost?" }), null);
  assert.equal(classifyReplyContext({ body: "Yes, I'm interested. Please send it." }), null);
});

test("quoted pitch text does not create a decline; stale pitch regenerates", () => {
  assert.equal(
    classifyReplyContext({ body: "Sounds good, send it.\n\n> If you're not interested, just say so." }),
    null,
  );
  assert.equal(
    replySuggestionNeedsContextRegeneration({
      body: "No interest. We already have a website.",
      classification: "interested",
      draftReply: "Great, I'll send a homepage concept.",
    }),
    true,
  );
});
