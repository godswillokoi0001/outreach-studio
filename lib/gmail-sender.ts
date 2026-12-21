/**
 * Sender-identity verification against Gmail's "Send mail as" aliases.
 *
 * Gmail only honours a From address that is either the connected account
 * itself or a *verified* send-as alias on that account
 * (`users.settings.sendAs.list`, readable with the gmail.readonly scope this
 * app already requests). Any other From is silently rewritten by Gmail to
 * the connected account, so an app that claims "sent from hello@…" would be
 * lying. Every send path therefore assesses the configured sender here
 * first and refuses/parks instead of sending under the wrong identity.
 *
 * Pure assessment + a fetch-injectable resolver so tests never touch Gmail.
 */

export type SenderIdentityState =
  | "primary" // configured is empty, the connected account, or its primary alias
  | "verified_alias" // a send-as alias Gmail has accepted
  | "pending_alias" // alias added but verification not completed
  | "not_an_alias" // not on the connected account at all
  | "unknown"; // the alias list could not be checked

export interface SendAsAlias {
  email: string;
  displayName: string;
  isPrimary: boolean;
  isDefault: boolean;
  /** Gmail's verificationStatus verbatim ("accepted" | "pending" | ""). */
  verificationStatus: string;
}

export interface SenderAssessment {
  state: SenderIdentityState;
  /** True only when Gmail will really send from `effectiveFrom`. */
  ok: boolean;
  /** Settings sender_email as configured (trimmed, "" when unset). */
  configured: string;
  /** The connected Gmail account address ("" when not known). */
  connectedEmail: string;
  /**
   * The address mail would actually leave from. When `ok` is false this is
   * the connected account Gmail would silently substitute — never the
   * unverified configured address.
   */
  effectiveFrom: string;
  /** Plain-English explanation with the exact next step. */
  message: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function sameEmail(a: string, b: string): boolean {
  return a !== "" && b !== "" && a.toLowerCase() === b.toLowerCase();
}

/** The two ways to make an address sendable, in plain English. */
function fixSteps(configured: string, connectedEmail: string): string {
  const account = connectedEmail || "the connected Gmail account";
  return (
    `To send from ${configured}, either add it as a verified alias on ${account}: ` +
    `in Gmail open Settings → See all settings → Accounts and Import → "Send mail as" → ` +
    `"Add another email address", then complete the verification email Gmail sends to ${configured}; ` +
    `or, if ${configured} is its own Google Workspace mailbox, reconnect Google in ` +
    `Knowrevo Settings → Integrations while signed in as ${configured}.`
  );
}

/**
 * Parse a `users.settings.sendAs.list` response body. Returns null when the
 * payload is not a recognisable sendAs list, so callers can tell "checked,
 * no aliases" apart from "could not check".
 */
export function parseSendAsList(payload: unknown): SendAsAlias[] | null {
  if (!payload || typeof payload !== "object") return null;
  const list = (payload as { sendAs?: unknown }).sendAs;
  if (!Array.isArray(list)) return null;
  const aliases: SendAsAlias[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const email = clean(row.sendAsEmail);
    if (!EMAIL_RE.test(email)) continue;
    aliases.push({
      email,
      displayName: clean(row.displayName),
      isPrimary: row.isPrimary === true,
      isDefault: row.isDefault === true,
      verificationStatus: clean(row.verificationStatus).toLowerCase(),
    });
  }
  return aliases;
}

/**
 * Assess the configured sender against the connected account and its
 * send-as aliases. Pass `aliases: null` when the list could not be fetched:
 * a configured address that is not the connected account then assesses as
 * `unknown` and not ok — unverified is never treated as verified.
 */
export function assessSenderIdentity(input: {
  configured?: string | null;
  connectedEmail?: string | null;
  aliases: SendAsAlias[] | null;
}): SenderAssessment {
  const configured = clean(input.configured);
  const aliases = input.aliases;
  const primaryAlias = aliases?.find((alias) => alias.isPrimary) ?? null;
  const connectedEmail = clean(input.connectedEmail) || primaryAlias?.email || "";

  if (!configured) {
    if (connectedEmail) {
      return {
        state: "primary",
        ok: true,
        configured,
        connectedEmail,
        effectiveFrom: connectedEmail,
        message: `Mail sends from the connected Gmail account, ${connectedEmail}.`,
      };
    }
    return {
      state: "unknown",
      ok: false,
      configured,
      connectedEmail,
      effectiveFrom: "",
      message:
        "No sending address is set and no Gmail account is connected, so nothing can be sent. " +
        "Connect Google in Settings → Integrations first.",
    };
  }

  if (!EMAIL_RE.test(configured)) {
    return {
      state: "not_an_alias",
      ok: false,
      configured,
      connectedEmail,
      effectiveFrom: connectedEmail,
      message:
        `The sending address "${configured}" in Settings is not a valid email address, so nothing was sent. ` +
        `Fix it in Settings → Sender identity, or clear it to send from ${connectedEmail || "the connected Gmail account"}.`,
    };
  }

  if (sameEmail(configured, connectedEmail)) {
    return {
      state: "primary",
      ok: true,
      configured,
      connectedEmail,
      effectiveFrom: connectedEmail,
      message: `Mail sends from ${connectedEmail}, the connected Gmail account.`,
    };
  }

  if (aliases === null) {
    return {
      state: "unknown",
      ok: false,
      configured,
      connectedEmail,
      effectiveFrom: connectedEmail,
      message:
        `Sender not verified: Knowrevo could not check whether ${configured} is a verified ` +
        `"Send mail as" alias on ${connectedEmail || "the connected Gmail account"}, so nothing was sent ` +
        `rather than risk it leaving from the wrong address. Check the Google connection in ` +
        `Settings → Integrations, then try again. ${fixSteps(configured, connectedEmail)}`,
    };
  }

  const alias = aliases.find((entry) => sameEmail(entry.email, configured));
  if (alias?.isPrimary) {
    return {
      state: "primary",
      ok: true,
      configured,
      connectedEmail: connectedEmail || alias.email,
      effectiveFrom: alias.email,
      message: `Mail sends from ${alias.email}, the connected Gmail account.`,
    };
  }
  if (alias && alias.verificationStatus === "accepted") {
    return {
      state: "verified_alias",
      ok: true,
      configured,
      connectedEmail,
      effectiveFrom: alias.email,
      message:
        `Mail sends from ${alias.email}, a verified "Send mail as" alias on ` +
        `${connectedEmail || "the connected Gmail account"}.`,
    };
  }
  if (alias && alias.verificationStatus === "pending") {
    return {
      state: "pending_alias",
      ok: false,
      configured,
      connectedEmail,
      effectiveFrom: connectedEmail,
      message:
        `Sender not verified yet: ${configured} has been added as a "Send mail as" alias on ` +
        `${connectedEmail || "the connected Gmail account"} but its verification is still pending, ` +
        `so Gmail would send as ${connectedEmail || "the connected account"} instead. Nothing was sent. ` +
        `Open the verification email Gmail sent to ${configured} and click its confirmation link ` +
        `(or enter the code in Gmail Settings → See all settings → Accounts and Import → "Send mail as"), ` +
        `then try again.`,
    };
  }
  if (alias) {
    return {
      state: "unknown",
      ok: false,
      configured,
      connectedEmail,
      effectiveFrom: connectedEmail,
      message:
        `Sender not verified: Gmail lists ${configured} on ${connectedEmail || "the connected Gmail account"} ` +
        `with verification status "${alias.verificationStatus || "unknown"}", which is not "accepted", ` +
        `so nothing was sent. ${fixSteps(configured, connectedEmail)}`,
    };
  }
  return {
    state: "not_an_alias",
    ok: false,
    configured,
    connectedEmail,
    effectiveFrom: connectedEmail,
    message:
      `Sender not verified: ${configured} is not the connected Gmail account` +
      `${connectedEmail ? ` (${connectedEmail})` : ""} and is not a verified "Send mail as" alias on it, ` +
      `so Gmail would send as ${connectedEmail || "the connected account"} instead. Nothing was sent. ` +
      fixSteps(configured, connectedEmail),
  };
}

export interface EffectiveSenderSummary {
  /** Connected Google account address ("" when unknown). */
  connectedEmail: string;
  /**
   * Address mail really leaves from, or "" when sending is blocked. A
   * blocked sender never reports the connected account as "effective":
   * Knowrevo refuses the send rather than substituting identities.
   */
  effectiveFrom: string;
  /** "connected account" | "verified alias" | "blocked" */
  effectiveKind: "connected account" | "verified alias" | "blocked";
  /** Warning to show when the configured sender cannot send, else null. */
  warning: string | null;
}

/** Display summary for Integrations / sidebar / Settings. */
export function describeEffectiveSender(
  assessment: SenderAssessment,
  connectedFallback?: string | null,
): EffectiveSenderSummary {
  const connectedEmail = assessment.connectedEmail || clean(connectedFallback);
  if (assessment.ok && assessment.effectiveFrom) {
    return {
      connectedEmail,
      effectiveFrom: assessment.effectiveFrom,
      effectiveKind: assessment.state === "verified_alias" ? "verified alias" : "connected account",
      warning: null,
    };
  }
  return {
    connectedEmail,
    effectiveFrom: "",
    effectiveKind: "blocked",
    warning: assessment.message,
  };
}

export interface SendAsFetchResult {
  aliases: SendAsAlias[] | null;
  /** Why the list could not be read, when aliases is null. */
  error: string | null;
}

const SEND_AS_URL =
  "https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs";

/** Read the connected account's send-as aliases. Never throws. */
export async function fetchSendAsAliases(input: {
  accessToken: string;
  fetchFn?: typeof fetch;
}): Promise<SendAsFetchResult> {
  const doFetch = input.fetchFn ?? fetch;
  try {
    const res = await doFetch(SEND_AS_URL, {
      headers: { Authorization: `Bearer ${input.accessToken}` },
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text().catch(() => "");
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const detail =
        json && typeof json === "object" && "error" in json
          ? clean((json as { error?: { message?: string } }).error?.message)
          : "";
      return {
        aliases: null,
        error: detail || `Gmail send-as check failed (${res.status}).`,
      };
    }
    const aliases = parseSendAsList(json);
    return aliases
      ? { aliases, error: null }
      : { aliases: null, error: "Gmail returned an unreadable send-as list." };
  } catch (error) {
    return {
      aliases: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * The send-time gate every dispatch path runs. No Gmail call is made when
 * the configured sender is empty or already the connected account; any
 * other configured address must prove itself a verified alias, and a
 * failed check refuses (state `unknown`) rather than sending as the wrong
 * identity.
 */
export async function resolveSenderForSend(input: {
  configured?: string | null;
  connectedEmail?: string | null;
  accessToken: string;
  fetchFn?: typeof fetch;
}): Promise<SenderAssessment> {
  const configured = clean(input.configured);
  const connectedEmail = clean(input.connectedEmail);
  if (!configured && connectedEmail) {
    return assessSenderIdentity({ configured, connectedEmail, aliases: null });
  }
  if (configured && sameEmail(configured, connectedEmail)) {
    return assessSenderIdentity({ configured, connectedEmail, aliases: null });
  }
  const { aliases } = await fetchSendAsAliases({
    accessToken: input.accessToken,
    fetchFn: input.fetchFn,
  });
  return assessSenderIdentity({ configured, connectedEmail, aliases });
}
