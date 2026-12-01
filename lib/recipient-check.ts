/**
 * Pre-send recipient deliverability gate.
 *
 * The "Address not found" bounces all came from the same class of address: a
 * role inbox (`pastor@`, `info@`, `office@`, `admin@`) that was guessed from a
 * site's naming convention and never confirmed anywhere. MX records prove the
 * *domain* accepts mail; they say nothing about whether that mailbox exists.
 *
 * This gate is the only thing that decides that:
 *
 *   1. syntax + placeholder/synthetic rejection,
 *   2. live MX records on the recipient domain (no null-MX, no dead domain),
 *   3. a verified source, or the exact address appearing verbatim on the
 *      prospect's own site — `email_verified = true` short-circuits it,
 *   4. otherwise a guessed role address is blocked, never sent.
 *
 * It is deliberately side-effect free: no database writes, no Gmail calls, so
 * the scheduler, the schedule step and the browser send path can all use it.
 */

import { classifyEmailType } from "./search/emailClassify";
import { verifyEmailDeliverability } from "./search/emailVerify";
import { isPlaceholderOrSyntheticEmail } from "./search/contactGate";

export const GUESSED_UNCONFIRMED_REASON =
  "Email address was guessed and could not be confirmed on their website";

/** Generic inboxes that get guessed from a domain far more often than verified. */
const GUESSED_LOCAL_PARTS = new Set([
  "info",
  "office",
  "admin",
  "administrator",
  "pastor",
  "contact",
  "contactus",
  "support",
  "hello",
  "sales",
  "enquiries",
  "inquiries",
  "reception",
  "team",
  "mail",
  "general",
  "church",
  "parish",
  "staff",
]);

/** Sources that already verified the mailbox, not just the domain. */
const VERIFIED_SOURCES = [
  "hunter",
  "apollo",
  "snov",
  "tomba",
  "cufinder",
  "getprospect",
  "bytemine",
  "linkedin",
  "verified",
  "api",
  "provider",
];

/** Sources that read the address off the prospect's own site. */
const SITE_SOURCES = ["site", "live_site", "website", "scraped", "contact_page", "about_page"];

export type RecipientCode =
  | "verified"
  | "mx_only"
  | "guessed_confirmed"
  | "guessed_unconfirmed"
  | "no_mx"
  | "synthetic"
  | "invalid";

export interface RecipientCheckInput {
  email?: string | null;
  website?: string | null;
  /** How the address was obtained (`email_source`), when recorded. */
  emailSource?: string | null;
  /** `email_verified = true` means a verification API confirmed the mailbox. */
  emailVerified?: boolean | null;
  /** Site text already fetched by the caller (tests, or a warmed research run). */
  siteText?: string | null;
}

export interface RecipientCheckResult {
  deliverable: boolean;
  code: RecipientCode;
  email: string | null;
  reason?: string;
  mxVerified: boolean;
  checkedSite: boolean;
  /** True when the address was guessed from a domain naming convention. */
  guessed: boolean;
}

/** A guessed-looking address: generic local part, or a source that says "pattern". */
export function isPatternGuessedEmail(email: string, emailSource?: string | null): boolean {
  const clean = (email ?? "").trim().toLowerCase();
  const at = clean.indexOf("@");
  if (at <= 0) return false;
  const local = clean.slice(0, at).split("+")[0];
  const source = (emailSource ?? "").trim().toLowerCase();
  if (/pattern|guess|synthes|generated|inferred|constructed/.test(source)) return true;
  return GUESSED_LOCAL_PARTS.has(local) || local.startsWith("pastor.") || local.startsWith("office.");
}

/** Exact address match in site text (case-insensitive, punctuation-safe). */
export function emailAppearsVerbatim(email: string, text: string | null | undefined): boolean {
  const clean = (email ?? "").trim().toLowerCase();
  if (!clean || !text) return false;
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9._%+-])${escaped}(?![a-z0-9._%+-])`, "i").test(text);
}

function sourceKind(source: string | null | undefined): "verified" | "site" | "unknown" {
  const clean = (source ?? "").trim().toLowerCase();
  if (!clean) return "unknown";
  if (VERIFIED_SOURCES.some((token) => clean.includes(token))) return "verified";
  if (SITE_SOURCES.some((token) => clean.includes(token))) return "site";
  return "unknown";
}

function siteRoot(website: string | null | undefined): string | null {
  const raw = (website ?? "").trim();
  if (!raw) return null;
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

const SITE_PATHS = ["/", "/contact", "/contact-us", "/about", "/staff"];

async function fetchText(url: string, timeoutMs: number): Promise<string> {
  try {
    const res = await fetch(url, {
      headers: { "user-agent": "Mozilla/5.0 (compatible; OutreachBot/1.0)" },
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "follow",
    });
    if (!res.ok) return "";
    const text = await res.text();
    return text.slice(0, 400_000);
  } catch {
    return "";
  }
}

/** Fetch the prospect's own pages and join their visible text. */
export async function fetchSiteContactText(
  website: string | null | undefined,
  options: { timeoutMs?: number; fetchImpl?: (url: string, timeoutMs: number) => Promise<string> } = {},
): Promise<string> {
  const root = siteRoot(website);
  if (!root) return "";
  const fetcher = options.fetchImpl ?? fetchText;
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? 4_000);
  const pages = await Promise.all(SITE_PATHS.map((path) => fetcher(`${root}${path}`, timeoutMs)));
  return pages.join("\n").replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ");
}

/**
 * The decision. `skipMx`/`siteText`/`mxVerified` exist so tests never touch the
 * network; production passes nothing.
 */
export async function verifyRecipientDeliverable(
  input: RecipientCheckInput,
  options: {
    skipMx?: boolean;
    skipSiteFetch?: boolean;
    mxVerified?: boolean;
    siteText?: string | null;
    fetchImpl?: (url: string, timeoutMs: number) => Promise<string>;
  } = {},
): Promise<RecipientCheckResult> {
  const email = (input.email ?? "").trim().toLowerCase().replace(/^mailto:/i, "");
  const guessed = isPatternGuessedEmail(email, input.emailSource);

  if (!email || !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email) || classifyEmailType(email) === "invalid") {
    return {
      deliverable: false,
      code: "invalid",
      email: email || null,
      reason: "Prospect has no valid email address.",
      mxVerified: false,
      checkedSite: false,
      guessed,
    };
  }

  if (isPlaceholderOrSyntheticEmail(email)) {
    return {
      deliverable: false,
      code: "synthetic",
      email,
      reason: `Synthetic/placeholder email (${email}) is blocked from sending.`,
      mxVerified: false,
      checkedSite: false,
      guessed,
    };
  }

  const check =
    options.mxVerified !== undefined
      ? { mxVerified: options.mxVerified, reason: options.mxVerified ? undefined : "No live MX records" }
      : await verifyEmailDeliverability(email, { skipDnsLookup: options.skipMx }).catch(() => null);

  if (!check || !check.mxVerified) {
    return {
      deliverable: false,
      code: "no_mx",
      email,
      reason: `Domain ${email.split("@")[1] ?? "(unknown)"} has no live mail servers, so this address cannot receive mail.`,
      mxVerified: false,
      checkedSite: false,
      guessed,
    };
  }

  const source = sourceKind(input.emailSource);
  if (input.emailVerified === true || source === "verified" || source === "site") {
    return {
      deliverable: true,
      code: source === "site" || input.emailVerified === true ? "verified" : "mx_only",
      email,
      mxVerified: true,
      checkedSite: false,
      guessed,
    };
  }

  // A direct personal address is not a pattern guess: MX is the honest bar.
  if (!guessed) {
    return { deliverable: true, code: "mx_only", email, mxVerified: true, checkedSite: false, guessed };
  }

  const siteText =
    options.siteText !== undefined
      ? options.siteText
      : input.siteText !== undefined
        ? input.siteText
        : options.skipSiteFetch
          ? ""
          : await fetchSiteContactText(input.website, { fetchImpl: options.fetchImpl });

  if (emailAppearsVerbatim(email, siteText)) {
    return { deliverable: true, code: "guessed_confirmed", email, mxVerified: true, checkedSite: true, guessed };
  }

  return {
    deliverable: false,
    code: "guessed_unconfirmed",
    email,
    reason: GUESSED_UNCONFIRMED_REASON,
    mxVerified: true,
    checkedSite: Boolean(siteText),
    guessed,
  };
}

/* ------------------------------------------------------------------ */
/* Gmail bounce evidence                                               */
/* ------------------------------------------------------------------ */

const BOUNCE_PATTERN =
  /address not found|550[\s-]?5\.1\.1|recipient address rejected|user unknown|mailbox unavailable|delivery status notification|undeliverable|mail delivery (?:failed|subsystem)/i;

const EMAIL_PATTERN = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

export interface BounceEvidence {
  isBounce: boolean;
  recipients: string[];
  reason: string;
}

/**
 * Pull the bounce verdict and the rejected address out of a Gmail message.
 * `Address not found` / `550 5.1.1` notices are the ones that were being left
 * as `sent` forever.
 */
export function extractBounceEvidence(text: string): BounceEvidence {
  const body = String(text ?? "");
  if (!BOUNCE_PATTERN.test(body)) return { isBounce: false, recipients: [], reason: "" };

  const addresses = Array.from(new Set((body.match(EMAIL_PATTERN) ?? []).map((value) => value.toLowerCase())))
    // The mailer-daemon itself is never the rejected recipient.
    .filter((value) => !/^(?:mailer-daemon|postmaster|no-?reply|do-?not-?reply)@/.test(value));

  const reason = /address not found/i.test(body)
    ? "Address not found (bounced by recipient server)"
    : /550[\s-]?5\.1\.1/i.test(body)
      ? "550 5.1.1 — recipient address rejected (bounced by recipient server)"
      : "Delivery failed (bounced by recipient server)";

  return { isBounce: true, recipients: addresses.slice(0, 12), reason };
}
