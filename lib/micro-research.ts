/**
 * Micro-research before drafting and rewriting.
 *
 * A cold email written from an empty research record is the single biggest
 * source of generic, dishonest copy ("I noticed your website is slow" when
 * nobody ever opened the site). Before composing or rewriting we run a real,
 * cheap Layer-A check on the prospect's public site: live fetch, visible DOM
 * facts, HTTPS, viewport, copyright/CTA signals. Findings are persisted onto
 * the lead so the next draft and the UI both see the same verified evidence.
 *
 * When the site cannot be reached, the record is explicitly marked
 * `limited_public_info` so the model writes an honest observation-free note
 * instead of inventing website flaws.
 */

import { supabaseServer } from "./supabase-server";
import {
  isGuessedAddress,
  isJunkAddress,
  verifyOrRecoverRealEmail,
  type VerifyLeadLike,
} from "./email-verification/verifyAndRecover";
import { getLeadBouncedEmails } from "./send-failure";
import {
  assessEntityMatch,
  emailCompanyDomain,
  inferLeadWebsite,
  partitionIssuesByVerification,
} from "./research-evidence";
import { assessResearchCompleteness } from "./research-completeness";
import { buildResearchLeadPatch } from "./research-persist";
import { assessEmailGate } from "./email-gate";
import type { Lead, ResearchResult } from "./types";

export type MicroResearchStatus = "verified" | "limited_public_info";

export interface MicroResearchOutcome {
  status: MicroResearchStatus;
  reachable: boolean;
  httpStatus: number;
  finalUrl: string;
  title: string;
  https: boolean;
  hasViewport: boolean;
  websiteFacts: string[];
  findings: ResearchResult["findings"];
  auditEvidence: NonNullable<ResearchResult["audit_evidence"]>;
  hookCandidates: string[];
  /** Verified, quotable mission/craft facts for the warm opening line. */
  appreciationHooks: string[];
  /** Hooks with the exact page words they came from, for provenance. */
  appreciationHookEvidence: { hook: string; exactQuote: string }[];
  summary: string;
  confidence: number;
  /** When the site was checked (ISO timestamp). */
  checkedAt: string;
  /** True when the checked site does not plausibly belong to this lead. */
  entityMismatch: boolean;
  entityMismatchReason: string | null;
}


const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/** A stored research record is thin when it carries no observed evidence. */
export function isThinResearch(research?: ResearchResult | null): boolean {
  if (!research) return true;
  const hooks = research.personalized_hook_candidates ?? [];
  const audit = research.audit_evidence ?? [];
  const issues = research.verified_site_issues ?? [];
  const findings = research.findings ?? [];
  return (
    research.insufficient_data === true ||
    (hooks.length === 0 && audit.length === 0 && issues.length === 0 && findings.length === 0)
  );
}

/** Research older than this is re-checked before it can ground a new email. */
export const RESEARCH_MAX_AGE_MS = 30 * 24 * 60 * 60_000;

/** A stored record that was verified long ago is stale even when it is rich. */
export function isStaleResearch(lead: Pick<Lead, "research" | "research_at">): boolean {
  const at = lead.research_at ?? lead.research?.checked_at;
  if (!at) return false;
  const ts = Date.parse(at);
  return Number.isFinite(ts) && Date.now() - ts > RESEARCH_MAX_AGE_MS;
}

export function domainFromEmail(email?: string | null): string | null {
  return emailCompanyDomain(email);
}

/**
 * The site to inspect: the saved website, or (when that is missing) the
 * company domain of a work email. Freemail domains are never inspected.
 */
export function resolveLeadWebsite(lead: Pick<Lead, "website" | "email">): string | null {
  return inferLeadWebsite(lead);
}

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/g, "'")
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

export interface ParsedSite {
  title: string;
  description: string;
  heading: string;
  hasViewport: boolean;
  copyrightYear: number | null;
  hasPrimaryCta: boolean;
  hasContactLink: boolean;
  hasPhoneLink: boolean;
}

/** Pure Layer-A DOM extraction so the rules can be unit tested. */
export function analyseSiteHtml(html: string): ParsedSite {
  const source = html ?? "";
  const text = visibleText(source);
  const title =
    decodeEntities((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(source)?.[1] ?? "").trim()).slice(0, 180) ||
    (text.split(/[.!?]/)[0] ?? "").slice(0, 120);
  const description = decodeEntities(
    (/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i.exec(source)?.[1] ??
      /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i.exec(source)?.[1] ??
      "")
      .trim(),
  ).slice(0, 220);
  const heading = decodeEntities(
    (/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(source)?.[1] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
  ).slice(0, 160);
  const yearMatch = /(?:©|&copy;|copyright)\s*(?:[^0-9]{0,20})(20\d{2})/i.exec(text);
  return {
    title,
    description,
    heading,
    hasViewport: /<meta[^>]+name=["']viewport["']/i.test(source),
    copyrightYear: yearMatch ? Number(yearMatch[1]) : null,
    hasPrimaryCta:
      /(?:book (?:a |your )?(?:call|appointment|consultation)|schedule (?:a |your )?(?:call|appointment)|get started|request (?:a )?quote|free (?:consultation|quote|audit)|contact us|start (?:a )?project|buy now|add to cart)/i.test(
        text,
      ),
    hasContactLink: /href=["'][^"']*(?:contact|about)[^"']*["']/i.test(source),
    hasPhoneLink: /href=["']tel:/i.test(source),
  };
}

/** Legal/policy boilerplate is never an appreciation hook. */
const POLICY_PAGE_RE =
  /\b(?:privacy (?:policy|notice|statement)|cookie (?:policy|notice|statement)|cookies|gdpr|terms (?:of|and) (?:use|service)|terms & conditions|legal notice|disclaimer|accessibility statement|data protection (?:policy|notice|statement)|imprint|sitemap)\b/i;

/**
 * A raw `<title>`/SEO string ("X | Y", "X — Law Firms") is a keyword string,
 * not something a human says out loud. It must never reach an opener.
 */
export function isRawSeoTitle(value: string): boolean {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (text.length < 3 || text.length > 100) return true;
  if (/[|¦•·]/.test(text)) return true;
  if (/\s[-–—]\s/.test(text)) return true;
  return false;
}

/** True for privacy/cookie/GDPR/terms pages and their titles. */
export function isPolicyPageText(value: string): boolean {
  return POLICY_PAGE_RE.test(value ?? "");
}

/** A title or heading that is unusable as a human observation. */
export function isJunkTitle(value: string): boolean {
  return isRawSeoTitle(value) || isPolicyPageText(value);
}

/**
 * Turn scraped copy into a plain third-person observation, with no quotation
 * marks: the model must never paste site copy or a page title into an email.
 */
export function toPlainObservation(value: string): string {
  let text = decodeEntities(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:welcome to|at)\s+[^.!?]{2,70}[.!?:,]\s*/i, "")
    .replace(/\bwe(?:'re| are)\b/gi, "they are")
    .replace(/\bwe\b/gi, "they")
    .replace(/\bour\b/gi, "their")
    .replace(/\bus\b/gi, "them")
    .replace(/\s+/g, " ")
    .trim();
  if (text && !/[.!?]$/.test(text)) text = `${text}.`;
  return text;
}

const OBSERVATION_STOP_RE =
  /\b(?:broken|error|404|sorry|closed|coming soon|under construction|out of stock|maintenance|click here|read more|learn more|book now|sign up|add to cart)\b/i;

function isUsableObservation(text: string): boolean {
  if (text.length < 24 || text.length > 190) return false;
  if (isPolicyPageText(text) || OBSERVATION_STOP_RE.test(text)) return false;
  return text.split(/\s+/).filter(Boolean).length >= 5;
}

/** A short heading is turned into a sentence instead of pasted as a fragment. */
function headingObservation(value: string): string {
  const text = decodeEntities(value ?? "").replace(/\s+/g, " ").trim();
  if (!text || isJunkTitle(text)) return "";
  const words = text.split(/\s+/).filter(Boolean).length;
  if (words >= 5) return text;
  if (words >= 2 && !/^(?:home|menu|about us|contact us|our services)$/i.test(text)) {
    return `Their work centres on ${text.toLowerCase()}`;
  }
  return "";
}

/**
 * Pull verifiable appreciation material straight from the page: the meta
 * description, real sentence-like headings and mission/program sentences.
 *
 * Hooks are deliberately NOT built from raw `<title>` tags, SEO strings
 * ("… | Law Firms"), privacy/cookie/GDPR/terms pages, or quoted site copy:
 * that is what produced openers like "Your page on processing special
 * category personal data of clients—law firms really showcases deep
 * expertise." Everything returned is readable plain English about what the
 * organisation actually does and who it serves.
 */
/**
 * Visitor-facing slogans (“You are welcome here”, “Join us for Sunday Worship”)
 * are written for the prospect's congregation, never for a cold email. They
 * must never become an appreciation hook, or the writer ends up parroting the
 * homepage back at them.
 */
const VISITOR_SLOGAN_RE =
  /\b(you are welcome here|you'?re welcome here|all are welcome|come as you are|join us (?:this|every|each|for|on)|we invite you to|welcome home|plan your visit|visit us (?:this|every)|sunday worship|service times?)\b/i;

export function isVisitorSlogan(text: string): boolean {
  return VISITOR_SLOGAN_RE.test(String(text ?? ""));
}

export interface AppreciationHookEvidence {
  hook: string;
  /** Exact words from the page the hook was derived from (never paraphrased). */
  exactQuote: string;
}

export function extractAppreciationHooksWithEvidence(
  html: string,
  parsed: ParsedSite,
): AppreciationHookEvidence[] {
  const hooks: AppreciationHookEvidence[] = [];
  const seen = new Set<string>();
  const push = (value: string) => {
    const text = toPlainObservation(value);
    if (!isUsableObservation(text) || isVisitorSlogan(text)) return;
    const key = text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (seen.has(key)) return;
    seen.add(key);
    hooks.push({ hook: text, exactQuote: decodeEntities(value).replace(/\s+/g, " ").trim() });
  };

  // 1) The meta description is written for humans; the <title> is written for
  //    search engines. Only the former is safe to build appreciation from.
  if (parsed.description && !isPolicyPageText(parsed.description)) {
    push(parsed.description);
  }

  // 2) The H1, only when it is a real observation rather than an SEO/policy
  //    page name.
  if (parsed.heading) {
    const observation = headingObservation(parsed.heading);
    if (observation) {
      const before = hooks.length;
      push(observation);
      if (hooks.length > before) hooks[hooks.length - 1].exactQuote = parsed.heading;
    }
  }

  // 3) Section headings that describe what they actually do.
  for (const match of (html ?? "").matchAll(/<h[23][^>]*>([\s\S]{0,200}?)<\/h[23]>/gi)) {
    const text = decodeEntities((match[1] ?? "").replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
    if (text.length < 4 || /^(?:menu|home|contact|login|search)$/i.test(text)) continue;
    const observation = headingObservation(text);
    if (observation) {
      const before = hooks.length;
      push(observation);
      if (hooks.length > before) hooks[hooks.length - 1].exactQuote = text;
    }
    if (hooks.length >= 5) break;
  }

  // 4) Mission/program sentences from the visible copy.
  const APPRECIATION_RE =
    /\b(?:mission|vision|values?|serve|serving|community|families|children|students|youth|worship|ministr(?:y|ies)|programs?|outreach|volunteers?|donors?|clients?|patients?|craft|handmade|speciali[sz](?:e|ed|ing)|award|celebrat(?:e|ing)|since\s+(?:19|20)\d{2}|years? of)\b/i;
  const sentences = visibleText(html ?? "")
    .split(/(?<=[.!?])\s+|\.\s+/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const sentence of sentences) {
    if (!APPRECIATION_RE.test(sentence)) continue;
    push(sentence);
    if (hooks.length >= 6) break;
  }

  return hooks.slice(0, 6);
}

export function extractAppreciationHooks(html: string, parsed: ParsedSite): string[] {
  return extractAppreciationHooksWithEvidence(html, parsed).map((item) => item.hook);
}

export interface MicroResearchInput {
  business?: string | null;
  website?: string | null;
  email?: string | null;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  nowYear?: number;
  timeoutMs?: number;
  /** Internal pages to check after the homepage (about/services/contact…). */
  maxInternalPages?: number;
}

const INTERNAL_PAGE_RE = /(?:^|\/)(?:about|about-us|services|service|what-we-do|contact|contact-us|book|booking|appointments|menu|pricing)(?:\/|$|\.)/i;

/** Up to `max` same-host links worth inspecting beyond the homepage. */
export function internalPageLinks(html: string, baseUrl: string, max = 3): string[] {
  const out: string[] = [];
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return out;
  }
  for (const match of (html ?? "").matchAll(/href=["']([^"'#]+)["']/gi)) {
    const href = (match[1] ?? "").trim();
    if (!href || /^(?:mailto:|tel:|javascript:)/i.test(href)) continue;
    let url: URL;
    try {
      url = new URL(href, base);
    } catch {
      continue;
    }
    if (url.hostname.replace(/^www\./, "") !== base.hostname.replace(/^www\./, "")) continue;
    if (!INTERNAL_PAGE_RE.test(url.pathname)) continue;
    const clean = `${url.origin}${url.pathname}`.replace(/\/$/, "");
    if (clean === `${base.origin}${base.pathname}`.replace(/\/$/, "")) continue;
    if (!out.includes(clean)) out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

export interface InternalPageResult {
  url: string;
  status: number;
  ok: boolean;
}

/**
 * Check up to four real pages. A 404/5xx on /about or /contact is a concrete,
 * verifiable defect a first line can honestly reference.
 */
export async function inspectInternalPages(input: {
  html: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
  maxPages?: number;
  timeoutMs?: number;
}): Promise<InternalPageResult[]> {
  const links = internalPageLinks(input.html, input.baseUrl, Math.max(0, Math.min(3, input.maxPages ?? 3)));
  const fetchImpl = input.fetchImpl ?? fetch;
  const results: InternalPageResult[] = [];
  for (const url of links) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 3_500);
    try {
      const response = await fetchImpl(url, {
        redirect: "follow",
        signal: controller.signal,
        headers: { "User-Agent": BROWSER_UA, Accept: "text/html,application/xhtml+xml" },
      });
      results.push({ url, status: response.status, ok: response.status >= 200 && response.status < 400 });
    } catch {
      results.push({ url, status: 0, ok: false });
    } finally {
      clearTimeout(timer);
    }
  }
  return results;
}

/**
 * Fetch and analyse a prospect's public site. Never throws: an unreachable or
 * missing site returns an explicit `limited_public_info` outcome.
 */
export async function microResearchSite(input: MicroResearchInput): Promise<MicroResearchOutcome> {
  const nowYear = input.nowYear ?? new Date().getFullYear();
  const checkedAt = new Date().toISOString();
  const website = resolveLeadWebsite({ website: input.website ?? null, email: input.email ?? null });

  if (!website) {
    return {
      status: "limited_public_info",
      reachable: false,
      httpStatus: 0,
      finalUrl: "",
      title: "",
      https: false,
      hasViewport: false,
      websiteFacts: [],
      findings: [],
      auditEvidence: [],
      hookCandidates: [],
      appreciationHooks: [],
      appreciationHookEvidence: [],
      summary:
        "No public website was available for this prospect, so no website observations were made. Write an honest, respectful note without inventing site flaws.",
      confidence: 30,
      checkedAt,
      entityMismatch: false,
      entityMismatchReason: null,
    };
  }

  const fetchImpl = input.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs ?? 4_800);
  let html = "";
  let httpStatus = 0;
  let finalUrl = website;
  let https = website.toLowerCase().startsWith("https://");
  try {
    const response = await fetchImpl(website, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml",
      },
    });
    httpStatus = response.status;
    finalUrl = response.url || website;
    https = finalUrl.toLowerCase().startsWith("https://");
    if (response.ok) {
      html = (await response.text()).slice(0, 300_000);
    }
  } catch {
    html = "";
  } finally {
    clearTimeout(timeout);
  }

  const reachable = Boolean(html) && httpStatus >= 200 && httpStatus < 400;
  if (!reachable) {
    return {
      status: "limited_public_info",
      reachable: false,
      httpStatus,
      finalUrl,
      title: "",
      https,
      hasViewport: false,
      websiteFacts: [],
      findings: [],
      auditEvidence: [],
      hookCandidates: [],
      appreciationHooks: [],
      appreciationHookEvidence: [],
      summary: `The prospect's website (${website}) could not be reached during a live check (HTTP ${httpStatus || "no response"}). Use only public directory facts; do not claim anything about the site.`,
      confidence: 35,
      checkedAt,
      entityMismatch: false,
      entityMismatchReason: null,
    };
  }

  const parsed = analyseSiteHtml(html);
  const websiteFacts: string[] = [];
  const findings: ResearchResult["findings"] = [];
  const auditEvidence: NonNullable<ResearchResult["audit_evidence"]> = [];

  // A broken /about or /contact page is a real, citable defect — never a guess.
  const internalPages = await inspectInternalPages({
    html,
    baseUrl: finalUrl,
    fetchImpl: input.fetchImpl,
    maxPages: input.maxInternalPages ?? 3,
  });
  const brokenPages = internalPages.filter((page) => !page.ok);
  for (const page of brokenPages.slice(0, 2)) {
    findings.push({
      area: "Navigation",
      observation: `An internal page (${page.url}) did not load.`,
      severity: "medium",
      evidence: `Fetched ${page.url} and received HTTP ${page.status || "no response"}.`,
    });
    auditEvidence.push({
      evidence_type: "dom_visible",
      issue: `Broken internal page (${new URL(page.url).pathname})`,
      proof: `${page.url} returned HTTP ${page.status || "no response"} during a live check.`,
      source_url: page.url,
      checked_at: checkedAt,
      verification: "verified",
    });
  }
  if (internalPages.some((page) => page.ok)) {
    websiteFacts.push(
      `Internal pages checked: ${internalPages.map((p) => `${new URL(p.url).pathname} (${p.status || "no response"})`).join(", ")}.`,
    );
  }

  websiteFacts.push(`Live site reachable at ${finalUrl} (HTTP ${httpStatus}).`);
  // SEO/legal titles are dropped entirely so they can never be pasted into a
  // draft as "Your page on …".
  if (parsed.title && !isJunkTitle(parsed.title)) websiteFacts.push(`Page title: ${parsed.title}.`);
  if (parsed.heading) websiteFacts.push(`Main heading: ${parsed.heading}.`);
  if (parsed.description) websiteFacts.push(`Meta description: ${parsed.description}.`);
  websiteFacts.push(https ? "Served over HTTPS." : "Served over plain HTTP (no TLS).");
  websiteFacts.push(parsed.hasViewport ? "Declares a mobile viewport." : "No mobile viewport meta tag.");

  if (!https) {
    findings.push({
      area: "Security",
      observation: "Site loads over plain HTTP.",
      severity: "medium",
      evidence: `Fetched ${finalUrl} without TLS.`,
    });
    auditEvidence.push({
      evidence_type: "dom_visible",
      issue: "No HTTPS on the public site",
      proof: `${finalUrl} responded over http:// during a live check.`,
      source_url: finalUrl,
      checked_at: checkedAt,
      verification: "verified",
    });
  }
  if (!parsed.hasViewport) {
    findings.push({
      area: "Mobile",
      observation: "No viewport meta tag, so the page is not mobile-optimised.",
      severity: "high",
      evidence: "The served HTML has no <meta name=\"viewport\">.",
    });
    auditEvidence.push({
      evidence_type: "dom_visible",
      issue: "Missing mobile viewport",
      proof: "Live HTML contained no viewport meta tag.",
      source_url: finalUrl,
      checked_at: checkedAt,
      verification: "verified",
    });
  }
  if (parsed.copyrightYear && parsed.copyrightYear < nowYear - 1) {
    findings.push({
      area: "Freshness",
      observation: `Footer copyright is dated ${parsed.copyrightYear}, so the site looks stale.`,
      severity: "low",
      evidence: `Visible copyright year ${parsed.copyrightYear} against current year ${nowYear}.`,
    });
    auditEvidence.push({
      evidence_type: "dom_visible",
      issue: `Outdated copyright (${parsed.copyrightYear})`,
      proof: `Footer shows © ${parsed.copyrightYear}.`,
      source_url: finalUrl,
      checked_at: checkedAt,
      exact_quote: `© ${parsed.copyrightYear}`,
      verification: "verified",
    });
  }
  if (!parsed.hasPrimaryCta) {
    findings.push({
      area: "Conversion",
      observation: "No clear primary call to action was visible on the landing page.",
      severity: "medium",
      evidence: "Checked visible text for booking, quote, consultation or contact CTA wording.",
    });
    auditEvidence.push({
      evidence_type: "dom_visible",
      issue: "No obvious primary CTA",
      proof: "Landing page visible text had no booking/quote/consultation CTA.",
      source_url: finalUrl,
      checked_at: checkedAt,
      verification: "verified",
    });
  }
  if (!parsed.hasContactLink) {
    findings.push({
      area: "Navigation",
      observation: "No contact/about navigation link was found in the page HTML.",
      severity: "low",
      evidence: "No href containing contact or about was present.",
    });
  }

  const appreciationHookEvidence = extractAppreciationHooksWithEvidence(html, parsed);
  const appreciationHooks = appreciationHookEvidence.map((item) => item.hook);

  const hookCandidates: string[] = [];
  if (parsed.heading && !isJunkTitle(parsed.heading) && parsed.heading.length >= 8) {
    hookCandidates.push(`Their site leads with "${parsed.heading.slice(0, 90)}".`);
  }
  if (parsed.description && !isPolicyPageText(parsed.description) && parsed.description.length >= 20) {
    hookCandidates.push(`They describe themselves as: ${parsed.description.slice(0, 120)}.`);
  }
  if (auditEvidence[0]) {
    hookCandidates.push(`Verified site observation: ${auditEvidence[0].issue.toLowerCase()}.`);
  }

  const entity = assessEntityMatch({
    business: input.business,
    email: input.email,
    siteUrl: finalUrl,
    siteTitle: parsed.title,
    siteHeading: parsed.heading,
    siteText: visibleText(html).slice(0, 6_000),
  });
  const entityMismatch = entity.status === "mismatch";

  return {
    // A reachable site that belongs to somebody else is not verified
    // research for this lead, however clean the fetch was.
    status: entityMismatch ? "limited_public_info" : "verified",
    reachable: true,
    httpStatus,
    finalUrl,
    title: parsed.title,
    https,
    hasViewport: parsed.hasViewport,
    websiteFacts,
    findings,
    auditEvidence,
    hookCandidates,
    appreciationHooks,
    appreciationHookEvidence,
    summary:
      [
        parsed.description && !isPolicyPageText(parsed.description)
          ? toPlainObservation(parsed.description)
          : "",
        parsed.heading && !isJunkTitle(parsed.heading)
          ? `Homepage headline: ${toPlainObservation(parsed.heading)}`
          : "",
      ]
        .filter(Boolean)
        .join(" ")
        .slice(0, 600) || `Live site verified at ${finalUrl}.`,
    confidence: entityMismatch ? 30 : auditEvidence.length > 0 ? 78 : 62,
    checkedAt,
    entityMismatch,
    entityMismatchReason: entityMismatch ? entity.reason : null,
  };
}

/** Merge a fresh micro-research outcome into any previously stored research. */
export function mergeMicroResearch(
  previous: ResearchResult | null | undefined,
  outcome: MicroResearchOutcome,
  lead: Pick<Lead, "business" | "industry" | "location"> &
    Partial<Pick<Lead, "email" | "email_norm" | "email_verified" | "do_not_contact" | "status">>,
): ResearchResult {
  const base: ResearchResult = previous ?? {
    business_name_confirmed: Boolean(lead.business),
    industry: lead.industry ?? "",
    summary: "",
    website_status: "not_checked",
    website_facts: [],
    verified_facts: [],
    findings: [],
    inferences: [],
    opportunities: [],
    recommended_angle: "",
    confidence: 0,
    insufficient_data: true,
    notes: "",
  };

  const websiteStatus: ResearchResult["website_status"] =
    outcome.status === "limited_public_info"
      ? outcome.httpStatus > 0
        ? "unreachable"
        : "no_site_known"
      : "reachable";

  // Two distinct buckets: warm appreciation material never doubles as a problem.
  // Issues without a real source URL + timestamp (legacy records, model
  // observations) are downgraded to needs-check, never labelled verified.
  const allIssues: NonNullable<ResearchResult["verified_site_issues"]> = [
    ...(base.verified_site_issues ?? []),
    ...(base.unverified_site_issues ?? []),
    ...outcome.auditEvidence.map((e) => ({
      category:
        e.evidence_type === "broken_link"
          ? ("broken_link" as const)
          : e.evidence_type === "lighthouse"
            ? ("performance_mobile" as const)
            : ("layout_visual" as const),
      issue: e.issue,
      fix: "Fix the verified issue on the live page",
      evidence_type:
        e.evidence_type === "broken_link"
          ? ("http_status" as const)
          : e.evidence_type === "lighthouse"
            ? ("lighthouse" as const)
            : e.evidence_type === "vision_screenshot"
              ? ("vision_screenshot" as const)
              : ("dom_verified" as const),
      proof: e.proof,
      source_url: e.source_url,
      checked_at: e.checked_at,
      exact_quote: e.exact_quote,
      verification: e.verification,
    })),
  ];
  const deduped = Array.from(
    new Map(allIssues.map((issue) => [`${issue.category}:${issue.issue.toLowerCase()}`, issue])).values(),
  );
  const partitioned = partitionIssuesByVerification(
    outcome.entityMismatch
      ? deduped.map((issue) => ({ ...issue, verification: "unverified" as const }))
      : deduped,
  );
  const verifiedIssues = partitioned.verified.slice(0, 8);
  const unverifiedIssues = partitioned.unverified.slice(0, 8);

  const merged: ResearchResult = {
    ...base,
    business_name_confirmed: base.business_name_confirmed || Boolean(lead.business),
    industry: base.industry || lead.industry || "",
    summary: base.summary && !isThinResearch(base) ? base.summary : outcome.summary,
    website_status: websiteStatus,
    website_facts: Array.from(new Set([...(base.website_facts ?? []), ...outcome.websiteFacts])).slice(0, 12),
    findings: [...(base.findings ?? []), ...outcome.findings].slice(0, 10),
    verified_site_issues: verifiedIssues,
    unverified_site_issues: unverifiedIssues,
    entity_mismatch: outcome.entityMismatch,
    entity_mismatch_reason: outcome.entityMismatchReason,
    opportunity_findings: verifiedIssues,
    appreciation_hooks: Array.from(
      new Set([...(base.appreciation_hooks ?? []), ...outcome.appreciationHooks]),
    )
      .filter((hook) => !isVisitorSlogan(hook))
      .slice(0, 6),
    provenance: [
      ...(base.provenance ?? []),
      ...(outcome.entityMismatch
        ? []
        : outcome.appreciationHookEvidence.map((item) => ({
            field: "appreciation_hook" as const,
            value: item.hook,
            source_url: outcome.finalUrl,
            source_type: "official_site" as const,
            exact_quote: item.exactQuote,
            confidence: "verified" as const,
            checked_at: outcome.checkedAt,
          }))),
    ].slice(0, 24),
    personalized_hook_candidates: Array.from(
      new Set([...(base.personalized_hook_candidates ?? []), ...outcome.hookCandidates]),
    ).slice(0, 6),
    audit_evidence: [...((base.audit_evidence as NonNullable<ResearchResult["audit_evidence"]>) ?? []), ...outcome.auditEvidence].slice(
      0,
      6,
    ),
    recommended_angle:
      base.recommended_angle ||
      (outcome.auditEvidence[0]
        ? `Lead with the verified ${outcome.auditEvidence[0].issue.toLowerCase()} and a concrete fix.`
        : "Lead with a specific observation about their business, not generic praise."),
    confidence: Math.max(base.confidence ?? 0, outcome.confidence),
    insufficient_data: outcome.status === "limited_public_info",
    research_status: "limited_public_info",
    notes: [base.notes, outcome.summary].filter(Boolean).join("\n").slice(0, 1_500),
    checked_at: outcome.checkedAt,
    // Current run replaces stale gaps/flags; otherwise fixed evidence
    // stayed incomplete because the old record said it was missing.
    missing_data: [],
    needs_manual_research:
      verifiedIssues.length === 0 &&
      (outcome.appreciationHooks.length === 0 || outcome.entityMismatch),
    manual_research_reason:
      verifiedIssues.length === 0 &&
      (outcome.appreciationHooks.length === 0 || outcome.entityMismatch)
        ? outcome.entityMismatchReason ??
          "No verifiable public facts were found in this check; verify a hook manually before drafting."
        : null,
    contact_verification_status:
      typeof lead.email_verified === "boolean"
        ? assessEmailGate(lead).verified
          ? "Verified"
          : "Needs Contact Verification"
        : base.contact_verification_status,
  };
  // "Verified" is earned by completeness + sourced evidence + entity match,
  // never by the fetch merely succeeding.
  const completeness = assessResearchCompleteness({ research: merged, researchAt: outcome.checkedAt });
  return {
    ...merged,
    research_status: completeness.complete ? "verified" : "limited_public_info",
    missing_data: completeness.complete ? [] : completeness.missing,
  };
}

/**
 * Run micro-research for a lead when its research is thin, persist the verified
 * findings, and return the enriched lead. Best-effort persistence: a mirror
 * table without the research columns must never block drafting.
 */
export async function ensureLeadMicroResearch(
  ownerId: string,
  lead: Lead,
  options?: { forceRefresh?: boolean; persist?: boolean },
): Promise<Lead> {
  let activeLead = lead;
  const needsResearch =
    Boolean(options?.forceRefresh) ||
    isThinResearch(activeLead.research) ||
    isStaleResearch(activeLead);
  const emailNeedsCheck =
    !activeLead.email ||
    isJunkAddress(activeLead.email) ||
    isGuessedAddress(activeLead.email, activeLead.email_source) ||
    activeLead.status === "bounced" ||
    getLeadBouncedEmails(activeLead).length > 0;

  if (!needsResearch && !emailNeedsCheck) {
    return activeLead;
  }

  if (options?.persist !== false && activeLead.id && (needsResearch || emailNeedsCheck)) {
    const verification = await verifyOrRecoverRealEmail({
      ownerId,
      lead: activeLead as unknown as VerifyLeadLike,
      currentEmail: activeLead.email,
      excludedEmails: getLeadBouncedEmails(activeLead),
      timeoutMs: 6_000,
    }).catch(() => null);
    if (verification?.ok && verification.email) {
      activeLead = {
        ...activeLead,
        email: verification.email,
        email_norm: verification.email,
        email_verified: true,
      };
    }
  }
  if (!needsResearch) {
    return activeLead;
  }
  let outcome: MicroResearchOutcome;
  try {
    outcome = await microResearchSite({
      business: activeLead.business,
      website: activeLead.website,
      email: activeLead.email,
    });
  } catch {
    return activeLead;
  }
  const research = mergeMicroResearch(activeLead.research, outcome, activeLead);
  const researchOk = research.research_status === "verified";
  const built = buildResearchLeadPatch({
    lead: activeLead,
    research,
    researchAt: outcome.checkedAt,
    complete: researchOk,
    website: outcome.entityMismatch ? null : outcome.finalUrl,
  });
  const client = supabaseServer;
  if (client && options?.persist !== false) {
    try {
      const { data: saved, error } = await client
        .from("leads")
        .update(built.patch as never)
        .eq("id", activeLead.id)
        .eq("owner_id", ownerId)
        .select("id")
        .maybeSingle();
      if (error || !saved) {
        console.error(
          `[micro-research] Failed to persist research for lead ${activeLead.id}: ${error?.message ?? "lead row not found for this owner"}`,
        );
      }
    } catch (err) {
      console.error(
        `[micro-research] Failed to persist research for lead ${activeLead.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return built.lead;
}
