/**
 * Verify-or-recover the one thing that decides whether an email bounces.
 *
 * Every stage that can put a message in front of Gmail (research, scheduling,
 * sending) calls this module. It verifies the current address, and — when that
 * address is guessed, unverified or has no live MX — it hunts the prospect's
 * real address on their own site and then in the public web, verifies it, and
 * atomically updates the lead and every unsent message for that lead.
 *
 * It never invents an address. "Not found" is a valid, useful answer: the caller
 * blocks the send instead of bouncing it.
 *
 * Bandwidth discipline is part of the contract: pages are capped at 150 KB, the
 * whole hunt is bounded (default 8s), and a lead verified in the last 14 days
 * takes an MX-only fast path with no crawling at all.
 */

import { extractEmailsDeep, extractJsonLdContacts } from "../search/contactFinder";
import { verifyEmailDeliverability } from "../search/emailVerify";
import { isPlaceholderOrSyntheticEmail } from "../search/contactGate";
import { WebSearchService } from "../search/webSearch";
import { stripHtmlToText } from "../search/siteInspector";
import { normalizeEmailGreeting } from "../outreach-utils";
import { normalizeEmail as normalizeEmailColumn } from "../columns";
import { getLeadBouncedEmails } from "../send-failure";
import { supabaseServer } from "../supabase-server";
import { isFreemailDomain } from "../research-evidence";

/* ------------------------------------------------------------------ */
/* Types                                                              */
/* ------------------------------------------------------------------ */

export interface VerifyLeadLike {
  id?: string | null;
  owner_id?: string | null;
  business?: string | null;
  website?: string | null;
  location?: string | null;
  email?: string | null;
  email_norm?: string | null;
  email_verified?: boolean | null;
  email_source?: string | null;
  email_verified_at?: string | null;
  email_evidence_url?: string | null;
  status?: string | null;
  do_not_contact?: boolean | null;
  contact_name?: string | null;
  role?: string | null;
  contact_name_verified?: boolean | null;
  research?: unknown;
  notes?: string | null;
  extra?: string | null;
}

export type RecoveredSource = "live_site" | "public_web_exact" | "verified_api" | "mx_verified" | "existing_verified";

export interface VerifyRecoverInput {
  ownerId?: string | null;
  lead: VerifyLeadLike | null;
  currentEmail?: string | null;
  /** Specific dead/bounced addresses that must NEVER be returned or reused for this lead. */
  excludedEmails?: string[];
  forceReverify?: boolean;
  /** Exhaustive 4-tier crawl (sitemap + 15+ org paths + all web queries), used by Fix & Re-run. */
  deepHunt?: boolean;
  /** Whole hunt budget. Sending passes 8s; Fix & Re-run passes 18s. */
  timeoutMs?: number;
  /** Default true when a Supabase client is configured and the lead has an id. */
  persist?: boolean;
  /** Test/injection hooks: no network is touched when these are supplied. */
  skipSiteFetch?: boolean;
  skipWebSearch?: boolean;
  /** Tests only: treat MX as live without a DNS lookup. */
  skipDns?: boolean;
  sitePages?: Record<string, string>;
  fetchImpl?: (url: string, timeoutMs: number) => Promise<string>;
  searchImpl?: (query: string) => Promise<{ title: string; url: string; snippet: string; email?: string }[]>;
  /** Injected verifier-API verdicts (tests); production uses env keys. */
  mailboxVerifier?: (email: string) => Promise<"valid" | "invalid" | "unknown">;
}

export interface VerifyRecoverResult {
  ok: boolean;
  email: string | null;
  previousEmail: string | null;
  recovered: boolean;
  source?: RecoveredSource;
  evidenceUrl?: string | null;
  reason?: string;
  /** Unsent message rows re-pointed at the recovered address. */
  messagesUpdated?: number;
  greetingUpdated?: boolean;
  /** True when the fast path was used (no page crawl). */
  fastPath?: boolean;
  /** How many sources were checked during Step B hunt (for exact diagnostic receipts). */
  huntSummary?: {
    pagesChecked: number;
    sitemapChecked: boolean;
    webSearched: boolean;
  };
}

const NOT_FOUND_REASON =
  "Could not verify current email or find a real email on their website or online";

export const RECOVERY_NOT_FOUND_REASON = NOT_FOUND_REASON;

const JUNK_ADDRESS_RE =
  /^(?:noreply|no-reply|donotreply|do-not-reply|webmaster|hostmaster|postmaster|abuse|privacy|dmca|legal)@|@(?:sentry\.io|wixpress\.com|squarespace\.com|wordpress\.org|godaddy\.com|example\.(?:com|org|net)|test\.com|invalid|localhost)$|(?:^|@)(?:cloudflare|mailchimp|constantcontact|facebook|google)\./i;

const JUNK_DOMAINS = new Set([
  "sentry.io",
  "wixpress.com",
  "squarespace.com",
  "wordpress.org",
  "godaddy.com",
  "example.com",
  "example.org",
  "example.net",
  "test.com",
]);

const ROLE_OFFICE = new Set(["office", "church", "parish", "info", "contact", "hello", "admin", "enquiries", "inquiries", "staff", "team"]);
const ROLE_PASTORAL = new Set(["pastor", "rev", "reverend", "father", "deacon", "elder", "ministry"]);

const VERIFIED_SOURCES = ["hunter", "apollo", "snov", "tomba", "cufinder", "getprospect", "bytemine", "zerobounce", "millionverifier", "abstract", "verified_api"];

/* ------------------------------------------------------------------ */
/* Address hygiene                                                    */
/* ------------------------------------------------------------------ */

/** Strip whitespace, `mailto:`, angle brackets and trailing punctuation. */
export function sanitizeAddress(raw: string | null | undefined): string {
  let value = String(raw ?? "").trim();
  if (!value) return "";
  const angled = /<([^<>]+)>/.exec(value);
  if (angled?.[1]) value = angled[1];
  return value
    .replace(/^mailto:/i, "")
    .replace(/[\s"'`;]+/g, "")
    .replace(/[.,;:]+$/g, "")
    .trim()
    .toLowerCase();
}

export function isJunkAddress(email: string): boolean {
  const clean = sanitizeAddress(email);
  if (!clean) return true;
  const domain = clean.split("@")[1] ?? "";
  if (JUNK_DOMAINS.has(domain)) return true;
  return JUNK_ADDRESS_RE.test(clean) || isPlaceholderOrSyntheticEmail(clean);
}

export function isGuessedAddress(email: string, source?: string | null): boolean {
  const clean = sanitizeAddress(email);
  const at = clean.indexOf("@");
  if (at <= 0) return false;
  if (/pattern|guess|synthes|inferred|constructed|generated/i.test(String(source ?? ""))) return true;
  const local = clean.slice(0, at).split("+")[0];
  return (
    ROLE_OFFICE.has(local) ||
    ROLE_PASTORAL.has(local) ||
    local.startsWith("pastor.") ||
    local.startsWith("office.") ||
    local.startsWith("info.")
  );
}

function isFreeMail(email: string): boolean {
  return isFreemailDomain(email);
}

/* ------------------------------------------------------------------ */
/* MX                                                                */
/* ------------------------------------------------------------------ */

export interface MxLookup {
  ok: boolean;
  records: string[];
  reason?: string;
}

/** Live MX, rejecting empty answers and the RFC 7505 null-MX `"."` record. */
export async function lookupMx(email: string, options: { skipDns?: boolean } = {}): Promise<MxLookup> {
  const clean = sanitizeAddress(email);
  const domain = clean.split("@")[1] ?? "";
  if (!domain) return { ok: false, records: [], reason: "No email domain" };
  if (options.skipDns || isFreemailDomain(domain)) return { ok: true, records: [domain] };
  const check = await verifyEmailDeliverability(email).catch(() => null);
  if (!check) return { ok: false, records: [], reason: "DNS lookup failed" };
  const records = (check.mxRecords ?? []).map((value) => String(value).trim()).filter(Boolean);
  const usable = records.filter((value) => value !== "." && value !== "");
  if (usable.length === 0) {
    return {
      ok: false,
      records,
      reason: `Domain ${domain} has no live mail servers`,
    };
  }
  return { ok: true, records: usable };
}

/* ------------------------------------------------------------------ */
/* Page crawl                                                        */
/* ------------------------------------------------------------------ */

const PAGE_BYTE_CAP = 150_000;
const HIGH_SIGNAL_PATHS = [
  "/contact",
  "/contact-us",
  "/staff",
  "/our-staff",
  "/leadership",
  "/pastors",
  "/meet-the-pastor",
  "/about",
  "/about-us",
  "/connect",
  "/visit",
  "/give",
  "/ministries",
  "/team",
  "/elders",
];

function withScheme(raw: string): string | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  const full = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  try {
    const url = new URL(full);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

/** Read at most `maxBytes`, aborting the body once the cap is reached. */
async function fetchCapped(url: string, timeoutMs: number, maxBytes = PAGE_BYTE_CAP): Promise<string> {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      cache: "no-store",
      headers: { "user-agent": "Mozilla/5.0 (compatible; OutreachBot/1.0)" },
      signal: AbortSignal.timeout(Math.max(500, timeoutMs)),
    });
    if (!res.ok || !res.body) return "";
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const room = maxBytes - total;
      if (room <= 0) break;
      chunks.push(value.byteLength > room ? value.slice(0, room) : value);
      total += Math.min(value.byteLength, room);
      if (total >= maxBytes) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  } catch {
    return "";
  }
}

const SITEMAP_PRIORITY_RE =
  /contact|staff|about|leader|pastor|ministry|ministries|bulletin|team|connect|visit|give|elder|directory|people/i;

/** Parse `<loc>` URLs from XML sitemaps, prioritizing contact/staff/about/ministry pages. */
export function discoverSitemapUrls(xml: string, root: string): string[] {
  if (!xml || !/<(?:urlset|sitemapindex|loc)\b/i.test(xml)) return [];
  const rootOrigin = (() => {
    try {
      return new URL(root).origin;
    } catch {
      return "";
    }
  })();
  const priority: string[] = [];
  const secondary: string[] = [];
  const seen = new Set<string>();
  const locRe = /<loc>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/loc>/gi;
  let match: RegExpExecArray | null;
  while ((match = locRe.exec(xml)) !== null) {
    const raw = (match[1] ?? "").trim();
    if (!raw || /\.(?:pdf|jpg|jpeg|png|svg|gif|webp|zip|mp4|mp3)$/i.test(raw)) continue;
    let absolute: string;
    try {
      const parsed = new URL(raw, root);
      if (rootOrigin && parsed.origin !== rootOrigin) continue;
      absolute = parsed.toString();
    } catch {
      continue;
    }
    const key = absolute.replace(/\/$/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    if (SITEMAP_PRIORITY_RE.test(absolute)) {
      priority.push(absolute);
    } else {
      secondary.push(absolute);
    }
  }
  return [...priority, ...secondary].slice(0, 12);
}

/** Contact/staff/ministry/bulletin pages discovered in the homepage nav & footer. */
export function discoverContactLinks(html: string, root: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const hrefRe = /href\s*=\s*["']([^"'#]+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = hrefRe.exec(html ?? "")) !== null) {
    const href = match[1] ?? "";
    if (!/contact|staff|team|about|leader|pastor|ministry|ministries|bulletin|connect|visit|give|elder|people/i.test(href)) {
      continue;
    }
    if (/\.(?:pdf|jpg|jpeg|png|svg|zip|mp4)$/i.test(href)) continue;
    let absolute: string;
    try {
      absolute = new URL(href, root).toString();
    } catch {
      continue;
    }
    if (!absolute.startsWith(root.replace(/\/$/, ""))) continue;
    const key = absolute.replace(/\/$/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(absolute);
    if (out.length >= 10) break;
  }
  return out;
}

function decodeHtmlEmailEntities(html: string): string {
  // `[at]`/`[dot]` are left intact: extractEmailsDeep already understands them,
  // and rewriting them first would turn the phrase into an invalid literal.
  return html
    .replace(/&#0*64;|&#x0*40;|&commat;/gi, "@")
    .replace(/&#0*46;|&#x0*2e;/gi, ".");
}

/** Every real address on one page, with the page URL as evidence. */
export function extractPageEmails(html: string, pageUrl: string): { email: string; url: string }[] {
  const decoded = decodeHtmlEmailEntities(html ?? "");
  const text = stripHtmlToText(decoded);
  const found = new Set<string>([
    ...extractEmailsDeep(decoded, text),
    ...extractJsonLdContacts(decoded).emails,
  ]);
  return Array.from(found)
    .map((value) => sanitizeAddress(value))
    .filter((value) => value && !isJunkAddress(value))
    .map((email) => ({ email, url: pageUrl }));
}

/* ------------------------------------------------------------------ */
/* Ranking                                                           */
/* ------------------------------------------------------------------ */

export interface RankedEmail {
  email: string;
  url: string;
  score: number;
  via: "live_site" | "public_web_exact";
}

/** Leadership > pastoral role > official org inbox > anything else. */
export function rankEmailCandidates(
  candidates: { email: string; url: string; via?: "live_site" | "public_web_exact" }[],
  context: { contactName?: string | null; role?: string | null; ownDomain?: string | null },
): RankedEmail[] {
  const firstName = (context.contactName ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  const contactTokens = (context.contactName ?? "")
    .trim()
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((token) => token.length > 2);
  const ownDomain = (context.ownDomain ?? "").replace(/^www\./, "").toLowerCase();
  const seen = new Set<string>();

  const ranked: RankedEmail[] = [];
  for (const candidate of candidates) {
    const email = sanitizeAddress(candidate.email);
    if (!email || seen.has(email) || isJunkAddress(email)) continue;
    seen.add(email);
    const [local, domain] = email.split("@") as [string, string];
    const baseLocal = local.split("+")[0];
    let score = 30;
    if (ROLE_PASTORAL.has(baseLocal) || baseLocal.startsWith("pastor")) score = 80;
    if (ROLE_OFFICE.has(baseLocal)) score = 70;
    if (firstName && (baseLocal === firstName || baseLocal.startsWith(`${firstName}.`) || baseLocal.endsWith(`.${firstName}`))) {
      score = 100;
    }
    if (contactTokens.length >= 2 && contactTokens.every((token) => baseLocal.includes(token))) score = 105;
  if (domain === ownDomain) score += 10;
    if (isFreeMail(email)) {
      // Free-mail org inboxes (common for small churches) remain selectable when
      // entity-locked, but custom-domain leadership/org emails rank much higher.
      score = candidate.via === "public_web_exact" ? score - 15 : score - 5;
    }
    ranked.push({ email, url: candidate.url, score, via: candidate.via ?? "live_site" });
  }
  return ranked.sort((a, b) => b.score - a.score);
}

/* ------------------------------------------------------------------ */
/* Optional mailbox verifier API                                     */
/* ------------------------------------------------------------------ */

type MailboxVerdict = "valid" | "invalid" | "unknown";

async function verifyMailboxWithApi(email: string): Promise<MailboxVerdict> {
  const zeroBounce = process.env.ZEROBOUNCE_API_KEY?.trim();
  if (zeroBounce) {
    try {
      const url = `https://api.zerobounce.net/v2/validate?api_key=${encodeURIComponent(zeroBounce)}&email=${encodeURIComponent(email)}&ip_address=`;
      const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(5_000) });
      if (res.ok) {
        const data = (await res.json()) as { status?: string };
        const status = String(data.status ?? "").toLowerCase();
        if (status === "valid" || status === "catch-all") return "valid";
        if (status === "invalid" || status === "spamtrap" || status === "abuse") return "invalid";
        return "unknown";
      }
    } catch {
      /* fall through to the next provider */
    }
  }
  const hunter = process.env.HUNTER_API_KEY?.trim();
  if (hunter) {
    try {
      const url = `https://api.hunter.io/v2/email-verifier?email=${encodeURIComponent(email)}&api_key=${encodeURIComponent(hunter)}`;
      const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(5_000) });
      if (res.ok) {
        const data = (await res.json()) as { data?: { status?: string; result?: string } };
        const status = String(data.data?.status ?? data.data?.result ?? "").toLowerCase();
        if (status === "valid" || status === "deliverable") return "valid";
        if (status === "invalid" || status === "undeliverable") return "invalid";
        return "unknown";
      }
    } catch {
      /* unknown */
    }
  }
  return "unknown";
}

/* ------------------------------------------------------------------ */
/* Public web fallback                                               */
/* ------------------------------------------------------------------ */

function entityTokens(value: string): string[] {
  return (value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 3 && !["the", "and", "for", "church", "inc", "llc"].includes(token));
}

const CITY_STOPWORDS = new Set(["united", "states", "usa", "city", "county"]);

/**
 * Only a result that names the exact organisation (and its city or its own
 * domain) may contribute an address. A different "Grace Chapel" in another
 * state is a different church, and its email is not this prospect's.
 */
export function matchesExactEntity(input: {
  business: string;
  location?: string | null;
  domain?: string | null;
  title: string;
  url: string;
  snippet: string;
}): boolean {
  const haystack = `${input.title} ${input.snippet} ${input.url}`.toLowerCase();
  const orgTokens = entityTokens(input.business);
  if (orgTokens.length === 0) return false;
  const orgMatches = orgTokens.filter((token) => haystack.includes(token)).length;
  if (orgMatches < Math.min(2, orgTokens.length)) return false;

  const host = (() => {
    try {
      return new URL(input.url).hostname.replace(/^www\./, "").toLowerCase();
    } catch {
      return "";
    }
  })();
  const domain = (input.domain ?? "").replace(/^www\./, "").toLowerCase();
  if (domain && host.endsWith(domain)) return true;

  const cityTokens = entityTokens(input.location ?? "").filter(
    (token) => !CITY_STOPWORDS.has(token) && !/^\d+$/.test(token) && token.length >= 4,
  );
  if (cityTokens.length === 0) return false;
  return cityTokens.some((token) => haystack.includes(token));
}

async function searchPublicWeb(
  input: {
    business: string;
    location?: string | null;
    domain?: string | null;
    excludedEmails?: Set<string>;
    previousEmail?: string;
  },
  search: (query: string) => Promise<{ title: string; url: string; snippet: string; email?: string }[]>,
  deadline: number,
): Promise<{ email: string; url: string }[]> {
  const place = (input.location ?? "").split(",")[0]?.trim() || "";
  const org = (input.business ?? "").trim();
  const domain = (input.domain ?? "").replace(/^www\./, "").trim().toLowerCase();
  const queries: string[] = [];
  if (domain) {
    queries.push(`site:${domain} "@" OR "mailto"`);
  }
  if (org) {
    queries.push(`"${org}"${place ? ` "${place}"` : ""} ("@" OR email OR pastor OR office)`);
    queries.push(`site:facebook.com "${org}"${place ? ` "${place}"` : ""} "@"`);
    queries.push(`"${org}"${place ? ` "${place}"` : ""} (directory OR churchfinder OR yelp OR mapquest OR faithstreet) "@"`);
  } else if (domain) {
    queries.push(`"${domain}" ("@" OR contact OR email)`);
  }

  const out: { email: string; url: string }[] = [];
  const hasUsableNonExcluded = () =>
    out.some(
      (item) =>
        item.email !== input.previousEmail &&
        !(input.excludedEmails?.has(sanitizeAddress(item.email))),
    );

  for (const query of queries) {
    if (Date.now() >= deadline) break;
    const results = await search(query).catch(() => []);
    for (const result of results.slice(0, 8)) {
      if (
        !matchesExactEntity({
          business: org || domain,
          location: input.location,
          domain: domain || null,
          title: result.title,
          url: result.url,
          snippet: result.snippet,
        })
      ) {
        continue;
      }
      const found = new Set<string>([
        ...(result.email ? [sanitizeAddress(result.email)] : []),
        ...extractEmailsDeep("", `${result.title} ${result.snippet}`),
      ]);
      for (const email of found) {
        const clean = sanitizeAddress(email);
        if (clean && !isJunkAddress(clean)) out.push({ email: clean, url: result.url });
      }
    }
    if (hasUsableNonExcluded()) break;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Persistence                                                       */
/* ------------------------------------------------------------------ */

function sourceFor(via: "live_site" | "public_web_exact" | "verified_api"): string {
  return via;
}

async function isAddressSuppressed(
  email: string,
  lead: VerifyLeadLike,
  ownerId?: string | null,
): Promise<boolean> {
  if (!email) return false;
  const scope = ownerId ?? lead.owner_id ?? null;
  if (!supabaseServer || !scope) return false;
  try {
    const { data } = await supabaseServer
      .from("suppressions")
      .select("email")
      .eq("owner_id", scope)
      .eq("email", email)
      .limit(1);
    return ((data ?? []) as unknown[]).length > 0;
  } catch {
    return false;
  }
}

async function persistRecoveredEmail(input: {
  ownerId?: string | null;
  lead: VerifyLeadLike;
  previousEmail: string;
  email: string;
  source: string;
  evidenceUrl: string | null;
}): Promise<{ messagesUpdated: number; greetingUpdated: boolean }> {
  // Owner scope is mandatory for writes: a lead id alone must never let one
  // account's recovery rewrite another account's lead/messages.
  const ownerScope = input.ownerId ?? input.lead.owner_id ?? null;
  if (!supabaseServer || !input.lead.id || !ownerScope) return { messagesUpdated: 0, greetingUpdated: false };
  if (input.ownerId && input.lead.owner_id && input.ownerId !== input.lead.owner_id) {
    return { messagesUpdated: 0, greetingUpdated: false };
  }
  const client = supabaseServer;
  const nowIso = new Date().toISOString();
  const leadPatch: Record<string, unknown> = {
    email: input.email,
    email_norm: normalizeEmailColumn(input.email) ?? input.email,
    email_verified: true,
    email_source: input.source,
    email_evidence_url: input.evidenceUrl,
    email_verified_at: nowIso,
    email_verification_state: "verified",
    email_verification_reason: "Verified address found on published evidence / live MX.",
    email_verification_checked_at: nowIso,
    email_verification_email: input.email.trim().toLowerCase(),
    updated_at: nowIso,
  };
  // If this lead was previously marked bounced for a dead address, recovering a
  // different verified email restores eligibility without touching website/research.
  if (String(input.lead.status ?? "") === "bounced") {
    leadPatch.status = "email_generated";
    leadPatch.do_not_contact = false;
  }

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const { error } = await client
      .from("leads")
      .update(leadPatch as never)
      .eq("id", input.lead.id)
      .eq("owner_id", ownerScope);
    if (!error) break;
    // A deployment behind the migration: drop the evidence column and retry so
    // the recovered address still lands.
    if (/email_evidence_url/.test(error.message)) {
      delete leadPatch.email_evidence_url;
      continue;
    }
    if (/email_verified_at/.test(error.message)) {
      delete leadPatch.email_verified_at;
      continue;
    }
    // Pre-migration database: verdict columns not there yet; the verified
    // flag/evidence still land and Leads falls back to research JSON.
    const missingVerdict = error.message.match(/'(email_verification_[a-z_]+)'/)?.[1];
    if (missingVerdict && missingVerdict in leadPatch) {
      delete leadPatch[missingVerdict];
      continue;
    }
    console.warn("[email-recovery] lead update failed:", error.message);
    break;
  }

  const previousLocal = input.previousEmail.split("@")[0] ?? "";
  const nextLocal = input.email.split("@")[0] ?? "";
  const roleChanged =
    (ROLE_PASTORAL.has(previousLocal) || previousLocal.startsWith("pastor")) !==
    (ROLE_PASTORAL.has(nextLocal) || nextLocal.startsWith("pastor"));

  let messagesUpdated = 0;
  let greetingUpdated = false;
  try {
    const { data } = await client
      .from("messages")
      .select("id, body, status")
      .eq("lead_id", input.lead.id)
      .eq("owner_id", ownerScope)
      .not("status", "in", "(sent,bounced)");
    for (const row of (data ?? []) as { id: string; body: string | null; status: string }[]) {
      const patch: Record<string, unknown> = { to_email: input.email, updated_at: nowIso };
      if (roleChanged && row.body) {
        const repaired = normalizeEmailGreeting(
          row.body,
          input.lead.contact_name ?? null,
          input.lead.role ?? null,
          input.lead.contact_name_verified === true,
          input.lead.business ?? null,
        );
        if (repaired !== row.body) {
          patch.body = repaired;
          greetingUpdated = true;
        }
      }
      const { error } = await client.from("messages").update(patch as never).eq("id", row.id).eq("owner_id", ownerScope);
      if (!error) {
        messagesUpdated += 1;
      } else if (/to_email/.test(error.message)) {
        // Column not migrated yet: the lead address is still authoritative.
        const fallback = { ...patch };
        delete fallback.to_email;
        const { error: retryError } = await client.from("messages").update(fallback as never).eq("id", row.id).eq("owner_id", ownerScope);
        if (!retryError) messagesUpdated += 1;
      }
    }
  } catch (error) {
    console.warn("[email-recovery] message update failed:", error instanceof Error ? error.message : error);
  }

  return { messagesUpdated, greetingUpdated };
}

/* ------------------------------------------------------------------ */
/* The engine                                                        */
/* ------------------------------------------------------------------ */

/**
 * Verify the current address, recover the real one when it fails, and persist
 * the result on the lead plus every unsent message.
 */
export async function verifyOrRecoverRealEmail(input: VerifyRecoverInput): Promise<VerifyRecoverResult> {
  const started = Date.now();
  const timeoutMs = Math.max(1_500, input.timeoutMs ?? 8_000);
  const deadline = started + timeoutMs;
  const lead = input.lead;
  const previousEmail = sanitizeAddress(input.currentEmail ?? lead?.email ?? "");
  const persist = input.persist !== false && Boolean(lead?.id) && Boolean(supabaseServer);
  const ownDomain = (() => {
    const host = withScheme(lead?.website ?? "");
    try {
      return host ? new URL(host).hostname.replace(/^www\./, "").toLowerCase() : "";
    } catch {
      return "";
    }
  })();

  if (!lead) {
    return { ok: false, email: null, previousEmail, recovered: false, reason: NOT_FOUND_REASON };
  }
  const leadStatus = String(lead.status ?? "").toLowerCase();
  if (leadStatus === "unsubscribed" || leadStatus === "suppressed" || (lead.do_not_contact && leadStatus !== "bounced")) {
    return {
      ok: false,
      email: previousEmail || null,
      previousEmail,
      recovered: false,
      reason: "Contact opted out or was marked do not contact.",
    };
  }

  const excludedSet = new Set<string>([
    ...getLeadBouncedEmails(lead),
    ...(input.excludedEmails ?? []).map((e) => sanitizeAddress(e)).filter(Boolean),
  ]);
  const currentSuppressed = previousEmail ? await isAddressSuppressed(previousEmail, lead, input.ownerId) : false;
  if (currentSuppressed && previousEmail) {
    excludedSet.add(previousEmail);
  }
  const currentIsExcluded = Boolean(previousEmail && (excludedSet.has(previousEmail) || leadStatus === "bounced"));

  const guessed = isGuessedAddress(previousEmail, lead.email_source);
  const verifiedAtMs = Date.parse(String(lead.email_verified_at ?? ""));
  const verifiedRecently =
    lead.email_verified === true &&
    Number.isFinite(verifiedAtMs) &&
    Date.now() - verifiedAtMs <= 14 * 86_400_000;
  const sourceIsVerified = VERIFIED_SOURCES.some((token) =>
    String(lead.email_source ?? "").toLowerCase().includes(token),
  );

  // Fast path: already verified, same address, not bounced/excluded, verified in the last 14 days.
  // MX only — no page crawl, which is what protects the Vercel quota.
  if (
    previousEmail &&
    !currentIsExcluded &&
    !input.forceReverify &&
    (verifiedRecently || (lead.email_verified === true && sourceIsVerified && !guessed)) &&
    (!lead.email || sanitizeAddress(lead.email) === previousEmail)
  ) {
    const mx = await lookupMx(previousEmail, { skipDns: input.skipDns === true });
    if (mx.ok) {
      return {
        ok: true,
        email: previousEmail,
        previousEmail,
        recovered: false,
        source: "existing_verified",
        evidenceUrl: lead.email_evidence_url ?? null,
        fastPath: true,
      };
    }
  }

  // Step A: verify the current address cheaply (unless excluded/bounced/guessed/invalid).
  // Valid free-webmail church addresses (e.g. driftwoodbaptist@gmail.com) with valid
  // syntax and non-bounced history pass immediately unless explicitly marked guessed/invalid.
  let currentMx: MxLookup = { ok: false, records: [] };
  const explicitPatternGuess = /pattern|guess|synthes|inferred|constructed|generated/i.test(
    String(lead.email_source ?? ""),
  );
  if (
    previousEmail &&
    !currentIsExcluded &&
    /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(previousEmail) &&
    !isJunkAddress(previousEmail)
  ) {
    if (isFreeMail(previousEmail) && !explicitPatternGuess) {
      const verdict = input.mailboxVerifier
        ? await input.mailboxVerifier(previousEmail).catch(() => "unknown" as MailboxVerdict)
        : "unknown";
      if (verdict !== "invalid") {
        return {
          ok: true,
          email: previousEmail,
          previousEmail,
          recovered: false,
          source: lead.email_verified === true ? "existing_verified" : "mx_verified",
          evidenceUrl: lead.email_evidence_url ?? null,
          fastPath: true,
        };
      }
    }
    currentMx = await lookupMx(previousEmail, { skipDns: input.skipDns === true });
    if (currentMx.ok && !guessed) {
      const verdict = input.mailboxVerifier
        ? await input.mailboxVerifier(previousEmail).catch(() => "unknown" as MailboxVerdict)
        : await verifyMailboxWithApi(previousEmail);
      if (verdict !== "invalid") {
        return {
          ok: true,
          email: previousEmail,
          previousEmail,
          recovered: false,
          source: lead.email_verified === true ? "existing_verified" : "mx_verified",
          evidenceUrl: lead.email_evidence_url ?? null,
          fastPath: true,
        };
      }
    }
  }

  // Step B: hunt the real address across Tier 1 (website + sitemap) & Tier 2 (public web).
  const evidence: { email: string; url: string; via: "live_site" | "public_web_exact" }[] = [];
  let pagesChecked = 0;
  let sitemapChecked = false;
  let webSearched = false;

  const root = withScheme(lead.website ?? (ownDomain ? `https://${ownDomain}` : ""));
  const sitePages = input.sitePages;
  if (sitePages) {
    for (const [url, html] of Object.entries(sitePages)) {
      pagesChecked += 1;
      if (/sitemap/i.test(url) || /<(?:urlset|sitemapindex)\b/i.test(html)) {
        sitemapChecked = true;
      }
      for (const found of extractPageEmails(html, url)) {
        evidence.push({ ...found, via: "live_site" });
      }
    }
  } else if (root && !input.skipSiteFetch) {
    const fetcher = input.fetchImpl ?? fetchCapped;
    const [homepage, sitemapXml] = await Promise.all([
      fetcher(`${root}/`, Math.min(6_000, Math.max(1_000, deadline - Date.now()))),
      fetcher(`${root}/sitemap.xml`, Math.min(4_000, Math.max(1_000, deadline - Date.now()))),
    ]);
    if (homepage) {
      pagesChecked += 1;
      for (const found of extractPageEmails(homepage, `${root}/`)) evidence.push({ ...found, via: "live_site" });
    }
    let sitemapLinks: string[] = [];
    if (sitemapXml) {
      sitemapChecked = true;
      const topLocs = discoverSitemapUrls(sitemapXml, `${root}/`);
      if (/<sitemapindex\b/i.test(sitemapXml)) {
        const subSitemaps = topLocs.filter((u) => /\.xml(?:$|\?)/i.test(u)).slice(0, 2);
        const subXmls = await Promise.all(
          subSitemaps.map((u) => fetcher(u, Math.min(3_000, Math.max(800, deadline - Date.now())))),
        );
        for (const sub of subXmls) {
          if (sub) sitemapLinks.push(...discoverSitemapUrls(sub, `${root}/`));
        }
      } else {
        sitemapLinks = topLocs;
      }
    }
    const navLinks = homepage ? discoverContactLinks(homepage, `${root}/`) : [];
    const maxSubpages = input.deepHunt ? 16 : 12;
    const seenUrls = new Set<string>([`${root}/`]);
    const pages: string[] = [];
    for (const url of [...navLinks, ...sitemapLinks, ...HIGH_SIGNAL_PATHS.map((p) => `${root}${p}`)]) {
      const key = url.replace(/\/$/, "");
      if (seenUrls.has(key) || /\.xml(?:$|\?)/i.test(url)) continue;
      seenUrls.add(key);
      pages.push(url);
      if (pages.length >= maxSubpages) break;
    }
    const remaining = Math.max(1_000, deadline - Date.now());
    const results = await Promise.all(
      pages.map(async (url) => ({
        url,
        html: await fetcher(url, Math.min(4_500, remaining)),
      })),
    );
    for (const page of results) {
      if (!page.html) continue;
      pagesChecked += 1;
      for (const found of extractPageEmails(page.html, page.url)) {
        evidence.push({ ...found, via: "live_site" });
      }
    }
  }

  const nonExcludedEvidence = () =>
    evidence.filter(
      (item) =>
        item.email !== previousEmail &&
        !excludedSet.has(sanitizeAddress(item.email)),
    );

  if (nonExcludedEvidence().length === 0) {
    const search =
      input.searchImpl ??
      (async (query: string) => {
        const response = await WebSearchService.search(query, { maxResults: 8 });
        return (response?.results ?? []).map((result) => ({
          title: result.title,
          url: result.url,
          snippet: result.snippet,
          email: result.email,
        }));
      });
    if (!input.skipWebSearch) {
      webSearched = true;
      const web = await searchPublicWeb(
        {
          business: lead.business ?? "",
          location: lead.location ?? null,
          domain: ownDomain || null,
          excludedEmails: excludedSet,
          previousEmail,
        },
        search,
        deadline,
      );
      for (const found of web) evidence.push({ ...found, via: "public_web_exact" });
    }
  }

  const huntSummary = { pagesChecked, sitemapChecked, webSearched };

  // A "guessed" role address (info@, office@) that is actually published on
  // the prospect's own site / exact-entity page is verified evidence, not a
  // guess. Previously it was filtered out of the hunt results, so hundreds
  // of needs-contact leads could never verify.
  const publishedCurrent = previousEmail
    ? evidence.find(
        (item) => sanitizeAddress(item.email) === previousEmail && !excludedSet.has(previousEmail),
      )
    : undefined;
  if (publishedCurrent && previousEmail) {
    const mx = await lookupMx(previousEmail, { skipDns: input.skipDns === true });
    if (mx.ok) {
      const verdict = input.mailboxVerifier
        ? await input.mailboxVerifier(previousEmail).catch(() => "unknown" as MailboxVerdict)
        : await verifyMailboxWithApi(previousEmail);
      if (verdict !== "invalid") {
        const persisted = persist
          ? await persistRecoveredEmail({
              ownerId: input.ownerId,
              lead,
              previousEmail,
              email: previousEmail,
              source: sourceFor(publishedCurrent.via === "public_web_exact" ? "public_web_exact" : "live_site"),
              evidenceUrl: publishedCurrent.url,
            })
          : { messagesUpdated: 0, greetingUpdated: false };
        return {
          ok: true,
          email: previousEmail,
          previousEmail,
          recovered: false,
          source: publishedCurrent.via === "public_web_exact" ? "public_web_exact" : "live_site",
          evidenceUrl: publishedCurrent.url,
          reason: "Current address is published by the prospect and has live mail servers.",
          messagesUpdated: persisted.messagesUpdated,
          greetingUpdated: persisted.greetingUpdated,
          huntSummary,
        };
      }
    }
  }

  const ranked = rankEmailCandidates(evidence, {
    contactName: lead.contact_name ?? null,
    role: lead.role ?? null,
    ownDomain: ownDomain || null,
  }).filter((candidate) => candidate.email !== previousEmail && !excludedSet.has(candidate.email));

  for (const candidate of ranked) {
    if (Date.now() > deadline + 2_000) break;
    if (await isAddressSuppressed(candidate.email, lead, input.ownerId)) continue;
    const mx = await lookupMx(candidate.email, { skipDns: input.skipDns === true });
    if (!mx.ok) continue;
    const verdict = input.mailboxVerifier
      ? await input.mailboxVerifier(candidate.email).catch(() => "unknown" as MailboxVerdict)
      : await verifyMailboxWithApi(candidate.email);
    if (verdict === "invalid") continue;

    const source = sourceFor(candidate.via === "public_web_exact" ? "public_web_exact" : "live_site");
    const persisted = persist
      ? await persistRecoveredEmail({
          ownerId: input.ownerId,
          lead,
          previousEmail,
          email: candidate.email,
          source,
          evidenceUrl: candidate.url,
        })
      : { messagesUpdated: 0, greetingUpdated: false };

    return {
      ok: true,
      email: candidate.email,
      previousEmail,
      recovered: true,
      source: source as RecoveredSource,
      evidenceUrl: candidate.url,
      reason: "Auto-updated recipient to verified email found on website",
      messagesUpdated: persisted.messagesUpdated,
      greetingUpdated: persisted.greetingUpdated,
      huntSummary,
    };
  }

  const persistOwnerScope = input.ownerId ?? lead.owner_id ?? null;
  if (persist && lead.id && supabaseServer && persistOwnerScope) {
    try {
      await supabaseServer
        .from("leads")
        .update({ email_verified: false, updated_at: new Date().toISOString() } as never)
        .eq("id", lead.id)
        .eq("owner_id", persistOwnerScope);
    } catch {
      /* best-effort */
    }
  }

  return {
    ok: false,
    email: previousEmail || null,
    previousEmail,
    recovered: false,
    reason: NOT_FOUND_REASON,
    huntSummary,
  };
}
