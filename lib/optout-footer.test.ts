import assert from "node:assert/strict";
import test from "node:test";
import { OPT_OUT_FOOTER_LINE, buildOutgoingEmailHtml, buildOutgoingEmailText } from "./email-template";

const body = "Hello team,\n\nQuick note.\n\nBest,\nGodswill";

test("opt-out line is delivered with empty custom footer in text and HTML", () => {
  const input = { body, footer: "", includeOptOutFooter: true, senderName: "Godswill Okoi" };
  assert.ok(buildOutgoingEmailText(input).endsWith(OPT_OUT_FOOTER_LINE));
  assert.ok(buildOutgoingEmailHtml(input).includes(OPT_OUT_FOOTER_LINE));
});

test("opt-out line follows a custom footer and is not duplicated", () => {
  const once = buildOutgoingEmailText({ body, footer: "Portfolio: https://example.com", includeOptOutFooter: true });
  assert.equal(once.split(OPT_OUT_FOOTER_LINE).length - 1, 1);
  const existing = buildOutgoingEmailText({ body: `${body}\n\n${OPT_OUT_FOOTER_LINE}`, footer: "", includeOptOutFooter: true });
  assert.equal(existing.split(OPT_OUT_FOOTER_LINE).length - 1, 1);
  const html = buildOutgoingEmailHtml({ body, footer: OPT_OUT_FOOTER_LINE, includeOptOutFooter: true });
  assert.equal(html.split(OPT_OUT_FOOTER_LINE).length - 1, 1);
});

test("opt-out line stays off when setting is off", () => {
  assert.ok(!buildOutgoingEmailText({ body, footer: "", includeOptOutFooter: false }).includes(OPT_OUT_FOOTER_LINE));
  assert.ok(!buildOutgoingEmailHtml({ body, footer: "" }).includes(OPT_OUT_FOOTER_LINE));
});
