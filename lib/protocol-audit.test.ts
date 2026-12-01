/**
 * The permanent red-team suite for the one outreach protocol.
 *
 * Each test below is a real production failure that reached a prospect. They
 * are kept here forever: if any of them starts passing when it should fail
 * (or the clean email starts failing), `npm test` goes red.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  countClosingSalutations,
  enforceSingleCanonicalSignOff,
} from "./outreach-rules";
import { decodeOutboundMime, formatOutboundEmailMime, hasRawMarkdownLink } from "./email-mime";
import { ProtocolViolation, runProtocol, scopeIds, type ProtocolLead } from "./protocol/pipeline";

const SENDER = "Godswill Okoi";

function cleanLead(overrides: Partial<ProtocolLead> = {}): ProtocolLead {
  return {
    id: "lead_grace",
    business: "Grace Church",
    website: "https://gracechurch.org",
    email: "pastor@gracechurch.org",
    contact_name: "Shane",
    contact_name_verified: true,
    contact_name_evidence: {
      sourceUrl: "https://gracechurch.org/about",
      quote: "Shane Miller, Lead Pastor",
    },
    role: "Lead Pastor",
    status: "qualified",
    research: {
      research_status: "verified",
      appreciation_hooks: ["They run a weekly food pantry for local families."],
      verified_site_issues: [
        {
          issue: "Sunday service times sit three clicks deep.",
          proof: "Service times appear only on /about, never on the homepage.",
          severity: "minor",
          source_url: "https://gracechurch.org/about",
        },
      ],
    },
    ...overrides,
  };
}

const CLEAN_BODY = [
  "Hi Shane,",
  "",
  "The weekly food pantry you run for local families is the kind of thing most churches talk about and few actually do.",
  "",
  "I'm a freelance web designer, and the Sunday service times take three clicks to find. I put together a one-page homepage idea that puts them right up top — a free look, no strings.",
  "",
  "Want me to send it over?",
  "",
  "Best,",
  "Godswill Okoi",
].join("\n");

function draft(body: string, lead: ProtocolLead | null = cleanLead(), status = "pending_approval") {
  return runProtocol({
    message: { id: "msg_audit", subject: "a quick homepage idea", body, kind: "initial", status },
    lead,
    senderName: SENDER,
    intent: "draft",
  });
}

function failureText(receipt: ReturnType<typeof runProtocol>): string {
  return receipt.stages
    .filter((stage) => !stage.passed)
    .flatMap((stage) => stage.reasons)
    .join(" | ");
}

/* 1 ------------------------------------------------------------------ */

test("red-team 1: a polluted salutation hard-fails Stage 1 and is auto-patched safely", () => {
  const receipt = draft(
    [
      "Hi Pastor Lewis Directions Adams,",
      "",
      "The weekly food pantry you run for local families is a real gift to the neighbourhood.",
      "",
      "Want me to send a one-page homepage idea over?",
      "",
      "Best,",
      "Godswill Okoi",
    ].join("\n"),
    cleanLead({
      contact_name: "Lewis Adams",
      contact_name_evidence: {
        sourceUrl: "https://gracechurch.org/about",
        quote: "Lewis Adams, Lead Pastor",
      },
    }),
  );

  assert.equal(receipt.passed, false, "a nav word inside the greeting must never pass");
  assert.equal(receipt.stages[0].passed, false);
  assert.match(failureText(receipt), /greeting/i);
  assert.match(receipt.body, /^Hi (?:Pastor )?[A-Z][a-z]+,/, "the receipt carries a safe greeting");
  assert.equal(/directions/i.test(receipt.body), false, "the polluted word is gone from the copy");

  // Re-checking the patched copy clears Stage 1, so the 1-click fix is real.
  const repaired = runProtocol({
    message: { id: "msg_audit", subject: "a quick homepage idea", body: receipt.body, kind: "initial", status: "pending_approval" },
    lead: cleanLead({
      contact_name: "Lewis Adams",
      contact_name_evidence: {
        sourceUrl: "https://gracechurch.org/about",
        quote: "Lewis Adams, Lead Pastor",
      },
    }),
    senderName: SENDER,
  });
  assert.equal(repaired.stages[0].passed, true, failureText(repaired));
});

/* 2 ------------------------------------------------------------------ */

test("red-team 2: a parroted homepage slogan hard-fails Stage 3", () => {
  const receipt = draft(
    [
      "Hi Shane,",
      "",
      "You're a worshipping community of people from different backgrounds. You are welcome here.",
      "",
      "Want me to send a one-page homepage idea over?",
      "",
      "Best,",
      "Godswill Okoi",
    ].join("\n"),
  );

  assert.equal(receipt.passed, false);
  assert.equal(receipt.stages[2].passed, false);
  assert.match(failureText(receipt), /recites their own|slogan/i);
});

/* 3 ------------------------------------------------------------------ */

test("red-team 3: the robotic brochure email hard-fails Stage 3 and stays auto-fixable", () => {
  const receipt = draft(
    [
      "Hi Shane,",
      "",
      "You are a worshipping community of people — from different backgrounds — who care about the neighbourhood.",
      "",
      "When first-time visitors land on the homepage, they have to hunt for the service times.",
      "",
      "Your site could guide visitors straight to a contact point, turning those visits into meaningful conversations.",
      "",
      "Mind if I send a quick mockup over?",
      "",
      "Best,",
      "Godswill Okoi",
    ].join("\n"),
  );

  assert.equal(receipt.passed, false);
  assert.equal(receipt.stages[2].passed, false);
  assert.match(failureText(receipt), /recites their own|visitors land|brochure|contact point/i);
  assert.equal(receipt.fixability, "auto_fixable", "a copy failure is never a dead end");
});

/* 4 ------------------------------------------------------------------ */

test("red-team 4: a raw page title, cliché and Touch-1 call push hard-fail Stage 3", () => {
  const receipt = draft(
    [
      "Hi Shane,",
      "",
      "Your page on processing special category personal data explains the rules clearly.",
      "",
      "That's why it stood out. The service times sit above-the-fold but are easy to miss.",
      "",
      "Worth a brief chat?",
      "",
      "Best,",
      "Godswill Okoi",
    ].join("\n"),
  );

  assert.equal(receipt.passed, false);
  assert.equal(receipt.stages[2].passed, false);
  const text = failureText(receipt);
  assert.match(text, /page title|recites their own/i);
  assert.match(text, /stood out|above-the-fold/i);
  assert.match(text, /call|calendar/i);
});

/* 5 ------------------------------------------------------------------ */

test("red-team 5: a double sign-off hard-fails and reduces to exactly one canonical sign-off", () => {
  const dirty = [
    "Hi Shane,",
    "",
    "The weekly food pantry you run is a real gift to the neighbourhood.",
    "",
    "No pressure.",
    "",
    "Blessings,",
    "",
    "Best,",
    "Godswill Okoi",
  ].join("\n");

  assert.ok(countClosingSalutations(dirty) >= 2, "the raw copy really has stacked closings");
  const receipt = draft(dirty);
  assert.equal(receipt.passed, false);
  assert.match(failureText(receipt), /more than one closing|sign-off/i);

  const cleaned = enforceSingleCanonicalSignOff(dirty, SENDER);
  assert.equal(cleaned.endsWith("Best,\nGodswill Okoi"), true, cleaned);
  assert.equal(countClosingSalutations(cleaned), 1);
  assert.equal(/\bBlessings\b/i.test(cleaned), false);
});

/* 6 ------------------------------------------------------------------ */

test("red-team 6: a raw Markdown link becomes one anchor with no literal brackets", () => {
  const body = [
    "Hi Shane,",
    "",
    "The pantry work is the real story here. Here is the idea: [The School of Prophets](https://theschoolofprophets.site)",
    "",
    "Best,",
    "Godswill Okoi",
  ].join("\n");

  const raw = formatOutboundEmailMime({
    to: "pastor@gracechurch.org",
    from: "godswill@example.com",
    fromName: SENDER,
    subject: "a quick homepage idea",
    body,
    rfcMessageId: "<audit.redteam.6@example.com>",
  });

  assert.equal(hasRawMarkdownLink(raw), false, "literal Markdown must not survive the MIME builder");
  const decoded = decodeOutboundMime(raw);
  assert.match(decoded.html, /<a href="https:\/\/theschoolofprophets\.site"/);
  assert.match(decoded.html, />The School of Prophets<\/a>/);
  assert.equal(/\]\(https?:/i.test(decoded.html), false, "zero raw brackets in the HTML part");
  assert.equal(/\]\(https?:/i.test(decoded.text), false, "zero raw brackets in the text part");
});

/* 7 ------------------------------------------------------------------ */

test("red-team 7: a warm free-look mockup email passes all five stages (false-rejection guard)", () => {
  const receipt = draft(CLEAN_BODY);

  assert.equal(receipt.passed, true, failureText(receipt));
  for (const stage of receipt.stages) {
    assert.equal(stage.passed, true, `stage ${stage.stage}: ${stage.reasons.join("; ")}`);
  }
  assert.equal(/premature/i.test(failureText(receipt)), false, "a free mockup is never a premature CTA");
  assert.match(receipt.body, /free look/i);
  assert.equal(countClosingSalutations(receipt.body), 1);
});

/* 8 ------------------------------------------------------------------ */

test("red-team 8: bulk approve refuses empty ids and the send guard blocks a polluted scheduled row", () => {
  assert.throws(
    () => scopeIds([], "approve"),
    (err: unknown) => err instanceof ProtocolViolation && err.status === 400,
  );
  assert.throws(
    () => scopeIds(undefined, "schedule"),
    (err: unknown) => err instanceof ProtocolViolation && err.status === 400,
  );
  assert.deepEqual(scopeIds(["m1", " m1 ", "m2"], "approve"), ["m1", "m2"]);

  // A row already marked "scheduled" is never trusted: the last-second guard
  // judges the exact copy, even inside an authorized background send.
  const blocked = runProtocol({
    message: {
      id: "msg_scheduled_bad",
      subject: "a quick homepage idea",
      body: [
        "Hi Pastor Lewis Directions Adams,",
        "",
        "That's why it stood out. Worth a brief chat?",
        "",
        "Blessings,",
        "",
        "Best,",
        "Godswill Okoi",
      ].join("\n"),
      kind: "initial",
      status: "scheduled",
    },
    lead: cleanLead(),
    senderName: SENDER,
    intent: "send",
    background: true,
    missionAuthorized: true,
  });
  assert.equal(blocked.passed, false, "a scheduled-but-dirty row must be held");
  assert.equal(blocked.stages[0].passed, false);
  assert.equal(blocked.stages[2].passed, false);

  // The same guard must not block a clean scheduled row.
  const allowed = runProtocol({
    message: {
      id: "msg_scheduled_clean",
      subject: "a quick homepage idea",
      body: CLEAN_BODY,
      kind: "initial",
      status: "scheduled",
    },
    lead: cleanLead(),
    senderName: SENDER,
    intent: "send",
    background: true,
    missionAuthorized: true,
  });
  assert.equal(allowed.passed, true, failureText(allowed));
});

/* 9 ------------------------------------------------------------------ */

test("red-team 9: the gateway exhausts ready providers when Google fails and Cerebras is cooling", async () => {
  const { LLMGateway } = await import("./llm/gateway");
  const { encryptGatewayKey, resetGatewayCachesForTests, seedGatewayCachesForTests } = await import("./llm/store");
  const { clearRouterStateForTests } = await import("./llm/router");
  type Key = import("./llm/types").AdminAiKeyRecord;

  const makeKey = (id: string, provider: Key["provider"], plaintext: string, overrides: Partial<Key> = {}): Key => {
    const { encryptedKey, maskedKey } = encryptGatewayKey(plaintext);
    const now = new Date().toISOString();
    return {
      id,
      provider,
      label: `${provider}-${id}`,
      encryptedKey,
      maskedKey,
      accountId: null,
      baseUrl: null,
      enabled: true,
      models: [
        {
          id:
            provider === "google"
              ? "gemini-2.5-flash"
              : provider === "cerebras"
                ? "llama-3.3-70b"
                : provider === "nvidia"
                  ? "meta/llama-3.3-70b-instruct"
                  : provider === "cloudflare"
                    ? "@cf/meta/llama-3.3-70b-instruct-fp8-fast"
                    : "llama-3.3-70b-versatile",
          displayName: `${provider} default`,
          enabled: true,
          seats: ["smart", "balanced", "fast"] as Key["models"][number]["seats"],
          capabilities: { json: true, tools: true, vision: false, reasoning: false },
        },
      ],
      rpmLimit: 15,
      rpdLimit: 1500,
      healthStatus: "healthy",
      cooldownUntil: null,
      cooldownStep: 0,
      lastError: null,
      lastCheckedAt: now,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
  };

  const prevFetch = globalThis.fetch;
  const hits: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("generativelanguage.googleapis.com")) {
      hits.push("google");
      return new Response(JSON.stringify({ error: { message: "API key not valid", code: 400 } }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("cerebras")) {
      hits.push("cerebras");
      return new Response(JSON.stringify({ error: { message: "Rate limit exceeded" } }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("nvidia")) hits.push("nvidia");
    else if (url.includes("cloudflare")) hits.push("cloudflare");
    else hits.push("groq");
    return new Response(JSON.stringify({ choices: [{ message: { content: "Failover succeeded cleanly" } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();
    const now = new Date().toISOString();
    seedGatewayCachesForTests({
      adminSettings: {
        id: "default",
        masterMode: "auto",
        strategy: "balanced",
        fallbackChain: [],
        updatedAt: now,
      },
      adminKeys: [
        makeKey("adm_google_fail", "google", "AIzaFailoverTest"),
        makeKey("adm_cerebras_cooling", "cerebras", "csk_Cooling", {
          healthStatus: "cooldown",
          cooldownUntil: new Date(Date.now() + 5 * 60_000).toISOString(),
        }),
        makeKey("adm_nvidia_ready", "nvidia", "nvapi_Ready"),
        makeKey("adm_groq_ready", "groq", "gsk_Ready"),
        makeKey("adm_cloudflare_ready", "cloudflare", "cf_Ready"),
      ],
      userSettings: {
        "failover-owner": {
          ownerId: "failover-owner",
          mode: "system_auto",
          fallbackToSystemAuto: false,
          updatedAt: now,
        },
      },
      userKeys: { "failover-owner": [] },
    });

    const result = await LLMGateway.complete({
      ownerId: "failover-owner",
      taskType: "fast",
      feature: "protocol_audit_failover",
      messages: [{ role: "user", content: "Ping" }],
    });

    assert.ok(
      ["nvidia", "groq", "cloudflare"].includes(result.receipt.actualProvider),
      `unexpected provider ${result.receipt.actualProvider}`,
    );
    assert.notEqual(result.receipt.actualProvider, "google");
    assert.notEqual(result.receipt.actualProvider, "cerebras");
    assert.ok(hits.length > 0, "a ready provider must actually be attempted");
    assert.equal(hits.includes("cerebras"), false, "the cooling Cerebras key must never be called");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});
