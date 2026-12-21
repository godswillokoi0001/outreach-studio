import assert from "node:assert/strict";
import test from "node:test";
import {
  assessSenderIdentity,
  describeEffectiveSender,
  fetchSendAsAliases,
  parseSendAsList,
  resolveSenderForSend,
  type SendAsAlias,
} from "./gmail-sender";

const CONNECTED = "censusokoi515@gmail.com";
const HELLO = "hello@godswillokoi.site";

const ALIASES: SendAsAlias[] = [
  {
    email: CONNECTED,
    displayName: "Fredaline",
    isPrimary: true,
    isDefault: true,
    verificationStatus: "accepted",
  },
  {
    email: HELLO,
    displayName: "Godswill Okoi",
    isPrimary: false,
    isDefault: false,
    verificationStatus: "accepted",
  },
  {
    email: "pending@godswillokoi.site",
    displayName: "",
    isPrimary: false,
    isDefault: false,
    verificationStatus: "pending",
  },
];

test("empty configured sender means the connected account", () => {
  for (const configured of ["", "  ", null, undefined]) {
    const result = assessSenderIdentity({ configured, connectedEmail: CONNECTED, aliases: null });
    assert.equal(result.state, "primary");
    assert.equal(result.ok, true);
    assert.equal(result.effectiveFrom, CONNECTED);
  }
});

test("configured sender equal to the connected account is primary, case-insensitively", () => {
  const result = assessSenderIdentity({
    configured: "  CensusOkoi515@Gmail.com ",
    connectedEmail: CONNECTED,
    aliases: null,
  });
  assert.equal(result.state, "primary");
  assert.equal(result.ok, true);
  assert.equal(result.effectiveFrom, CONNECTED);
});

test("a verified send-as alias may send, case-insensitively", () => {
  const result = assessSenderIdentity({
    configured: "Hello@GodswillOkoi.site",
    connectedEmail: CONNECTED,
    aliases: ALIASES,
  });
  assert.equal(result.state, "verified_alias");
  assert.equal(result.ok, true);
  assert.equal(result.effectiveFrom, HELLO);
});

test("the primary alias is recognised even when the connected email is unknown", () => {
  const result = assessSenderIdentity({ configured: CONNECTED, connectedEmail: "", aliases: ALIASES });
  assert.equal(result.state, "primary");
  assert.equal(result.ok, true);
  assert.equal(result.effectiveFrom, CONNECTED);
  assert.equal(result.connectedEmail, CONNECTED);
});

test("a pending alias is not ok and names the verification step", () => {
  const result = assessSenderIdentity({
    configured: "pending@godswillokoi.site",
    connectedEmail: CONNECTED,
    aliases: ALIASES,
  });
  assert.equal(result.state, "pending_alias");
  assert.equal(result.ok, false);
  // Gmail would substitute the connected account; never claim the alias.
  assert.equal(result.effectiveFrom, CONNECTED);
  assert.match(result.message, /Sender not verified yet/);
  assert.match(result.message, /verification email/);
  assert.match(result.message, /Nothing was sent/);
});

test("an address that is not an alias is refused with both fix paths", () => {
  const result = assessSenderIdentity({
    configured: "other@example.com",
    connectedEmail: CONNECTED,
    aliases: ALIASES,
  });
  assert.equal(result.state, "not_an_alias");
  assert.equal(result.ok, false);
  assert.equal(result.effectiveFrom, CONNECTED);
  assert.match(result.message, /Sender not verified/);
  assert.match(result.message, /Send mail as/);
  assert.match(result.message, /reconnect Google/);
  assert.match(result.message, /Google Workspace mailbox/);
});

test("a failed alias check is unknown and never ok", () => {
  const result = assessSenderIdentity({ configured: HELLO, connectedEmail: CONNECTED, aliases: null });
  assert.equal(result.state, "unknown");
  assert.equal(result.ok, false);
  assert.equal(result.effectiveFrom, CONNECTED);
  assert.match(result.message, /could not check/);
  assert.match(result.message, /nothing was sent/);
});

test("an invalid configured address is refused", () => {
  const result = assessSenderIdentity({ configured: "not-an-email", connectedEmail: CONNECTED, aliases: ALIASES });
  assert.equal(result.ok, false);
  assert.equal(result.effectiveFrom, CONNECTED);
});

test("parseSendAsList maps Gmail's payload and drops junk rows", () => {
  const parsed = parseSendAsList({
    sendAs: [
      {
        sendAsEmail: CONNECTED,
        displayName: "Fredaline",
        isPrimary: true,
        isDefault: true,
        verificationStatus: "accepted",
      },
      { sendAsEmail: HELLO, verificationStatus: "PENDING" },
      { sendAsEmail: "not-an-email" },
      { displayName: "no address" },
      "junk",
    ],
  });
  assert.deepEqual(parsed, [
    {
      email: CONNECTED,
      displayName: "Fredaline",
      isPrimary: true,
      isDefault: true,
      verificationStatus: "accepted",
    },
    {
      email: HELLO,
      displayName: "",
      isPrimary: false,
      isDefault: false,
      verificationStatus: "pending",
    },
  ]);
});

test("parseSendAsList returns null for unrecognisable payloads", () => {
  assert.equal(parseSendAsList(null), null);
  assert.equal(parseSendAsList({}), null);
  assert.equal(parseSendAsList({ sendAs: "nope" }), null);
  assert.deepEqual(parseSendAsList({ sendAs: [] }), []);
});

function fakeFetch(handler: (url: string) => { ok: boolean; status: number; body: unknown }) {
  const calls: string[] = [];
  const fetchFn = (async (url: unknown) => {
    calls.push(String(url));
    const { ok, status, body } = handler(String(url));
    return { ok, status, text: async () => JSON.stringify(body) } as Response;
  }) as typeof fetch;
  return { fetchFn, calls };
}

test("resolveSenderForSend makes no Gmail call for empty or connected senders", async () => {
  const { fetchFn, calls } = fakeFetch(() => {
    throw new Error("must not be called");
  });
  const empty = await resolveSenderForSend({
    configured: "",
    connectedEmail: CONNECTED,
    accessToken: "tok",
    fetchFn,
  });
  assert.equal(empty.ok, true);
  assert.equal(empty.effectiveFrom, CONNECTED);
  const same = await resolveSenderForSend({
    configured: CONNECTED.toUpperCase(),
    connectedEmail: CONNECTED,
    accessToken: "tok",
    fetchFn,
  });
  assert.equal(same.ok, true);
  assert.deepEqual(calls, []);
});

test("resolveSenderForSend verifies an alias against Gmail's list", async () => {
  const { fetchFn, calls } = fakeFetch(() => ({
    ok: true,
    status: 200,
    body: {
      sendAs: [
        { sendAsEmail: CONNECTED, isPrimary: true, verificationStatus: "accepted" },
        { sendAsEmail: HELLO, verificationStatus: "accepted" },
      ],
    },
  }));
  const result = await resolveSenderForSend({
    configured: HELLO,
    connectedEmail: CONNECTED,
    accessToken: "tok",
    fetchFn,
  });
  assert.equal(result.state, "verified_alias");
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/settings\/sendAs$/);
});

test("resolveSenderForSend refuses when the alias check fails", async () => {
  const httpFail = fakeFetch(() => ({
    ok: false,
    status: 403,
    body: { error: { message: "Insufficient Permission" } },
  }));
  const refused = await resolveSenderForSend({
    configured: HELLO,
    connectedEmail: CONNECTED,
    accessToken: "tok",
    fetchFn: httpFail.fetchFn,
  });
  assert.equal(refused.state, "unknown");
  assert.equal(refused.ok, false);

  const thrown = (async () => {
    throw new Error("network down");
  }) as unknown as typeof fetch;
  const refusedToo = await resolveSenderForSend({
    configured: HELLO,
    connectedEmail: CONNECTED,
    accessToken: "tok",
    fetchFn: thrown,
  });
  assert.equal(refusedToo.state, "unknown");
  assert.equal(refusedToo.ok, false);
});

test("fetchSendAsAliases reports the Gmail error detail without throwing", async () => {
  const { fetchFn } = fakeFetch(() => ({
    ok: false,
    status: 401,
    body: { error: { message: "Invalid Credentials" } },
  }));
  const result = await fetchSendAsAliases({ accessToken: "tok", fetchFn });
  assert.equal(result.aliases, null);
  assert.equal(result.error, "Invalid Credentials");
});

test("describeEffectiveSender names connected vs alias and blocks unverified", () => {
  const primary = describeEffectiveSender(
    assessSenderIdentity({ configured: "", connectedEmail: HELLO, aliases: null }),
  );
  assert.deepEqual(primary, {
    connectedEmail: HELLO,
    effectiveFrom: HELLO,
    effectiveKind: "connected account",
    warning: null,
  });

  const alias = describeEffectiveSender(
    assessSenderIdentity({ configured: HELLO, connectedEmail: CONNECTED, aliases: ALIASES }),
  );
  assert.equal(alias.connectedEmail, CONNECTED);
  assert.equal(alias.effectiveFrom, HELLO);
  assert.equal(alias.effectiveKind, "verified alias");
  assert.equal(alias.warning, null);

  const blocked = describeEffectiveSender(
    assessSenderIdentity({ configured: "other@example.com", connectedEmail: CONNECTED, aliases: ALIASES }),
  );
  assert.equal(blocked.connectedEmail, CONNECTED);
  // Blocked never claims the connected account as the effective sender.
  assert.equal(blocked.effectiveFrom, "");
  assert.equal(blocked.effectiveKind, "blocked");
  assert.match(blocked.warning ?? "", /Sender not verified/);
});
