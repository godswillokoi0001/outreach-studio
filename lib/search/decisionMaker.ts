/**
 * Deep decision-maker discovery and the one deterministic greeting resolver.
 *
 * Two rules drive this module:
 *   1. A greeting may only ever name a person we can point at on a public page
 *      (or an entity-gated search result) — never scraped navigation text.
 *   2. Whatever happens, `resolveAppropriateGreeting` returns a protocol-valid
 *      greeting, so a salutation can never be the reason a save fails.
 *
 * Pass A crawls the prospect's own domain ($0): homepage, sitemap and the
 * leadership/about pages that churches and clinics actually use. Pass B is a
 * targeted public search, accepted only when the result unambiguously matches
 * the exact organisation AND its city or domain.
 */

import { sanitizeContactName } from "../contact-name";
import { supabaseServer } from "../supabase-server";
import { WebSearchService } from "./webSearch";

/* ------------------------------------------------------------------ */
/* Types                                                              */
/* ------------------------------------------------------------------ */

export type DecisionMakerMethod = "own_domain" | "web_search" | "none";

export interface DecisionMakerEvidence {
  /** Public page the name was read from. */
  sourceUrl: string;
  /** Short matched snippet, so a human can audit the greeting later. */
  quote: string;
}

export interface DecisionMakerResult {
  name: string | null;
  title: string | null;
  verified: boolean;
  evidence: DecisionMakerEvidence | null;
  sourceUrl: string;
  method: DecisionMakerMethod;
  /** Pages actually fetched, for the Studio's transparent proof line. */
  pagesChecked: string[];
}

export interface FindDecisionMakerInput {
  business?: string | null;
  website?: string | null;
  email?: string | null;
  location?: string | null;
  /** When present, a verified name is written back to this lead row. */
  ownerId?: string | null;
  leadId?: string | null;
  fetchImpl?: typeof fetch;
  /** Injectable search so the resolver is testable without a provider. */
  searchImpl?: (query: string) => Promise<Array<{ title: string; url: string; snippet: string }>>;
  timeoutMs?: number;
  maxPages?: number;
}

/* ------------------------------------------------------------------ */
/* Constants                                                          */
/* ------------------------------------------------------------------ */

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/** High-value pages where a church/clinic/business actually names its leaders. */
export const LEADERSHIP_PATHS = [
  "/staff",
  "/our-staff",
  "/leadership",
  "/leaders",
  "/pastors",
  "/pastor",
  "/meet-the-pastor",
  "/about",
  "/about-us",
  "/who-we-are",
  "/team",
  "/our-team",
  "/clergy",
  "/elders",
  "/ministry-team",
  "/contact",
] as const;

const LEADERSHIP_PATH_RE =
  /\/(?:staff|leadership|leaders|pastors?|meet-the-pastor|about(?:-us)?|who-we-are|team|our-team|clergy|elders|ministry-team|contact|people|directory)(?:\/|$)/i;

/** Leadership titles, longest first so "Senior Pastor" wins over "Pastor". */
const LEADERSHIP_TITLES = [
  "senior pastor",
  "lead pastor",
  "associate pastor",
  "executive pastor",
  "teaching pastor",
  "youth pastor",
  "worship pastor",
  "managing director",
  "managing partner",
  "practice manager",
  "chief executive",
  "principal",
  "president",
  "founder",
  "co-founder",
  "owner",
  "reverend",
  "minister",
  "pastor",
  "father",
  "priest",
  "ceo",
  "dr",
  "doctor",
  "rev",
] as const;

const TITLE_PATTERN = LEADERSHIP_TITLES.map((title) => title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");

/** Ranked so a Senior Pastor beats a generic "Team Member". */
const TITLE_SCORE: Array<[RegExp, number]> = [
  [/\bsenior pastor\b/i, 100],
  [/\blead pastor\b/i, 96],
  [/\b(?:executive|teaching) pastor\b/i, 94],
  [/\bassociate pastor\b/i, 90],
  [/\bpastor\b/i, 88],
  [/\b(?:reverend|rev\.?)\b/i, 84],
  [/\bminister\b/i, 80],
  [/\b(?:father|priest)\b/i, 78],
  [/\bfounder\b/i, 72],
  [/\b(?:owner|proprietor)\b/i, 68],
  [/\b(?:ceo|chief executive)\b/i, 64],
  [/\bmanaging director\b/i, 62],
  [/\b(?:principal|president|managing partner)\b/i, 58],
  [/\b(?:dr|doctor|dds|dmd|md|phd)\b/i, 52],
];

/** Words that can never be a person's name, even on a staff page. */
const GENERIC_NAME_TOKENS = new Set([
  "pastor",
  "prospect",
  "unnamed",
  "verified",
  "google",
  "listing",
  "unknown",
  "none",
  "null",
  "n",
  "a",
  "team",
  "staff",
  "office",
  "admin",
  "church",
  "ministry",
  "ministries",
  "leadership",
  "clergy",
  "elders",
  "deacon",
  "deacons",
  "welcome",
  "home",
  "contact",
  "about",
  "directions",
  "map",
  "menu",
  "visit",
  "find",
  "read",
  "more",
  "meet",
  "our",
  "the",
]);

const FREEMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "yahoo.co.uk",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "icloud.com",
  "me.com",
  "aol.com",
  "protonmail.com",
  "proton.me",
]);

const ORG_STOPWORDS = new Set(["the", "of", "and", "for", "at", "in", "on", "to", "a", "an", "our", "your"]);

/* ------------------------------------------------------------------ */
/* Small helpers                                                      */
/* ------------------------------------------------------------------ */

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function visibleText(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function hostOf(raw: string | null | undefined): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  try {
    return new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`).hostname
      .replace(/^www\./i, "")
      .toLowerCase();
  } catch {
    return "";
  }
}

function normaliseWebsite(raw: string | null | undefined): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  return /^https?:\/\//i.test(value) ? value : `https://${value}`;
}

function websiteFromEmail(email: string | null | undefined): string {
  const at = String(email ?? "").lastIndexOf("@");
  if (at <= 0) return "";
  const domain = String(email).slice(at + 1).trim().toLowerCase();
  if (!domain.includes(".") || FREEMAIL_DOMAINS.has(domain)) return "";
  return `https://${domain}`;
}

function wordTokens(value: string | null | undefined): string[] {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9'\s-]/g, " ")
    .split(/\s+/)
    .map((token) => token.replace(/^['-]+|['-]+$/g, ""))
    .filter(Boolean);
}

/** Distinctive words of an organisation name ("Adams Presbyterian Church"). */
function orgWords(business: string | null | undefined): string[] {
  return Array.from(
    new Set(
      wordTokens(business).filter(
        (token) => token.length >= 3 && !ORG_STOPWORDS.has(token) && !/^\d+$/.test(token),
      ),
    ),
  );
}

function capitalise(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

/* ------------------------------------------------------------------ */
/* Polluted name filter                                               */
/* ------------------------------------------------------------------ */

/**
 * True when scraped text is navigation, a placeholder, or the organisation's
 * own name rather than a person. Deliberately strict: a false negative costs a
 * "Hi there,"; a false positive greets a stranger with "Hi Pastor Directions".
 */
export function isPollutedPersonName(raw: string | null | undefined, business?: string | null): boolean {
  const cleaned = sanitizeContactName(raw, { companyName: business }).name;
  if (!cleaned) return true;
  const tokens = wordTokens(cleaned);
  if (tokens.length === 0 || tokens.length > 2) return true;
  const org = new Set(orgWords(business));
  return tokens.some((token) => GENERIC_NAME_TOKENS.has(token) || org.has(token));
}

/** The clean 1-2 word person name, or null when the text is polluted. */
export function cleanPersonName(raw: string | null | undefined, business?: string | null): string | null {
  if (isPollutedPersonName(raw, business)) return null;
  const cleaned = sanitizeContactName(raw, { companyName: business }).name;
  if (!cleaned) return null;
  return cleaned
    .split(/\s+/)
    .slice(0, 2)
    .map((token) => capitalise(token.toLowerCase()))
    .join(" ");
}

export function titleScore(title: string | null | undefined): number {
  const value = String(title ?? "");
  for (const [pattern, score] of TITLE_SCORE) if (pattern.test(value)) return score;
  return 0;
}

/* ------------------------------------------------------------------ */
/* Pass A — extracting leaders from the prospect's own pages          */
/* ------------------------------------------------------------------ */

export interface RawDecisionMaker {
  name: string;
  title: string;
  sourceUrl: string;
  quote: string;
  score: number;
}

/** JSON-LD Person/employee entries carry clean names and job titles. */
function jsonLdPeople(html: string, pageUrl: string, business: string | null): RawDecisionMaker[] {
  const out: RawDecisionMaker[] = [];
  const scriptRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const record = node as Record<string, unknown>;
    if (Array.isArray(record["@graph"])) visit(record["@graph"]);
    const type = String(record["@type"] ?? "").toLowerCase();
    if (type.includes("person") && typeof record.name === "string") {
      const name = cleanPersonName(record.name, business);
      const title =
        typeof record.jobTitle === "string"
          ? record.jobTitle
          : typeof record.description === "string"
            ? record.description
            : "";
      const score = titleScore(title);
      if (name && score > 0) {
        out.push({
          name,
          title: title.trim().slice(0, 80),
          sourceUrl: pageUrl,
          quote: `${name} — ${title.trim().slice(0, 80)}`,
          score,
        });
      }
    }
    for (const field of ["founder", "founders", "employee", "employees", "director"]) {
      if (record[field]) visit(record[field]);
    }
  };
  while ((match = scriptRe.exec(html)) !== null) {
    try {
      visit(JSON.parse(decodeEntities(match[1] ?? "")));
    } catch {
      /* malformed JSON-LD is ignored */
    }
  }
  return out;
}

/**
 * Read "Senior Pastor Lewis Adams" and "Lewis Adams, Senior Pastor" blocks.
 * The raw name is then filtered: navigation and the church name never survive.
 */
export function extractLeaderCandidates(
  html: string,
  pageUrl: string,
  business?: string | null,
): RawDecisionMaker[] {
  const out: RawDecisionMaker[] = [];
  const seen = new Set<string>();
  const text = visibleText(html);
  const namePattern = "([A-Z][a-z'.-]{1,20}(?:\\s+[A-Z][a-z'.-]{1,20}){0,2})";

  const push = (rawName: string, rawTitle: string, quote: string) => {
    const name = cleanPersonName(rawName, business);
    const score = titleScore(rawTitle);
    if (!name || score === 0) return;
    const key = name.toLowerCase();
    const existingIndex = out.findIndex((entry) => entry.name.toLowerCase() === key);
    if (existingIndex >= 0) {
      // "Rev. Mark Smith, Lead Pastor" matches twice; the senior title wins.
      if (score > out[existingIndex]!.score) {
        out[existingIndex] = {
          name,
          title: rawTitle.trim().slice(0, 80),
          sourceUrl: pageUrl,
          quote: quote.replace(/\s+/g, " ").trim().slice(0, 240),
          score,
        };
      }
      return;
    }
    seen.add(key);
    out.push({
      name,
      title: rawTitle.trim().slice(0, 80),
      sourceUrl: pageUrl,
      quote: quote.replace(/\s+/g, " ").trim().slice(0, 240),
      score,
    });
  };

  // "Senior Pastor Lewis" / "Rev. Dr. Mark Smith"
  const titleFirst = new RegExp(
    `\\b(${TITLE_PATTERN})\\.?\\s+${namePattern}(?=[\\s,.;:|–—-]|$)`,
    "gi",
  );
  let match: RegExpExecArray | null;
  while ((match = titleFirst.exec(text)) !== null) {
    push(match[2] ?? "", match[1] ?? "", match[0] ?? "");
  }

  // "Lewis Adams, Senior Pastor" / "Mark Smith — Lead Pastor"
  const nameFirst = new RegExp(
    `\\b${namePattern}\\s*(?:,|\\||–|—|-)\\s*(${TITLE_PATTERN})(?:[^\\n.;,]{0,30})`,
    "gi",
  );
  while ((match = nameFirst.exec(text)) !== null) {
    push(match[1] ?? "", match[2] ?? "", match[0] ?? "");
  }

  out.push(...jsonLdPeople(html, pageUrl, business ?? null));
  return out
    .sort((a, b) => b.score - a.score)
    .filter((entry, index, list) => list.findIndex((other) => other.name === entry.name) === index)
    .slice(0, 8);
}

/* ------------------------------------------------------------------ */
/* Entity gate for Pass B                                             */
/* ------------------------------------------------------------------ */

/**
 * Accept a search hit only when it names the exact organisation AND its city or
 * its own domain. This is what stops "Grace Church" in Ohio borrowing the
 * pastor of "Grace Church" in Texas.
 */
export function searchResultMatchesEntity(input: {
  business: string;
  location?: string | null;
  website?: string | null;
  title: string;
  url: string;
  snippet: string;
}): boolean {
  const haystack = `${input.title} ${input.snippet} ${input.url}`.toLowerCase();
  const words = orgWords(input.business);
  if (words.length === 0) return false;
  if (!words.every((word) => haystack.includes(word))) return false;

  const city = String(input.location ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
  if (city && city.length >= 3 && haystack.includes(city)) return true;

  const ownHost = hostOf(input.website);
  const hitHost = hostOf(input.url);
  if (ownHost && hitHost && (ownHost === hitHost || ownHost.endsWith(`.${hitHost}`) || hitHost.endsWith(`.${ownHost}`))) {
    return true;
  }
  // No city and no matching domain: the organisation-name match alone is not
  // enough to risk a wrong person.
  return false;
}

/* ------------------------------------------------------------------ */
/* Fetch helpers                                                      */
/* ------------------------------------------------------------------ */

async function fetchText(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": BROWSER_UA, Accept: "text/html,application/xhtml+xml,application/xml,text/plain" },
    });
    if (!response.ok) return "";
    return (await response.text()).slice(0, 300_000);
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

function leadershipLinksFrom(html: string, baseUrl: string): string[] {
  const out: string[] = [];
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return out;
  }
  const hrefRe = /href=["']([^"'#]+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = hrefRe.exec(html)) !== null) {
    const href = (match[1] ?? "").trim();
    if (!href || /^(?:mailto:|tel:|javascript:)/i.test(href)) continue;
    try {
      const url = new URL(href, base);
      if (url.hostname.replace(/^www\./, "") !== base.hostname.replace(/^www\./, "")) continue;
      if (!LEADERSHIP_PATH_RE.test(url.pathname)) continue;
      const clean = `${url.origin}${url.pathname}`.replace(/\/$/, "");
      if (clean === `${base.origin}${base.pathname}`.replace(/\/$/, "")) continue;
      if (!out.includes(clean)) out.push(clean);
    } catch {
      /* ignore invalid href */
    }
    if (out.length >= 6) break;
  }
  return out;
}

function sitemapLeadershipLinks(xml: string, origin: string): string[] {
  const out: string[] = [];
  const locRe = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
  let match: RegExpExecArray | null;
  while ((match = locRe.exec(xml)) !== null) {
    const raw = decodeEntities(match[1] ?? "").trim();
    try {
      const url = new URL(raw);
      if (url.origin !== origin) continue;
      if (!LEADERSHIP_PATH_RE.test(url.pathname)) continue;
      const clean = `${url.origin}${url.pathname}`.replace(/\/$/, "");
      if (!out.includes(clean)) out.push(clean);
    } catch {
      /* ignore invalid loc */
    }
    if (out.length >= 4) break;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Persistence                                                        */
/* ------------------------------------------------------------------ */

async function persistDecisionMaker(input: {
  ownerId?: string | null;
  leadId?: string | null;
  result: DecisionMakerResult;
}): Promise<void> {
  if (!input.ownerId || !input.leadId || !input.result.name || !supabaseServer) return;
  try {
    await supabaseServer
      .from("leads")
      .update({
        contact_name: input.result.name,
        role: input.result.title,
        contact_name_verified: true,
        contact_name_evidence: input.result.evidence,
      } as never)
      .eq("id", input.leadId)
      .eq("owner_id", input.ownerId);
  } catch {
    /* an older schema must never block the greeting */
  }
}

/* ------------------------------------------------------------------ */
/* Pass A + Pass B                                                    */
/* ------------------------------------------------------------------ */

/**
 * Find and verify the real decision maker. Pass A crawls the prospect's own
 * domain; only when that yields nothing does Pass B search, and a search hit is
 * accepted only through the entity gate above.
 */
export async function findAndVerifyDecisionMaker(
  input: FindDecisionMakerInput,
): Promise<DecisionMakerResult> {
  const business = String(input.business ?? "").trim();
  const website = normaliseWebsite(input.website) || websiteFromEmail(input.email);
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? 4_000;
  const maxPages = Math.max(2, Math.min(10, input.maxPages ?? 8));
  const pagesChecked: string[] = [];
  const none: DecisionMakerResult = {
    name: null,
    title: null,
    verified: false,
    evidence: null,
    sourceUrl: "",
    method: "none",
    pagesChecked,
  };

  /* Pass A — deep own-domain crawl ($0) */
  if (website) {
    const home = await fetchText(website, fetchImpl, timeoutMs);
    if (home) {
      pagesChecked.push(website);
      const candidates = extractLeaderCandidates(home, website, business);
      if (candidates[0]) {
        const best = candidates[0];
        const result: DecisionMakerResult = {
          name: best.name,
          title: best.title,
          verified: true,
          evidence: { sourceUrl: best.sourceUrl, quote: best.quote },
          sourceUrl: best.sourceUrl,
          method: "own_domain",
          pagesChecked,
        };
        await persistDecisionMaker({ ...input, result });
        return result;
      }

      let origin = "";
      try {
        origin = new URL(website).origin;
      } catch {
        origin = "";
      }

      const links = new Set<string>(leadershipLinksFrom(home, website));
      if (origin) {
        // A sitemap often lists /staff even when the homepage nav hides it.
        const sitemap = await fetchText(`${origin}/sitemap.xml`, fetchImpl, Math.min(timeoutMs, 3_000));
        for (const link of sitemapLeadershipLinks(sitemap, origin)) links.add(link);
      }
      for (const path of LEADERSHIP_PATHS) {
        if (!origin) break;
        links.add(`${origin}${path}`);
      }

      const queue = Array.from(links).filter((url) => url !== website).slice(0, maxPages);
      // Two small waves keep the crawl fast without hammering the prospect.
      for (let index = 0; index < queue.length; index += 4) {
        const wave = queue.slice(index, index + 4);
        const pages = await Promise.all(
          wave.map(async (url) => ({ url, html: await fetchText(url, fetchImpl, timeoutMs) })),
        );
        for (const page of pages) {
          if (!page.html) continue;
          pagesChecked.push(page.url);
          const found = extractLeaderCandidates(page.html, page.url, business)[0];
          if (found) {
            const result: DecisionMakerResult = {
              name: found.name,
              title: found.title,
              verified: true,
              evidence: { sourceUrl: found.sourceUrl, quote: found.quote },
              sourceUrl: found.sourceUrl,
              method: "own_domain",
              pagesChecked,
            };
            await persistDecisionMaker({ ...input, result });
            return result;
          }
        }
      }
    }
  }

  /* Pass B — entity-matched public search */
  if (business) {
    const city = String(input.location ?? "").split(",")[0]?.trim() ?? "";
    const domain = hostOf(website);
    const query = `"${business}"${city ? ` "${city}"` : domain ? ` "${domain}"` : ""} pastor OR leadership OR founder OR owner`;
    try {
      const results = input.searchImpl
        ? await input.searchImpl(query)
        : (await WebSearchService.search(query, { maxResults: 5 })).results;
      for (const hit of results) {
        if (
          !searchResultMatchesEntity({
            business,
            location: input.location,
            website,
            title: hit.title,
            url: hit.url,
            snippet: hit.snippet,
          })
        ) {
          continue;
        }
        const candidates = extractLeaderCandidates(
          `<p>${decodeEntities(hit.title)}. ${decodeEntities(hit.snippet)}</p>`,
          hit.url,
          business,
        );
        const best = candidates[0];
        if (!best) continue;
        const result: DecisionMakerResult = {
          name: best.name,
          title: best.title,
          verified: true,
          evidence: {
            sourceUrl: hit.url,
            quote: `${hit.title} — ${hit.snippet}`.replace(/\s+/g, " ").trim().slice(0, 240),
          },
          sourceUrl: hit.url,
          method: "web_search",
          pagesChecked,
        };
        await persistDecisionMaker({ ...input, result });
        return result;
      }
    } catch {
      /* search is best-effort; the safe greeting still applies */
    }
  }

  return none;
}

/* ------------------------------------------------------------------ */
/* Greeting resolver                                                  */
/* ------------------------------------------------------------------ */

const CLERGY_TITLE_RE =
  /\b(?:senior\s+pastor|lead\s+pastor|associate\s+pastor|executive\s+pastor|teaching\s+pastor|youth\s+pastor|worship\s+pastor|pastor|reverend|rev\.?|minister|clergy|father|priest)\b/i;

const DOCTOR_TITLE_RE = /\b(?:dr|doctor|dds|dmd|md|phd|professor|prof)\b/i;

const CHURCH_ORG_RE =
  /\b(?:church|chapel|parish|congregation|catholic|baptist|presbyterian|lutheran|methodist|anglican|episcopal|pentecostal|evangelical|ministry|ministries|assemblies\s+of\s+god|diocese|synagogue|mosque)\b/i;

const PASTORAL_INBOX_RE =
  /^(?:pastor|seniorpastor|senior\.pastor|leadpastor|lead\.pastor|rev|reverend|minister|clergy|father|priest|vicar|rabbi|imam)/i;

export interface GreetingInput {
  contactName?: string | null;
  /** `contact_title` from the lead record. */
  contactTitle?: string | null;
  role?: string | null;
  verified?: boolean | null;
  business?: string | null;
  email?: string | null;
  /** Explicit override; otherwise inferred from the organisation name/domain. */
  isChurch?: boolean | null;
}

/**
 * The only greeting the app may produce. Always protocol-valid:
 *   verified clergy   → "Hi Pastor Lewis,"
 *   verified doctor   → "Hi Dr. Patel,"
 *   verified person   → "Hi Sarah,"
 *   unknown + pastor@ → "Hi Pastor,"
 *   unknown otherwise → "Hi there,"
 */
export function resolveAppropriateGreeting(input: GreetingInput): string {
  const business = String(input.business ?? "").trim();
  const title = String(input.contactTitle ?? input.role ?? "").trim();
  const clean = cleanPersonName(input.contactName, business);
  const tokens = clean ? clean.split(/\s+/) : [];
  const first = tokens[0] ?? "";
  const last = tokens[tokens.length - 1] ?? "";
  const nameVerified = input.verified === true && Boolean(clean);

  if (nameVerified && CLERGY_TITLE_RE.test(title) && first) {
    return `Hi Pastor ${searchSafeFirst(first)},`;
  }
  if (nameVerified && DOCTOR_TITLE_RE.test(title) && last) {
    return `Hi Dr. ${searchSafeFirst(last)},`;
  }
  if (nameVerified && first) {
    return `Hi ${searchSafeFirst(first)},`;
  }

  const email = String(input.email ?? "").trim().toLowerCase();
  const localPart = email.includes("@") ? email.slice(0, email.lastIndexOf("@")) : "";
  const isChurch =
    input.isChurch ??
    (CHURCH_ORG_RE.test(business) ||
      CHURCH_ORG_RE.test(hostOf(input.email ? websiteFromEmail(input.email) : "")));

  if (isChurch && PASTORAL_INBOX_RE.test(localPart)) return "Hi Pastor,";
  return "Hi there,";
}

function searchSafeFirst(value: string): string {
  return capitalise(String(value ?? "").replace(/[^A-Za-z'.-]/g, ""));
}

const GREETING_LINE_RE = /^\s*(?:hi|hello|hey|dear|good morning|good afternoon)[^,\n!]{0,60}[,!]\s*/i;

/** Replace the opening salutation in place, or prepend a valid one. */
export function applyGreetingToBody(body: string, greeting: string): string {
  const source = String(body ?? "").replace(/\r\n/g, "\n").trimStart();
  const cleanGreeting = greeting.trim().endsWith(",") ? greeting.trim() : `${greeting.trim()},`;
  if (!source.trim()) return cleanGreeting;
  if (GREETING_LINE_RE.test(source)) return source.replace(GREETING_LINE_RE, `${cleanGreeting}\n\n`);
  return `${cleanGreeting}\n\n${source}`;
}
