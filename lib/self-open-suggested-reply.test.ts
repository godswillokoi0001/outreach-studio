import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  decideOpen,
  hashSenderIp,
  hashUserAgent,
  IMMEDIATE_OPEN_GRACE_MS,
  isDuplicateOpen,
  OPEN_DEDUPE_WINDOW_MS,
} from "./tracking-guard";
import { fallbackSuggestedReply } from "./suggested-reply-fallback";
import { stripTrackingPixels, formatEmailHtml } from "./email-format";

const headers = { get: () => null };
const oldSent = new Date(Date.now() - 60 * 60_000).toISOString();
const ownerUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0";
const ownerIpHash = hashSenderIp("203.0.113.50")!;
const ownerUaHash = hashUserAgent(ownerUa)!;

test("owner opening sent email does not count: session, app referer, IP+UA fingerprint, grace", () => {
  assert.equal(IMMEDIATE_OPEN_GRACE_MS, 5 * 60_000);
  // Authenticated Knowrevo preview (session cookie for the owner).
  assert.equal(
    decideOpen({
      cookieNames: ["sb-proj-auth-token"],
      cookieOwnerId: "owner-1",
      ownerId: "owner-1",
      headers,
      userAgent: ownerUa,
      sentAt: oldSent,
    }).reason,
    "sender_session",
  );
  // In-app preview referer.
  assert.equal(
    decideOpen({
      cookieNames: [],
      headers: { get: (n: string) => (n === "referer" ? "https://www.knowrevo.site/sent" : null) },
      userAgent: ownerUa,
      sentAt: oldSent,
    }).reason,
    "app_referer",
  );
  // Direct hit from owner's exact browser fingerprint (IP + user-agent).
  assert.equal(
    decideOpen({
      cookieNames: [],
      headers,
      userAgent: ownerUa,
      sentAt: oldSent,
      ownerFingerprints: [{ ipHash: ownerIpHash, uaHash: ownerUaHash, expiresAt: Date.now() + 1000 }],
      requestIpHash: ownerIpHash,
      requestUaHash: ownerUaHash,
    }).reason,
    "owner_fingerprint",
  );
  // Owner self-check soon after sending (even via Gmail image proxy).
  assert.equal(
    decideOpen({
      cookieNames: [],
      headers,
      userAgent: "Mozilla/5.0 (compatible; GoogleImageProxy)",
      sentAt: new Date(Date.now() - 2 * 60_000).toISOString(),
    }).reason,
    "too_soon",
  );
  // In-app rendering strips the pixel so preview never fires it.
  const html = '<p>Hi</p><img src="https://www.knowrevo.site/api/track/open/abc" width="1" height="1" />';
  assert.doesNotMatch(stripTrackingPixels(html), /api\/track\/open/);
  assert.doesNotMatch(formatEmailHtml(html), /api\/track\/open/);
});

test("real prospect open after grace still records; different fingerprint is not blocked", () => {
  assert.equal(
    decideOpen({
      cookieNames: [],
      headers,
      userAgent: "Mozilla/5.0 (compatible; GoogleImageProxy)",
      sentAt: oldSent,
      ownerFingerprints: [{ ipHash: ownerIpHash, uaHash: ownerUaHash, expiresAt: Date.now() + 1000 }],
      requestIpHash: hashSenderIp("198.51.100.9"),
      requestUaHash: hashUserAgent("Mozilla/5.0 (compatible; GoogleImageProxy)"),
    }).record,
    true,
  );
  // Same IP but a different browser UA is not the owner fingerprint; it is
  // still caught by same-IP only when that IP is a known sender IP.
  const other = decideOpen({
    cookieNames: [],
    headers,
    userAgent: "Mozilla/5.0 (iPhone) Safari/605",
    sentAt: oldSent,
    ownerFingerprints: [{ ipHash: ownerIpHash, uaHash: ownerUaHash, expiresAt: Date.now() + 1000 }],
    requestIpHash: ownerIpHash,
    requestUaHash: hashUserAgent("Mozilla/5.0 (iPhone) Safari/605"),
  });
  assert.equal(other.record, true);
});

test("open dedupe: same client inside 30 minutes is one open", () => {
  const now = Date.now();
  assert.equal(OPEN_DEDUPE_WINDOW_MS, 30 * 60_000);
  assert.equal(
    isDuplicateOpen({
      lastOpenedAt: new Date(now - 5 * 60_000).toISOString(),
      lastUserAgent: "GoogleImageProxy",
      userAgent: "GoogleImageProxy",
      now,
    }),
    true,
  );
  assert.equal(
    isDuplicateOpen({
      lastOpenedAt: new Date(now - 31 * 60_000).toISOString(),
      lastUserAgent: "GoogleImageProxy",
      userAgent: "GoogleImageProxy",
      now,
    }),
    false,
  );
  assert.equal(
    isDuplicateOpen({
      lastOpenedAt: new Date(now - 5 * 60_000).toISOString(),
      lastUserAgent: "Outlook",
      userAgent: "GoogleImageProxy",
      now,
    }),
    false,
  );
  assert.equal(isDuplicateOpen({ lastOpenedAt: null, userAgent: "x", now }), false);
});

test("fallback suggested reply exists for every class and fabricates no price", () => {
  for (const classification of [
    "interested",
    "more_info",
    "pricing",
    "objection",
    "not_interested",
    "referral",
    "out_of_office",
    "unsubscribe",
    "other",
  ]) {
    const text = fallbackSuggestedReply({
      classification,
      business: "Grace Fellowship",
      contactName: "Pastor Mark",
      contactNameVerified: true,
      senderName: "Godswill",
    });
    assert.ok(text.trim().length > 40, classification);
    assert.match(text, /Hi Mark,/);
    assert.doesNotMatch(text, /\$\d|£\d|₦\d/);
    assert.doesNotMatch(text, /\{\{/);
  }
  assert.match(
    fallbackSuggestedReply({ classification: "unsubscribe" }),
    /removed you from our list/i,
  );
  assert.match(
    fallbackSuggestedReply({ classification: "pricing", business: "Grace Fellowship" }),
    /Grace Fellowship/,
  );
});

test("sync + backfill + UI wiring: suggestion generated, persisted, shown, editable", () => {
  const sync = readFileSync(new URL("./gmail-reply-sync.ts", import.meta.url), "utf8");
  assert.doesNotMatch(sync, /draft_reply:\s*null/);
  assert.match(sync, /generateSuggestedReply/);
  assert.match(sync, /draft_reply: generated\.suggestedReply/);

  const route = readFileSync(
    new URL("../app/api/conversations/suggested-reply/route.ts", import.meta.url),
    "utf8",
  );
  assert.match(route, /verifyRequest/);
  assert.match(route, /eq\("owner_id", user\.ownerId\)/);
  assert.match(route, /draft_reply: generated\.suggestedReply/);

  const page = readFileSync(new URL("../app/conversations/page.tsx", import.meta.url), "utf8");
  assert.match(page, /Generate suggested reply/);
  assert.match(page, /Regenerate suggestion/);
  assert.match(page, /\/api\/conversations\/suggested-reply/);
  assert.match(page, /Use suggested reply/);
  assert.match(page, /Send reply/);
});
