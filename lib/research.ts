import { Type, type Schema } from "@google/genai";
import { buildOrchestratedSystemPrompt } from "./ai/orchestrator";
import { getActiveOwnerAiContext } from "./ai/context";
import { normalizeWebsite } from "./columns";
import { LLMGateway } from "./llm/gateway";
import {
  verifyOrRecoverRealEmail,
  type VerifyLeadLike,
} from "./email-verification/verifyAndRecover";
import { getLeadBouncedEmails } from "./send-failure";
import {
  analyseSiteHtml,
  extractAppreciationHooksWithEvidence,
  isStaleResearch,
} from "./micro-research";
import {
  isHardDisqualifierReason,
  isInfrastructureFailureReason,
} from "./qualification";
import {
  assessEntityMatch,
  inferLeadWebsite,
  isVerifiedEvidence,
  partitionIssuesByVerification,
  stampEvidence,
} from "./research-evidence";
import { supabaseServer } from "./supabase-server";
import { assessResearchCompleteness } from "./research-completeness";
import { buildResearchLeadPatch, type ResearchDecisionMakerEvidence } from "./research-persist";
import { assessEmailGate } from "./email-gate";
import { isFetchableUrl } from "./outreach-utils";
import { sanitizeContactName, sanitizeContactNameKeepingTitle } from "./contact-name";
import { checkDesktopPageSpeed, inspectProspectWebsite, runForensicWebsiteAudit, WebSearchService } from "./search/webSearch";
import { checkBrokenImagesParallel, inspectVisualAndStructuralMess } from "./search/visualAudit";
import type {
  Lead,
  ResearchResult,
  ResearchProvenance,
  VerifiedSiteIssue,
  AuditEvidenceItem,
  Finding,
} from "./types";

/** Words that describe a category, not a specific organisation. */
const GENERIC_ORG_WORDS = new Set([
  "church", "churches", "ministries", "ministry", "presbyterian", "baptist", "catholic",
  "methodist", "anglican", "pentecostal", "assembly", "fellowship", "mission", "missions",
  "the", "and", "of", "for", "inc", "llc", "ltd", "company", "co", "group", "services",
  "service", "agency", "studio", "center", "centre", "academy", "school", "foundation",
]);

function hostOf(raw: string): string {
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    return url.hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

/** Distinctive tokens of an organisation name ("Areumdown" out of the rest). */
export function entityTokens(name: string | null | undefined): string[] {
  return Array.from(
    new Set(
      (name ?? "")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((token) => token.length > 2 && !GENERIC_ORG_WORDS.has(token)),
    ),
  );
}

/**
 * Entity match guard for every web-search snippet used as a fact.
 *
 * A snippet is only about THIS lead when its URL is on the lead's own domain,
 * or its text contains every distinctive token of the lead's organisation name
 * (so "Ark Mission Church" cannot pass as "Areumdown Presbyterian Church" just
 * because both contain "church"). Unknown names fail closed.
 */
export function snippetMatchesEntity(
  snippet: { url?: string | null; text: string },
  lead: Pick<Lead, "business" | "website">,
): boolean {
  const leadHost = hostOf(normalizeWebsite(lead.website ?? "") ?? "");
  const snippetHost = hostOf(snippet.url ?? "");
  if (leadHost && snippetHost && (snippetHost === leadHost || snippetHost.endsWith(`.${leadHost}`))) {
    return true;
  }
  const tokens = entityTokens(lead.business);
  if (tokens.length === 0) return false;
  const haystack = snippet.text.toLowerCase();
  return tokens.every((token) => new RegExp(`\\b${token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(haystack));
}

export interface SiteSnapshot {
  url: string;
  reachable: boolean;
  status: number;
  finalUrl: string;
  title: string;
  description: string;
  text: string;
  /** Raw (truncated) HTML, used for deterministic DOM audits. */
  html: string;
  signals: {
    https: boolean;
    hasViewport: boolean;
    hasContactForm: boolean;
    hasPhoneLink: boolean;
    hasEmailLink: boolean;
    ctaPhrases: string[];
    h1: string;
    socialLinks: number;
    copyrightYear: number | null;
    platform: string | null;
    wordCount: number;
  };
  error?: string;
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

const CTA_WORDS = [
  "contact us",
  "get started",
  "request a quote",
  "book a call",
  "book now",
  "apply now",
  "learn more",
  "call now",
  "enquire",
  "inquire",
  "get a quote",
  "schedule",
  "sign up",
  "speak to us",
  "send message",
];

export async function fetchSite(website: string | null): Promise<SiteSnapshot | null> {
  const url = website ? normalizeWebsite(website) : null;
  if (!url || !isFetchableUrl(url)) return null;

  const signals: SiteSnapshot["signals"] = {
    https: url.startsWith("https://"),
    hasViewport: false,
    hasContactForm: false,
    hasPhoneLink: false,
    hasEmailLink: false,
    ctaPhrases: [],
    h1: "",
    socialLinks: 0,
    copyrightYear: null,
    platform: null,
    wordCount: 0,
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.8",
      },
    });
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("html")) {
      return {
        url,
        reachable: res.ok,
        status: res.status,
        finalUrl: res.url || url,
        title: "",
        description: "",
        html: "",
        text: "",
        signals,
        error: `Response was not HTML (${contentType || "unknown content type"}).`,
      };
    }
    const html = (await res.text()).slice(0, 400_000);
    const lower = html.toLowerCase();
    const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").trim().slice(0, 200);
    const description = (
      html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)?.[1] ??
      html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i)?.[1] ??
      ""
    )
      .trim()
      .slice(0, 400);
    const text = stripHtml(html).slice(0, 12_000);
    const linkText = (html.match(/<(a|button)[^>]*>([\s\S]{0,120}?)<\/a>|<button[^>]*>([\s\S]{0,80}?)<\/button>/gi) ?? [])
      .map((chunk) => stripHtml(chunk).toLowerCase())
      .join(" | ");

    signals.hasViewport = /<meta[^>]+name=["']viewport["']/i.test(html);
    signals.hasContactForm = /<form[\s\S]{0,4000}?<\/form>/i.test(html);
    signals.hasPhoneLink = /href=["']tel:/i.test(html);
    signals.hasEmailLink = /href=["']mailto:/i.test(html);
    signals.ctaPhrases = CTA_WORDS.filter((phrase) => linkText.includes(phrase)).slice(0, 6);
    signals.h1 = stripHtml(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "").slice(0, 160);
    signals.socialLinks = (
      lower.match(/facebook\.com|instagram\.com|linkedin\.com|twitter\.com|x\.com|youtube\.com/g) ?? []
    ).length;
    const copyright = html.match(/(?:©|&copy;|copyright)\s*(\d{4})/i);
    signals.copyrightYear = copyright ? Number(copyright[1]) : null;
    signals.wordCount = text.split(/\s+/).filter(Boolean).length;
    if (lower.includes("wp-content")) signals.platform = "WordPress";
    else if (lower.includes("wixstatic") || lower.includes("wix.com")) signals.platform = "Wix";
    else if (lower.includes("squarespace")) signals.platform = "Squarespace";
    else if (lower.includes("shopify")) signals.platform = "Shopify";
    else if (lower.includes("webflow")) signals.platform = "Webflow";
    else if (lower.includes("godaddysites")) signals.platform = "GoDaddy Website Builder";
    else if (lower.includes("blogger.com") || lower.includes("blogspot")) signals.platform = "Blogger";

    return {
      url,
      reachable: res.ok,
      status: res.status,
      finalUrl: res.url || url,
      title,
      description,
      html,
      text,
      signals,
    };
  } catch (err) {
    return {
      url,
      reachable: false,
      status: 0,
      finalUrl: url,
      title: "",
      description: "",
      html: "",
      text: "",
      signals,
      error: err instanceof Error ? err.message : "Website could not be reached.",
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Anti-hallucination gate
// ---------------------------------------------------------------------------

const INCOMPLETE_MARKERS = /(incomplete|pending|unavailable|could not|couldn't|timed out|not captured)/i;

/**
 * Hard verification gate: an issue only survives when it names a real problem,
 * a concrete fix, an evidence type, and a non-empty proof that is not marked
 * incomplete. Anything unproven is dropped rather than presented to the founder.
 */
export function filterGroundedSiteIssues(issues: VerifiedSiteIssue[] | null | undefined): VerifiedSiteIssue[] {
  const seen = new Set<string>();
  const grounded: VerifiedSiteIssue[] = [];
  for (const issue of issues ?? []) {
    const category = issue?.category;
    const text = String(issue?.issue ?? "").trim();
    const fix = String(issue?.fix ?? "").trim();
    const proof = String(issue?.proof ?? "").trim();
    const evidence = String(issue?.evidence_type ?? "").trim();
    if (!category || !text || !fix || !proof) continue;
    if (!/^(vision_screenshot|dom_verified|lighthouse|http_status|date_check)$/.test(evidence)) continue;
    if (INCOMPLETE_MARKERS.test(proof) || INCOMPLETE_MARKERS.test(text)) continue;
    const key = `${category}:${text.toLowerCase().slice(0, 60)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    grounded.push({
      category,
      issue: text,
      fix,
      evidence_type: issue.evidence_type,
      proof,
      source_url: issue.source_url,
      checked_at: issue.checked_at,
      exact_quote: issue.exact_quote,
      // No real source URL + timestamp (or an explicit model/vision marker)
      // means needs-check, however confident the proof text sounds.
      verification: isVerifiedEvidence(issue) ? "verified" : "unverified",
      // Findings without an explicit severity default by materiality: broken
      // navigation, stale events and layout breakage are visitor-facing majors.
      severity:
        issue.severity ??
        (["navigation", "outdated_content", "layout_visual", "performance_mobile", "broken_link"].includes(category)
          ? "major"
          : "minor"),
    });
  }
  return sortIssuesMajorFirst(grounded);
}

/** Only issues with real source provenance may be cited as verified. */
export function verifiedOnlyIssues(
  issues: VerifiedSiteIssue[] | null | undefined,
): VerifiedSiteIssue[] {
  return filterGroundedSiteIssues(issues).filter((issue) => issue.verification === "verified");
}

/** Major issues always lead both the modal and the compose/rewrite prompt. */
export function sortIssuesMajorFirst(issues: VerifiedSiteIssue[]): VerifiedSiteIssue[] {
  return [...issues].sort((a, b) => {
    const rank = (s?: "major" | "minor") => (s === "minor" ? 1 : 0);
    return rank(a.severity) - rank(b.severity);
  });
}

/**
 * Issue categories ordered by how obvious they are to a first-time visitor.
 * Stale/expired content and broken navigation beat performance trivia.
 */
const CATEGORY_PRIORITY: VerifiedSiteIssue["category"][] = [
  "outdated_content",
  "navigation",
  "layout_visual",
  "missing_pathway",
  "broken_link",
  "performance_mobile",
];

/** The single strongest, non-stale angle a draft should lead with. */
export function strongestVerifiedIssue(
  issues: VerifiedSiteIssue[] | null | undefined,
): VerifiedSiteIssue | null {
  const grounded = verifiedOnlyIssues(issues);
  if (grounded.length === 0) return null;
  return [...grounded].sort((a, b) => {
    // A MAJOR flaw always outranks a minor CTA tweak, then category priority,
    // then the strength of the proof itself.
    const severity = (a.severity === "minor" ? 1 : 0) - (b.severity === "minor" ? 1 : 0);
    if (severity !== 0) return severity;
    const rank = CATEGORY_PRIORITY.indexOf(a.category) - CATEGORY_PRIORITY.indexOf(b.category);
    return rank !== 0 ? rank : b.proof.length - a.proof.length;
  })[0];
}

/** Compose/rewrite research older than this is always re-inspected live. */
export const DRAFT_RESEARCH_MAX_AGE_MS = 24 * 60 * 60_000;
const DEEP_REFRESH_REUSE_MS = 10 * 60_000;
const DEEP_REFRESH_TIMEOUT_MS = 25_000;

/**
 * True when a draft/rewrite must re-inspect the live site: no research, older
 * than 24 hours, or a single shallow note with no navigation/layout/date proof.
 * This is what kept "Sunday School (coming soon)" coming back forever.
 */
export function researchNeedsDeepRefresh(
  lead: Pick<Lead, "website" | "research" | "research_at">,
  now = Date.now(),
): boolean {
  if (!(lead.website ?? "").trim()) return false;
  const research = lead.research;
  if (!research) return true;

  const checked = Date.parse(lead.research_at ?? research.checked_at ?? "");
  if (!Number.isFinite(checked) || now - checked > DRAFT_RESEARCH_MAX_AGE_MS) return true;

  const issues = verifiedOnlyIssues(research.verified_site_issues ?? []);
  const evidence = (research.audit_evidence ?? []).filter((item) => isVerifiedEvidence(item));
  if (issues.length === 0 || evidence.length === 0) return true;

  const hasObviousSignal = issues.some((issue) =>
    ["navigation", "outdated_content", "layout_visual", "missing_pathway", "broken_link"].includes(
      issue.category,
    ),
  );
  return issues.length < 2 || !hasObviousSignal;
}

export interface LiveResearchConfirmation {
  /** "not_checked" when the lead has no website to check. */
  status: "reachable" | "unreachable" | "not_checked";
  sourceUrl: string | null;
  checkedAt: string;
  /** Does the cited proof still appear in the live page text? null = not quoted. */
  quoteConfirmed: boolean | null;
}

function plainPageText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function proofKeywords(proof: string): string[] {
  return Array.from(
    new Set(
      proof
        .replace(/https?:\/\/\S+/gi, " ")
        .replace(/[^a-z0-9\s]/gi, " ")
        .split(/\s+/)
        .map((word) => word.trim().toLowerCase())
        .filter((word) => word.length >= 5),
    ),
  ).slice(0, 8);
}

/**
 * The fast live check that runs immediately before drafting: is the prospect's
 * site still reachable, and does the proof point we are about to cite still
 * exist there? Bounded at ~4s so a slow host can never stall a rewrite.
 */
export async function confirmLeadResearchLive(
  lead: Pick<Lead, "website">,
  proof?: string | null,
  options?: { timeoutMs?: number; fetchImpl?: typeof fetch; now?: number },
): Promise<LiveResearchConfirmation> {
  const checkedAt = new Date(options?.now ?? Date.now()).toISOString();
  const sourceUrl = normalizeWebsite(lead.website ?? "") ?? null;
  if (!sourceUrl) {
    return { status: "not_checked", sourceUrl: null, checkedAt, quoteConfirmed: null };
  }

  const timeoutMs = Math.max(500, Math.min(options?.timeoutMs ?? 4_000, 8_000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await (options?.fetchImpl ?? fetch)(sourceUrl, {
      redirect: "follow",
      signal: controller.signal,
      headers: { "user-agent": "Mozilla/5.0 (compatible; OutreachStudio/1.0)" },
    });
    if (!response.ok) {
      return { status: "unreachable", sourceUrl, checkedAt, quoteConfirmed: null };
    }
    const keywords = proof ? proofKeywords(proof) : [];
    if (keywords.length === 0) {
      return { status: "reachable", sourceUrl, checkedAt, quoteConfirmed: null };
    }
    const html = (await response.text()).slice(0, 300_000);
    const text = plainPageText(html);
    const hits = keywords.filter((word) => text.includes(word)).length;
    return {
      status: "reachable",
      sourceUrl,
      checkedAt,
      // Half the distinctive words still on the page counts as confirmation:
      // one phrasing change must not invalidate a real proof point.
      quoteConfirmed: hits >= Math.max(1, Math.ceil(keywords.length / 2)),
    };
  } catch {
    return { status: "unreachable", sourceUrl, checkedAt, quoteConfirmed: null };
  } finally {
    clearTimeout(timer);
  }
}

const deepRefreshCache = new Map<string, { at: number; research: ResearchResult }>();

/** Test hook: drop the short-lived reuse cache between cases. */
export function __clearDeepResearchRefreshCacheForTests(): void {
  deepRefreshCache.clear();
}

async function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Deep research timed out")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Guarantee compose and rewrite run on fresh, multi-signal evidence. Replaces
 * the shallow micro-research call: when the stored record is missing, older
 * than 24 hours, or only a single shallow note, the full deep audit (nav,
 * layout, outdated dates, vision, Lighthouse) runs instead, with a deadline so
 * drafting never stalls. The refreshed record is persisted and returned.
 */
export async function ensureFreshResearchForDraft(
  ownerId: string,
  lead: Lead,
  options?: {
    now?: number;
    forceRefresh?: boolean;
    persist?: boolean;
    runDeep?: (lead: Lead) => Promise<{ research: ResearchResult }>;
  },
): Promise<Lead> {
  const now = options?.now ?? Date.now();
  if (!options?.forceRefresh && !researchNeedsDeepRefresh(lead, now)) return lead;

  // Research checkpoint: when this lead is actually being researched, verify
  // the recipient and recover the real address if the stored one is guessed or
  // dead. Site-only at this stage — scheduling/sending own the full web hunt.
  // Skipped when the caller explicitly does not persist (tests, dry runs).
  if (options?.persist !== false && lead.id) {
    const verification = await verifyOrRecoverRealEmail({
      ownerId,
      lead: lead as unknown as VerifyLeadLike,
      currentEmail: lead.email,
      excludedEmails: getLeadBouncedEmails(lead),
      timeoutMs: 7_000,
      skipWebSearch: true,
    }).catch(() => null);
    if (verification?.ok && verification.email) {
      lead = { ...lead, email: verification.email, email_norm: verification.email, email_verified: true };
    }
  }

  const cacheKey = `${ownerId}:${lead.id}`;
  const cached = deepRefreshCache.get(cacheKey);
  if (!options?.forceRefresh && cached && now - cached.at < DEEP_REFRESH_REUSE_MS) {
    const stamp = new Date(now).toISOString();
    return buildResearchLeadPatch({
      lead,
      research: cached.research,
      researchAt: stamp,
      complete: assessResearchCompleteness({ research: cached.research, researchAt: stamp }).complete,
    }).lead;
  }

  try {
    const target: Lead = { ...lead, ownerId: lead.ownerId ?? ownerId };
    // The default path is the same independent engine used by re-research and
    // refine: deep DOM audit + key subpages + live web-search fallback + a
    // verified decision-maker name.
    const run =
      options?.runDeep ??
      (async (input: Lead) => {
        const independent = await runIndependentProspectResearch(input, {
          ownerId,
          forceFresh: true,
          persist: false,
        });
        return { research: independent.research };
      });
    const { research } = await withDeadline(run(target), DEEP_REFRESH_TIMEOUT_MS);
    if (!research) return lead;

    deepRefreshCache.set(cacheKey, { at: now, research });
    const stamp = new Date(now).toISOString();
    const researchOk = assessResearchCompleteness({ research, researchAt: stamp }).complete;
    // Same write contract as batch research: status + proved blank fields
    // move with the blob, inline screenshots are stripped before storage.
    const built = buildResearchLeadPatch({
      lead,
      research,
      researchAt: stamp,
      complete: researchOk,
    });

    if (options?.persist !== false && supabaseServer) {
      try {
        const { data: saved, error: persistError } = await supabaseServer
          .from("leads")
          .update(built.patch as never)
          .eq("id", lead.id)
          .eq("owner_id", ownerId)
          .select("id")
          .maybeSingle();
        if (persistError || !saved) {
          console.error(
            `[research] Failed to persist refreshed research for lead ${lead.id}: ${persistError?.message ?? "lead row not found for this owner"}`,
          );
        }
      } catch (err) {
        console.error(
          `[research] Failed to persist refreshed research for lead ${lead.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return built.lead;
  } catch {
    // A timed-out refresh must not block the draft: fall back to stored evidence.
    return lead;
  }
}

/** Only grounded findings are allowed to steer the redrafted email. */
export function buildVerifiedIssuesPromptBlock(issues: VerifiedSiteIssue[] | null | undefined): string {
  const grounded = verifiedOnlyIssues(issues);
  if (grounded.length === 0) return "";
  return sortIssuesMajorFirst(grounded)
    .slice(0, 6)
    .map((issue, index) =>
      [
        `${index + 1}. [${(issue.severity ?? "major").toUpperCase()} · ${issue.category}] ${issue.issue}`,
        `   Fix: ${issue.fix}`,
        `   Proof: ${issue.proof}`,
        `   Source: ${issue.source_url} (checked ${issue.checked_at})`,
      ].join("\n"),
    )
    .join("\n");
}

// ---------------------------------------------------------------------------
// Navigation & dropdown audit
// ---------------------------------------------------------------------------

export function inspectNavigationStructure(
  html: string,
  baseUrl: string,
  checkedAt: string = new Date().toISOString(),
): { navIssues: VerifiedSiteIssue[]; navHtml: string } {
  const issues: VerifiedSiteIssue[] = [];
  const headers: string[] = html.match(/<header[\s\S]*?<\/header>/gi) ?? [];
  const navs: string[] = html.match(/<nav[\s\S]*?<\/nav>/gi) ?? [];
  const navHtml = headers.concat(navs).join("\n");

  const navLinks = navHtml.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]{0,80}?)<\/a>/gi) ?? [];
  // A <header> wrapping a <nav> yields the same anchors twice; unique labels
  // keep the "only Home" test honest.
  const labels = Array.from(
    new Set(
      navLinks
        .map((anchor) => stripHtml(anchor).trim())
        .filter((label) => label.length > 0),
    ),
  );

  if (labels.length === 1 && /^home$/i.test(labels[0])) {
    issues.push({
      category: "navigation",
      issue: 'Navbar contains only a single "Home" link, so there is no way to reach other pages',
      fix: "Add real navigation links (About, Services, Contact) with accessible dropdowns where needed",
      evidence_type: "dom_verified",
      proof: `Only one nav link found: "${labels[0]}" in ${navHtml.slice(0, 160).replace(/\s+/g, " ")}`,
      exact_quote: labels[0],
    });
  }

  const collapsed = [
    { pattern: /display\s*:\s*none/i, label: "display:none" },
    { pattern: /visibility\s*:\s*hidden/i, label: "visibility:hidden" },
    { pattern: /(?:height|max-height)\s*:\s*0(?:px)?\s*[;""']/i, label: "zero height" },
  ];
  for (const { pattern, label } of collapsed) {
    if (pattern.test(navHtml)) {
      issues.push({
        category: "navigation",
        issue: `Navbar submenu is collapsed (${label}), so its pages are unreachable without a working trigger`,
        fix: "Expose the dropdown on hover/focus with 44x44px tap targets, or flatten the links into the bar",
        evidence_type: "dom_verified",
        proof: `Header/nav markup matches ${label}`,
      });
      break;
    }
  }

  if (!/<nav[\s>]/i.test(html) && !/<header[\s>]/i.test(html)) {
    issues.push({
      category: "navigation",
      issue: "Page has no semantic <nav> or <header> element, so navigation is missing or unlabelled",
      fix: "Add a semantic navigation element with links to the site's key pages",
      evidence_type: "dom_verified",
      proof: "No <nav> or <header> element found in the served HTML",
    });
  }

  return {
    navIssues: issues.map((issue) => stampEvidence(issue, { sourceUrl: baseUrl, checkedAt })),
    navHtml,
  };
}

// ---------------------------------------------------------------------------
// Layout, typography & visual hierarchy audit
// ---------------------------------------------------------------------------

export function inspectLayoutAndVisuals(
  html: string,
  baseUrl: string,
  checkedAt: string = new Date().toISOString(),
): {
  visualIssues: VerifiedSiteIssue[];
  layoutInfo: { bodyFontSize: string; containerMaxWidth: string | null; hasHeroCTA: boolean; hasViewport: boolean };
} {
  const issues: VerifiedSiteIssue[] = [];
  let bodyFontSize = "unknown";
  let containerMaxWidth: string | null = null;
  const hasViewport = /<meta[^>]+name=["']viewport["']/i.test(html);

  const bodyRule = html.match(/(?:^|[\s,}])body\s*\{[^}]*font-size\s*:\s*([^;}]+)/i);
  if (bodyRule) bodyFontSize = bodyRule[1].trim();

  const containerMatch = html.match(/max-width\s*:\s*(\d{2,4})px/i);
  if (containerMatch) {
    const width = Number(containerMatch[1]);
    containerMaxWidth = `${width}px`;
    if (width > 0 && width < 800) {
      issues.push({
        category: "layout_visual",
        issue: `Content column is squeezed to ${width}px, leaving a narrow unstyled single-column layout on desktop`,
        fix: "Raise the container to 1100-1240px on desktop and let sections span the full width",
        evidence_type: "dom_verified",
        proof: `CSS declares max-width: ${width}px`,
      });
    }
  }

  const smallFont = bodyFontSize.match(/^(\d{1,2})px$/i);
  if (smallFont && Number(smallFont[1]) < 13) {
    issues.push({
      category: "layout_visual",
      issue: `Body text renders at ${bodyFontSize}, below the 13px readability floor`,
      fix: "Set body copy to 16px with a 1.5 line-height and a clear type scale for headings",
      evidence_type: "dom_verified",
      proof: `body { font-size: ${bodyFontSize} } in the served CSS`,
    });
  }

  if (!hasViewport) {
    issues.push({
      category: "performance_mobile",
      issue: "No mobile viewport meta tag, so phones render a zoomed-out desktop layout",
      fix: "Add <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
      evidence_type: "dom_verified",
      proof: "No <meta name=\"viewport\"> tag found in the page head",
    });
  }

  const hero = html.slice(0, 4_000).toLowerCase();
  const heroHasCta = /(book|schedule|call now|get started|request a quote|contact us|free look|sign up)/i.test(hero);
  if (!heroHasCta) {
    issues.push({
      severity: "minor",
      category: "layout_visual",
      issue: "No clear button at the top of the homepage, so visitors cannot see what to do first",
      fix: 'Add one prominent hero button ("Book a visit" / "Get a free look") with contrasting styling',
      evidence_type: "dom_verified",
      proof: "No CTA wording found in the first 4000 characters of the document",
    });
  }

  const inlineSvg = (html.match(/<svg[\s>]/gi) ?? []).length;
  const photoFiles = (html.match(/\.(?:jpe?g|png|webp|avif)\b/gi) ?? []).length;
  if (inlineSvg >= 3 && photoFiles <= 1) {
    issues.push({
      severity: "major",
      category: "layout_visual",
      issue: `Page leans on ${inlineSvg} inline SVG clip-art graphics with almost no real imagery`,
      fix: "Replace the clip-art with optimised photos or a cohesive illustration set",
      evidence_type: "dom_verified",
      proof: `${inlineSvg} inline <svg> graphics versus ${photoFiles} real image files`,
    });
  }

  return {
    visualIssues: issues.map((issue) => stampEvidence(issue, { sourceUrl: baseUrl, checkedAt })),
    layoutInfo: { bodyFontSize, containerMaxWidth, hasHeroCTA: heroHasCta, hasViewport },
  };
}

// ---------------------------------------------------------------------------
// Stale / expired content detector
// ---------------------------------------------------------------------------

const MONTHS = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

export function detectOutdatedSiteContent(
  html: string,
  currentDate: Date,
  sourceUrl?: string | null,
): { outdatedIssues: VerifiedSiteIssue[]; copyrightYear: number | null } {
  const issues: VerifiedSiteIssue[] = [];
  const text = stripHtml(html);
  let copyrightYear: number | null = null;

  const yearMatch = text.match(/(?:©|\(c\)|copyright)\s*(20\d{2})/i);
  if (yearMatch) copyrightYear = Number(yearMatch[1]);
  if (copyrightYear && copyrightYear < currentDate.getFullYear()) {
    issues.push({
      category: "outdated_content",
      issue: `Footer copyright is still ${copyrightYear}, which makes the site look abandoned`,
      fix: `Update the footer to © ${currentDate.getFullYear()}`,
      evidence_type: "date_check",
      proof: `Footer reads © ${copyrightYear}; today is ${currentDate.toISOString().slice(0, 10)}`,
      exact_quote: `© ${copyrightYear}`,
    });
  }

  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((line) => line.trim()).filter(Boolean);
  for (const sentence of sentences) {
    if (sentence.length < 12 || sentence.length > 400) continue;
    const monthIndex = MONTHS.findIndex((month) => new RegExp(`\\b${month}\\b`, "i").test(sentence));
    const explicitYear = sentence.match(/\b(20\d{2})\b/);
    const dayMatch = sentence.match(/\b(\d{1,2})(?:st|nd|rd|th)?\b/);

    let eventDate: Date | null = null;
    const year = explicitYear ? Number(explicitYear[1]) : currentDate.getFullYear();
    if (monthIndex >= 0) {
      const day = dayMatch ? Math.min(28, Math.max(1, Number(dayMatch[1]))) : 15;
      eventDate = new Date(Date.UTC(year, monthIndex, day));
    } else if (explicitYear) {
      eventDate = new Date(Date.UTC(Number(explicitYear[1]), 11, 31));
    }
    if (!eventDate || Number.isNaN(eventDate.getTime())) continue;
    if (eventDate.getTime() >= currentDate.getTime()) continue;

    issues.push({
      category: "outdated_content",
      issue: `Past-dated event still promoted on the homepage: "${sentence.slice(0, 110)}"`,
      fix: "Remove or archive the expired event and feature what is actually happening now",
      evidence_type: "date_check",
      proof: `"${sentence.slice(0, 160)}" is dated ${eventDate.toISOString().slice(0, 10)}, before today`,
      exact_quote: sentence.slice(0, 300),
    });
  }

  return {
    outdatedIssues: filterGroundedSiteIssues(
      issues.map((issue) =>
        stampEvidence(issue, { sourceUrl, checkedAt: currentDate.toISOString() }),
      ),
    ),
    copyrightYear,
  };
}

// ---------------------------------------------------------------------------
// Deep research pipeline
// ---------------------------------------------------------------------------

const FIX_BY_EVIDENCE: Record<VerifiedSiteIssue["category"], string> = {
  navigation: "Rebuild the navigation so every key page is one tap away",
  layout_visual: "Fix the layout and typography so the page reads clearly on first glance",
  outdated_content: "Replace stale content with what is current today",
  performance_mobile: "Cut page weight and fix the mobile rendering path",
      missing_pathway: "Add a clear path to enquire or book at the top of the homepage",
  broken_link: "Repair or remove the broken link",
};

function forensicIssuesToVerified(
  evidence: AuditEvidenceItem[],
): VerifiedSiteIssue[] {
  return (evidence ?? []).map((item) => {
    const category: VerifiedSiteIssue["category"] =
      item.evidence_type === "broken_link"
        ? "broken_link"
        : item.evidence_type === "lighthouse"
          ? "performance_mobile"
          : item.evidence_type === "vision_screenshot"
            ? "layout_visual"
            : "layout_visual";
    const evidenceType: VerifiedSiteIssue["evidence_type"] =
      item.evidence_type === "broken_link"
        ? "http_status"
        : item.evidence_type === "lighthouse"
          ? "lighthouse"
          : item.evidence_type === "vision_screenshot"
            ? "vision_screenshot"
            : "dom_verified";
    return {
      category,
      issue: item.issue,
      fix: FIX_BY_EVIDENCE[category],
      evidence_type: evidenceType,
      proof: item.proof,
      severity: item.severity ?? "major",
      source_url: item.source_url,
      checked_at: item.checked_at,
      exact_quote: item.exact_quote,
      verification: item.verification,
    };
  });
}

/**
 * Deep, multi-signal research used by BOTH first-pass research and the manual
 * "Re-Research & Redraft" action. Every returned issue carries concrete proof.
 */
export async function runDeepLeadResearch(
  lead: Lead,
  options?: { forceRefresh?: boolean },
): Promise<{
  research: ResearchResult;
  issues: VerifiedSiteIssue[];
  mobileScreenshotUrl: string | null;
  desktopScreenshotUrl: string | null;
}> {
  const currentDate = new Date();
  const checkedAt = currentDate.toISOString();
  // Freemail domains are never inferred as the prospect's website: a
  // gmail.com lead must not get Gmail audited as if it were their site.
  const website = inferLeadWebsite(lead);

  const cachedHasProvenance =
    !lead.research?.verified_site_issues?.length ||
    lead.research.verified_site_issues.every((issue) => isVerifiedEvidence(issue));
  if (
    !options?.forceRefresh &&
    lead.research &&
    lead.research.research_status !== "limited_public_info" &&
    !lead.research.entity_mismatch &&
    cachedHasProvenance &&
    !isStaleResearch(lead)
  ) {
    const cachedIssues = verifiedOnlyIssues(lead.research.verified_site_issues ?? []);
    return {
      research: lead.research,
      issues: cachedIssues,
      mobileScreenshotUrl: lead.research.mobile_screenshot_url ?? null,
      desktopScreenshotUrl: lead.research.desktop_screenshot_url ?? null,
    };
  }

  const snapshot = website ? await fetchSite(website) : null;

  const [forensic, desktopMetrics] = await Promise.all([
    website && isFetchableUrl(normalizeWebsite(website) ?? "")
      ? runForensicWebsiteAudit(website, {
          ownerId: lead.ownerId ?? "system",
          runVision: true,
          checkLinks: true,
          timeoutMs: 9_500,
        }).catch(() => null)
      : Promise.resolve(null),
    website
      ? checkDesktopPageSpeed(website, { allowScreenshotFallback: false }).catch(() => null)
      : Promise.resolve(null),
  ]);

  const html = snapshot?.html ?? "";
  const sourceUrl = snapshot?.finalUrl ?? website ?? "";
  const navAudit = html ? inspectNavigationStructure(html, sourceUrl, checkedAt) : { navIssues: [], navHtml: "" };
  const layoutAudit = html
    ? inspectLayoutAndVisuals(html, sourceUrl, checkedAt)
    : { visualIssues: [], layoutInfo: { bodyFontSize: "unknown", containerMaxWidth: null, hasHeroCTA: false, hasViewport: false } };
  const dateAudit = detectOutdatedSiteContent(html, currentDate, sourceUrl);
  // Deterministic messy-UI inspection runs even when PageSpeed/Vision are
  // unavailable: no LLM quota is involved.
  const visualAudit = html
    ? inspectVisualAndStructuralMess(html, { today: currentDate, sourceUrl, checkedAt })
    : [];
  const brokenImages = html
    ? await checkBrokenImagesParallel(snapshot?.finalUrl ?? website ?? "", html, 5).catch(() => [])
    : [];

  const mobileScreenshotUrl = forensic?.mobileScreenshotUrl ?? null;
  const desktopScreenshotUrl = desktopMetrics?.screenshotDataUrl ?? null;

  const entity = snapshot?.reachable
    ? assessEntityMatch({
        business: lead.business,
        email: lead.email,
        siteUrl: sourceUrl,
        siteTitle: snapshot.title,
        siteHeading: snapshot.signals.h1,
        siteText: snapshot.text,
      })
    : { status: "unknown" as const, reason: "Site was not reachable, so entity match could not be checked." };
  const entityMismatch = entity.status === "mismatch";

  const allIssues = filterGroundedSiteIssues([
    ...forensicIssuesToVerified(forensic?.auditEvidence ?? []),
    ...navAudit.navIssues,
    ...layoutAudit.visualIssues,
    ...dateAudit.outdatedIssues,
    ...visualAudit,
    ...brokenImages,
  ]).map((issue) =>
    // Findings about the wrong organisation are never verified for this
    // lead; they stay visible as needs-check with the mismatch flagged.
    entityMismatch ? { ...issue, verification: "unverified" as const } : issue,
  );
  const { verified: issues, unverified: unverifiedIssues } =
    partitionIssuesByVerification(allIssues);

  const websiteFacts: string[] = [];
  if (snapshot) {
    websiteFacts.push(`Live fetch reached ${snapshot.finalUrl} (HTTP ${snapshot.status})`);
    if (snapshot.title) websiteFacts.push(`Page title: ${snapshot.title}`);
    if (snapshot.signals.platform) websiteFacts.push(`Platform: ${snapshot.signals.platform}`);
    if (snapshot.signals.hasViewport) websiteFacts.push("Declares a mobile viewport");
    if (snapshot.signals.h1) websiteFacts.push(`H1: ${snapshot.signals.h1}`);
  }
  if (navAudit.navHtml) {
    const linkCount = (navAudit.navHtml.match(/<a\b/gi) ?? []).length;
    websiteFacts.push(`Navigation contains ${linkCount} link${linkCount === 1 ? "" : "s"} in the header`);
  }
  if (layoutAudit.layoutInfo.containerMaxWidth) {
    websiteFacts.push(`Content container max-width: ${layoutAudit.layoutInfo.containerMaxWidth}`);
  }
  if (layoutAudit.layoutInfo.bodyFontSize !== "unknown") {
    websiteFacts.push(`Body font-size: ${layoutAudit.layoutInfo.bodyFontSize}`);
  }
  if (forensic?.lighthouse?.mobileScore != null) {
    websiteFacts.push(`Mobile performance score: ${forensic.lighthouse.mobileScore}/100`);
  }
  if (dateAudit.copyrightYear) websiteFacts.push(`Footer copyright year: ${dateAudit.copyrightYear}`);

  const findings: Finding[] = sortIssuesMajorFirst(issues).map((issue) => ({
    area: issue.category,
    observation: issue.issue,
    severity: issue.severity === "major" ? "high" : "low",
    evidence: issue.proof,
  }));

  const auditEvidence: AuditEvidenceItem[] = allIssues.map((issue) => ({
    evidence_type:
      issue.evidence_type === "vision_screenshot"
        ? "vision_screenshot"
        : issue.evidence_type === "lighthouse"
          ? "lighthouse"
          : issue.evidence_type === "http_status"
            ? "broken_link"
            : "dom_visible",
    issue: issue.issue,
    proof: issue.proof,
    severity: issue.severity ?? "major",
    source_url: issue.source_url,
    checked_at: issue.checked_at,
    exact_quote: issue.exact_quote,
    verification: issue.verification,
  }));

  // Provisional only: "verified" is finalised from evidence completeness in
  // runIndependentProspectResearch, never from merely reaching a site, and
  // never when the site does not plausibly belong to this lead.
  const researchStatus =
    snapshot?.reachable && !entityMismatch ? "verified" : "limited_public_info";

  const research: ResearchResult = {
    business_name_confirmed: Boolean(lead.business),
    // Never lose a stored verification when a refresh rebuilds the research object.
    contact_name_verified: lead.contact_name_verified ?? false,
    contact_name_evidence: lead.contact_name_evidence ?? null,
    industry: lead.industry ?? lead.research?.industry ?? "",
    summary: entityMismatch
      ? entity.reason
      : issues.length > 0
        ? `${lead.business ?? "This prospect"}'s live site shows ${issues.length} verifiable issue${
            issues.length === 1 ? "" : "s"
          }: ${issues
            .slice(0, 3)
            .map((issue) => issue.issue)
            .join("; ")}.`
        : lead.research?.summary || "No publicly verifiable website issue was found on the live site.",
    website_status: snapshot?.reachable ? "reachable" : website ? "unreachable" : "no_site_known",
    website_facts: websiteFacts,
    verified_facts: issues.map((issue) => ({
      fact: `${issue.issue} (${issue.proof})`,
      source: issue.source_url ?? "",
    })),
    findings,
    inferences: [],
    opportunities: lead.research?.opportunities ?? [],
    recommended_angle: (() => {
      const strongest = strongestVerifiedIssue(issues);
      if (!strongest) return "Lead with a specific observation about their work, not generic praise.";
      const framing: Record<VerifiedSiteIssue["category"], string> = {
        outdated_content: "Lead with the stale content a visitor sees today, then offer the fix",
        navigation: "Lead with the navigation problem and what it costs their visitors",
        layout_visual: "Lead with the cramped layout/typography a visitor notices instantly",
        missing_pathway: "Lead with the missing path to enquire/book",
        broken_link: "Lead with the broken link and the trust it costs",
        performance_mobile: "Lead with the mobile rendering problem and its visitor cost",
      };
      return `${framing[strongest.category]}: ${strongest.issue}`;
    })(),
    confidence: entityMismatch ? 25 : issues.length >= 3 ? 82 : issues.length > 0 ? 72 : 45,
    insufficient_data: entityMismatch || (issues.length === 0 && !snapshot?.reachable),
    notes: [lead.research?.notes, issues.map((issue) => issue.proof).join("\n")]
      .filter(Boolean)
      .join("\n")
      .slice(0, 1_500),
    checked_at: checkedAt,
    research_status: researchStatus,
    entity_mismatch: entityMismatch,
    entity_mismatch_reason: entityMismatch ? entity.reason : null,
    // Current run only: carrying the previous run's missing list forward
    // made completeness self-blocking after the evidence was fixed.
    missing_data: entityMismatch ? [entity.reason] : [],
    audit_evidence: auditEvidence,
    mobile_screenshot_url: mobileScreenshotUrl,
    desktop_screenshot_url: desktopScreenshotUrl,
    verified_site_issues: issues,
    unverified_site_issues: unverifiedIssues,
    personalized_hook_candidates: issues.slice(0, 3).map((issue) => `${issue.category}: ${issue.issue.slice(0, 90)}`),
    technical_signals: snapshot
      ? {
          ...snapshot.signals,
          status: snapshot.status,
          reachable: snapshot.reachable,
          mobileScore: forensic?.lighthouse?.mobileScore ?? null,
          lcpSeconds: forensic?.lighthouse?.lcpSeconds ?? null,
          brokenLinksCount: forensic?.brokenLinks.length ?? 0,
        }
      : undefined,
  };

  return { research, issues, mobileScreenshotUrl, desktopScreenshotUrl };
}

// ---------------------------------------------------------------------------
// Independent multi-signal prospect research
// ---------------------------------------------------------------------------

const KEY_SUBPAGES = [
  "about",
  "our-story",
  "mission",
  "team",
  "staff",
  "leadership",
  "pastor",
  "services",
  "work",
  "ministries",
];
const KEY_PAGE_TIMEOUT_MS = 5_000;

async function fetchKeyPage(url: string): Promise<{ url: string; html: string } | null> {
  if (!isFetchableUrl(url)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), KEY_PAGE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
      },
    });
    if (!res.ok) return null;
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType && !contentType.includes("html")) return null;
    return { url, html: (await res.text()).slice(0, 200_000) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch homepage + high-signal subpages in parallel (5s per page). */
async function inspectKeyPages(
  website: string,
  homepageHtml: string | undefined,
): Promise<{ url: string; html: string }[]> {
  const base = normalizeWebsite(website);
  if (!base) return [];
  const urls = KEY_SUBPAGES.map((path) => new URL(path, base.endsWith("/") ? base : `${base}/`).toString());
  const pages = await Promise.all(urls.map((url) => fetchKeyPage(url)));
  const found = pages.filter((page): page is { url: string; html: string } => Boolean(page));
  if (homepageHtml) found.unshift({ url: base, html: homepageHtml });
  return found;
}

const ROLE_WORDS =
  "Pastor|Lead Pastor|Senior Pastor|Associate Pastor|Reverend|Rev\\.?|Father|Founder|Co-Founder|Owner|Director|Head of School|Principal|CEO|President";

export interface DecisionMakerEvidence {
  name: string;
  role: string;
  /** The exact page the name was found on (not just the homepage). */
  source_url: string;
  /** Exact words from that page containing the role and name. */
  exact_quote: string;
}

/** Real founder/owner/pastor name verified from page copy — never invented. */
export function extractDecisionMakerWithEvidence(
  pages: { url: string; html: string }[],
  companyName?: string | null,
): DecisionMakerEvidence | null {
  // The regex can only see capitalised words, so "Pastor Lewis Directions Adams"
  // (a nav link and the church's own name glued to a person) matches it. Every
  // candidate is truncated to the clean human part before it is accepted.
  const cleanName = (raw: string): string | null =>
    sanitizeContactNameKeepingTitle(raw, { companyName }) || null;
  const roleFirst = new RegExp(`(?:${ROLE_WORDS})\\s+([A-Z][a-z]+(?:\\s+[A-Z][a-z'’-]+){0,2})`);
  const nameFirst = new RegExp(`([A-Z][a-z]+(?:\\s+[A-Z][a-z'’-]+){1,2})\\s*[,|–—-]\\s*(?:${ROLE_WORDS})`);
  for (const page of pages) {
    const text = stripHtml(page.html).slice(0, 60_000);
    for (const match of text.matchAll(new RegExp(roleFirst.source, "g"))) {
      const name = cleanName((match[1] ?? "").trim());
      if (!name) continue;
      const role = (match[0] ?? "").replace(match[1] ?? "", "").replace(/[,\s]+$/, "").trim();
      if (/^[A-Z]/.test(name)) {
        return { name, role, source_url: page.url, exact_quote: (match[0] ?? "").trim() };
      }
    }
    for (const match of text.matchAll(new RegExp(nameFirst.source, "g"))) {
      const name = cleanName((match[1] ?? "").trim());
      if (!name) continue;
      const role = (match[2] ?? "").trim();
      return { name, role, source_url: page.url, exact_quote: (match[0] ?? "").trim() };
    }
  }
  return null;
}

export function extractDecisionMaker(
  pages: { url: string; html: string }[],
  companyName?: string | null,
): { name: string; role: string } | null {
  const found = extractDecisionMakerWithEvidence(pages, companyName);
  return found ? { name: found.name, role: found.role } : null;
}

export interface IndependentResearchOutcome {
  research: ResearchResult;
  issues: VerifiedSiteIssue[];
  appreciationHooks: string[];
  decisionMaker: { name: string; role: string } | null;
  needsManualResearch: boolean;
  manualResearchReason: string | null;
  webSearchUsed: boolean;
  pagesInspected: string[];
  /** Lead after the research patch (status/fields transitioned). */
  lead: Lead;
  researchOk: boolean;
  /** True only when the patch was written and the row confirmed. */
  persisted: boolean;
}

/**
 * The single research engine behind Initial Compose, Rewrite, Refine, single
 * Re-Research & Redraft and batch Re-Research & Rewrite.
 *
 * Layer A: deep DOM/nav/layout/date/vision audit + homepage and high-signal
 * subpages in parallel. Layer B: live web search fallback when the site is thin,
 * blocked or JS-heavy, so decisions are still grounded in real public facts.
 * With forceFresh the stored record is bypassed, never recycled.
 */
export async function runIndependentProspectResearch(
  lead: Lead,
  options?: {
    ownerId?: string;
    forceFresh?: boolean;
    persist?: boolean;
    now?: number;
    deep?: (lead: Lead) => Promise<{ research: ResearchResult; issues: VerifiedSiteIssue[] }>;
    search?: (query: string) => Promise<{ results: { title: string; snippet: string; url: string }[] }>;
    /** Test injection: skip the live subpage fetch. */
    pages?: { url: string; html: string }[];
  },
): Promise<IndependentResearchOutcome> {
  const ownerId = options?.ownerId ?? lead.ownerId ?? "anonymous";
  const deep = options?.deep
    ? await options.deep(lead)
    : await runDeepLeadResearch(lead, { forceRefresh: options?.forceFresh !== false });

  const website = inferLeadWebsite(lead);
  const entityMismatch = deep.research.entity_mismatch === true;
  const injected = options?.pages;
  const homepageHtml = website && injected === undefined ? (await fetchSite(website))?.html ?? undefined : undefined;
  const pages = injected ?? (website ? await inspectKeyPages(website, homepageHtml) : []);

  const stamp = new Date(options?.now ?? Date.now()).toISOString();
  // Hooks carried over from a previous record have no page-level provenance
  // in this run, and hooks from a mismatched site belong to somebody else:
  // neither may be presented as verified evidence for this lead.
  const hooks = new Set<string>(entityMismatch ? [] : (deep.research.appreciation_hooks ?? []));
  const provenance: ResearchProvenance[] = [];
  for (const hook of deep.research.appreciation_hooks ?? []) {
    if (entityMismatch) continue;
    provenance.push({
      field: "appreciation_hook",
      value: hook,
      source_url: website ?? "",
      source_type: "official_site",
      exact_quote: "",
      confidence: "uncertain",
    });
  }
  if (!entityMismatch) {
    for (const page of pages) {
      for (const item of extractAppreciationHooksWithEvidence(page.html, analyseSiteHtml(page.html))) {
        hooks.add(item.hook);
        provenance.push({
          field: "appreciation_hook",
          value: item.hook,
          source_url: page.url,
          source_type: page.url === website ? "official_site" : "subpage",
          exact_quote: item.exactQuote,
          confidence: "verified",
          checked_at: stamp,
        });
      }
    }
  }
  let decisionMakerEvidence: ResearchDecisionMakerEvidence | null = entityMismatch
    ? null
    : extractDecisionMakerWithEvidence(pages, lead.business);
  let decisionMaker: { name: string; role: string } | null = decisionMakerEvidence
    ? { name: decisionMakerEvidence.name, role: decisionMakerEvidence.role }
    : null;
  if (decisionMakerEvidence) {
    provenance.push({
      field: "decision_maker",
      value: `${decisionMakerEvidence.name}${decisionMakerEvidence.role ? ` — ${decisionMakerEvidence.role}` : ""}`,
      source_url: decisionMakerEvidence.source_url,
      source_type: decisionMakerEvidence.source_url === website ? "official_site" : "subpage",
      exact_quote: decisionMakerEvidence.exact_quote,
      confidence: "verified",
      checked_at: stamp,
    });
  }
  let webSearchUsed = false;

  // Layer B: independent live web search when the site is thin or nameless.
  if (hooks.size < 2 || !decisionMaker) {
    webSearchUsed = true;
    try {
      const query = [lead.business, lead.location, "founder OR owner OR pastor OR about OR mission"].filter(Boolean).join(" ");
      const searchImpl =
        options?.search ??
        ((q: string) =>
          WebSearchService.search(q, { maxResults: 5, bypassCache: true }).then((res) => ({
            results: res.results.map((r) => ({ title: r.title ?? "", snippet: r.snippet ?? "", url: r.url ?? "" })),
          })));
      const found = await searchImpl(query);
      for (const result of found.results ?? []) {
        const snippet = result.snippet.replace(/\s+/g, " ").trim();
        // Entity match first: a different "church" or company in the snippet
        // must never leak its staff or facts into this lead's email.
        if (!snippetMatchesEntity({ url: result.url, text: `${result.title} ${snippet}` }, lead)) continue;
        if (snippet.length >= 30) {
          const hook = `Publicly reported (${result.title.slice(0, 70)}): "${snippet.slice(0, 150)}"`;
          hooks.add(hook);
          provenance.push({
            field: "appreciation_hook",
            value: hook,
            source_url: result.url,
            source_type: "web_search",
            exact_quote: snippet.slice(0, 300),
            confidence: "verified",
            checked_at: stamp,
          });
        }
        if (!decisionMaker) {
          const match = new RegExp(`(?:${ROLE_WORDS})\\s+([A-Z][a-z]+(?:\\s+[A-Z][a-z'’-]+){0,2})`).exec(snippet);
          const searchedName = match?.[1] ? sanitizeContactName(match[1], { companyName: lead.business }).name : null;
          if (searchedName && match?.[1] && snippet.toLowerCase().includes(match[1].toLowerCase())) {
            decisionMaker = { name: searchedName, role: match[0].replace(match[1], "").trim() };
            decisionMakerEvidence = {
              name: searchedName,
              role: decisionMaker.role,
              source_url: result.url,
              exact_quote: snippet.slice(0, 300),
            };
            provenance.push({
              field: "decision_maker",
              value: `${match[1]} — ${decisionMaker.role}`,
              source_url: result.url,
              source_type: "web_search",
              exact_quote: snippet.slice(0, 300),
              confidence: "verified",
              checked_at: stamp,
            });
          }
        }
      }
    } catch {
      /* search is a bonus signal: never block drafting on it */
    }
  }

  const issues = verifiedOnlyIssues(deep.issues);
  const unverifiedIssues = partitionIssuesByVerification([
    ...filterGroundedSiteIssues(deep.issues),
    ...(deep.research.unverified_site_issues ?? []),
  ]).unverified;
  for (const issue of [...issues, ...unverifiedIssues]) {
    provenance.push({
      field: "verified_issue",
      value: `${issue.category}: ${issue.issue}`,
      source_url: issue.source_url ?? "",
      source_type: issue.evidence_type === "lighthouse" ? "lighthouse" : "dom_audit",
      // Only words actually copied from the page are an exact quote; a
      // measurement or paraphrase must not be dressed up as one.
      exact_quote: issue.exact_quote ?? "",
      confidence: issue.verification === "verified" ? "verified" : "uncertain",
      checked_at: issue.checked_at,
    });
  }
  const appreciationHooks = Array.from(hooks).slice(0, 6);
  const needsManualResearch = appreciationHooks.length === 0 && issues.length === 0;
  const manualResearchReason = needsManualResearch && entityMismatch
    ? (deep.research.entity_mismatch_reason ??
      "The researched site does not plausibly belong to this lead. Check the website on the record before drafting.")
    : needsManualResearch
      ? `No verifiable public facts were found for ${lead.business ?? "this prospect"} — the site was unreachable or too thin and public search returned nothing usable. Verify a hook manually before drafting.`
      : null;

  const draftResearch: ResearchResult = {
    ...deep.research,
    appreciation_hooks: appreciationHooks,
    decision_maker: decisionMaker,
    needs_manual_research: needsManualResearch,
    manual_research_reason: manualResearchReason,
    personalized_hook_candidates: Array.from(
      new Set([
        ...(deep.research.personalized_hook_candidates ?? []),
        ...appreciationHooks,
        ...issues.slice(0, 3).map((issue) => `${issue.category}: ${issue.issue.slice(0, 90)}`),
      ]),
    ).slice(0, 6),
    provenance: provenance.slice(0, 24),
    verified_site_issues: issues,
    unverified_site_issues: unverifiedIssues,
    research_status: "limited_public_info",
    checked_at: stamp,
    // Contact state is current, never inherited: a stale "Needs Contact
    // Verification" kept complete research incomplete after verification,
    // and a stale "Verified" would fake the gate the other way.
    contact_verification_status: assessEmailGate(lead).verified
      ? "Verified"
      : "Needs Contact Verification",
    // Current gaps only — never the previous run's missing list.
    missing_data: needsManualResearch ? ["Verified personalization facts"] : [],
  };
  // Honest finalisation: verified only when summary, timestamp, website
  // check and sourced evidence are all present. A reachable site with
  // sourced appreciation evidence but no website issues can be verified;
  // issues without evidence/timestamp cannot. Missing items are explicit.
  const completeness = assessResearchCompleteness({ research: draftResearch, researchAt: stamp });
  const research: ResearchResult = {
    ...draftResearch,
    research_status: completeness.complete ? "verified" : "limited_public_info",
    missing_data: completeness.complete ? [] : completeness.missing,
  };

  const built = buildResearchLeadPatch({
    lead,
    research,
    researchAt: stamp,
    complete: completeness.complete,
    website: entityMismatch ? null : website,
    decisionMaker,
    decisionMakerEvidence,
  });

  let persisted = false;
  if (options?.persist !== false) {
    // A research result that did not save must never be counted verified:
    // throw so the job retries/fails honestly instead of reporting success
    // while the queue never moves.
    if (!supabaseServer) {
      throw new Error(
        `Research finished for ${lead.business ?? lead.id} but the workspace database is not configured, so it was not saved.`,
      );
    }
    const { data: saved, error: persistError } = await supabaseServer
      .from("leads")
      .update(built.patch as never)
      .eq("id", lead.id)
      .eq("owner_id", ownerId)
      .select("id")
      .maybeSingle();
    if (persistError || !saved) {
      throw new Error(
        `Research finished for ${lead.business ?? lead.id} but could not be saved: ${persistError?.message ?? "lead row not found for this owner"}`,
      );
    }
    persisted = true;
  }

  return {
    research: built.lead.research ?? research,
    issues,
    appreciationHooks,
    decisionMaker,
    needsManualResearch,
    manualResearchReason,
    webSearchUsed,
    pagesInspected: pages.map((page) => page.url),
    lead: built.lead,
    researchOk: completeness.complete,
    persisted,
  };
}

// ---------------------------------------------------------------------------
// LLM research workflow
// ---------------------------------------------------------------------------

const RESEARCH_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    business_name_confirmed: { type: Type.BOOLEAN },
    industry: { type: Type.STRING },
    summary: { type: Type.STRING, description: "2-4 sentences describing what the business does, for whom." },
    website_status: { type: Type.STRING, enum: ["no_site_known", "unreachable", "reachable", "not_checked"] },
    website_facts: { type: Type.ARRAY, items: { type: Type.STRING } },
    verified_facts: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: { fact: { type: Type.STRING }, source: { type: Type.STRING } },
        required: ["fact", "source"],
      },
    },
    findings: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          area: { type: Type.STRING },
          observation: { type: Type.STRING },
          severity: { type: Type.STRING, enum: ["low", "medium", "high"] },
          evidence: { type: Type.STRING },
        },
        required: ["area", "observation", "severity", "evidence"],
      },
    },
    inferences: { type: Type.ARRAY, items: { type: Type.STRING } },
    opportunities: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          opportunity: { type: Type.STRING },
          service: { type: Type.STRING },
          rationale: { type: Type.STRING },
        },
        required: ["opportunity", "service", "rationale"],
      },
    },
    recommended_angle: { type: Type.STRING },
    confidence: { type: Type.INTEGER },
    insufficient_data: { type: Type.BOOLEAN },
    notes: { type: Type.STRING },
    score: { type: Type.INTEGER },
    tier: { type: Type.STRING, enum: ["A", "B", "C", "DISQUALIFIED"] },
    kill_switch_triggered: { type: Type.BOOLEAN },
    disqualification_reason: { type: Type.STRING },
    missing_data: { type: Type.ARRAY, items: { type: Type.STRING } },
    awareness_level: {
      type: Type.STRING,
      enum: ["Unaware", "Problem-Aware", "Solution-Aware", "Product-Aware", "Most-Aware"],
    },
    recommended_template_id: {
      type: Type.STRING,
      enum: ["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9", "T10", "T11", "T12"],
    },
    personalized_hook_candidates: { type: Type.ARRAY, items: { type: Type.STRING } },
    verified_site_issues: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          category: {
            type: Type.STRING,
            enum: ["navigation", "layout_visual", "outdated_content", "performance_mobile", "missing_pathway", "broken_link"],
          },
          severity: { type: Type.STRING, enum: ["major", "minor"] },
          issue: { type: Type.STRING },
          fix: { type: Type.STRING },
          evidence_type: {
            type: Type.STRING,
            enum: ["vision_screenshot", "dom_verified", "lighthouse", "http_status", "date_check"],
          },
          proof: { type: Type.STRING },
        },
        required: ["category", "issue", "fix", "evidence_type", "proof"],
      },
    },
    mobile_screenshot_url: { type: Type.STRING },
    desktop_screenshot_url: { type: Type.STRING },
  },
  required: [
    "business_name_confirmed",
    "industry",
    "summary",
    "website_status",
    "website_facts",
    "verified_facts",
    "findings",
    "inferences",
    "opportunities",
    "recommended_angle",
    "confidence",
    "insufficient_data",
    "notes",
    "score",
    "tier",
    "kill_switch_triggered",
    "missing_data",
    "awareness_level",
    "recommended_template_id",
    "personalized_hook_candidates",
    "verified_site_issues",
  ],
};

const RESEARCH_TASK = `Analyze this prospect strictly using Module 1 (Signal-Based Prospecting, Research Waterfall, Quantitative Scoring, Buyer Awareness & Anti-Hallucination Firewall) and the Active User Business Profile.

Mandatory Output Rules:
- Never invent facts, emails, names, social links, stats, or technical/DOM defects not verified in the supplied raw website snapshot or owner notes.
- If no website HTML was supplied, website_status must be "no_site_known" or "not_checked".
- Evaluate Hard Kill-Switches (KILL-1 scope/exclusion trap, KILL-2 inactive/abandoned with evidence, KILL-3 invalid/opted-out channel). If ANY triggers, set kill_switch_triggered=true, score=0, tier="DISQUALIFIED", and explain in disqualification_reason. Zero verifiable facts, an unreachable site or infrastructure failure is NOT a kill-switch: list it in missing_data instead.
- Score honestly 0-100 across Fit (0-25), WTP/Budget Proof (0-30), Trigger Timing (0-25), Reachability/Depth (0-20), mapping tier to A (80-100), B (65-79), C (50-64), or DISQUALIFIED (<50).
- List verified facts separately from missing_data (what is still unknown) and inferences.
- verified_site_issues must be structured {category, issue, fix, evidence_type, proof} objects. Every issue needs a concrete proof grounded in the supplied HTML, HTTP status, Lighthouse metrics, or a screenshot observation.
- If a check could not complete, leave the issue out entirely instead of guessing.`;

export async function researchLeadServer(
  lead: Lead,
  knowledge: string,
  options?: { model?: string; ownerId?: string; forceRefresh?: boolean },
): Promise<ResearchResult> {
  const cleanBiz = (lead.business ?? "").trim();
  const webQuery =
    cleanBiz && cleanBiz !== "(unknown)"
      ? `"${cleanBiz}" ${lead.location ? lead.location.trim() : ""} official website`
      : "";

  const ownerId = options?.ownerId ?? lead.ownerId ?? getActiveOwnerAiContext()?.ownerId ?? "anonymous";

  // The deep pipeline runs first so the model only reasons over verified proof.
  const deep = await runDeepLeadResearch(lead, options?.forceRefresh ? { forceRefresh: true } : undefined);

  const [inspected, searchRes] = await Promise.all([
    inspectProspectWebsite(lead.website, { timeoutMs: 5_000, checkContactPage: true }),
    webQuery
      ? WebSearchService.search(webQuery, { maxResults: 5, locationHint: lead.location ?? undefined }).catch(() => null)
      : Promise.resolve(null),
  ]);

  const siteBlock = inspected
    ? `WEBSITE CHECK (live fetch just now)
URL: ${inspected.url}
Final URL: ${inspected.finalUrl}
Reachable: ${inspected.reachable} (HTTP ${inspected.status})${inspected.error ? ` - ${inspected.error}` : ""}
Title: ${inspected.title || "(none)"}
Meta description: ${inspected.metaDescription || "(none)"}
H1: ${inspected.h1 || "(none)"}
HTTPS: ${inspected.https}
Mobile viewport meta tag: ${inspected.hasViewport}
Contact form present: ${inspected.hasContactForm}
Verified emails on page: ${inspected.emails.join(", ") || "(none)"}
Telephone links: ${inspected.phones.join(", ") || "(none)"}
Call-to-action phrases found: ${inspected.ctaPhrases.join(", ") || "(none)"}
Footer copyright year: ${inspected.copyrightYear ?? "(not found)"}
Detected platform: ${inspected.platform ?? "(unknown)"}
Approximate word count on homepage: ${inspected.wordCount}

DETERMINISTIC DEEP-AUDIT ISSUES (only these may be cited):
${buildVerifiedIssuesPromptBlock(deep.issues) || "(none found)"}

PAGE TEXT (truncated):
${(inspected.textSummary || "").slice(0, 2_500)}`
    : `WEBSITE CHECK: none available. ${
        lead.website ? "The stored URL could not be fetched." : "No website URL is stored for this prospect."
      }`;

  // Only snippets that plausibly belong to this lead may ground the model.
  const entitySearchResults = (searchRes?.results ?? []).filter((r) =>
    snippetMatchesEntity({ url: r.url, text: `${r.title} ${r.snippet}` }, lead),
  );
  const searchBlock =
    entitySearchResults.length > 0
      ? `\nLIVE WEB SEARCH CONTEXT:\n${entitySearchResults
          .slice(0, 5)
          .map((r, idx) => `[${idx + 1}] ${r.title} (${r.url}) — ${r.snippet}`)
          .join("\n")}`
      : "";

  let result: ResearchResult;
  try {
  const orchestrated = await buildOrchestratedSystemPrompt({
    workflow: "research_and_qualify",
    ownerId: options?.ownerId ?? lead.ownerId ?? null,
    knowledgeDigest: knowledge,
    taskInstructions: RESEARCH_TASK,
  });

  const user = `PROSPECT RECORD
Business: ${lead.business ?? "(unknown)"}
Contact: ${lead.contact_name ?? "(unknown)"} ${lead.role ? `(${lead.role})` : ""}
Email: ${lead.email ?? "(none)"}
Location: ${lead.location ?? "(unknown)"}
Industry (from source): ${lead.industry ?? "(unknown)"}
Source notes: ${lead.notes ?? "(none)"}
${lead.extra ? `Extra spreadsheet data: ${lead.extra}` : ""}

${siteBlock}${searchBlock}

${lead.manual_research ? `OWNER-SUPPLIED RESEARCH:\n${lead.manual_research}` : ""}

Run Workflow A (research_and_qualify) and return the complete structured JSON.`;

  result = (await LLMGateway.completeJSON<ResearchResult>({
    ownerId,
    taskType: "balanced",
    feature: "research",
    systemPrompt: orchestrated.system,
    messages: [{ role: "user", content: user }],
    schema: RESEARCH_SCHEMA,
    maxTokens: 1800,
  })).data;
  } catch (err) {
    // AI cooling/quota must not discard deterministic research that already
    // succeeded: return the proved partial record with no invented score,
    // tier or kill-switch. The caller saves it and transitions status;
    // qualification retries when a provider is usable again.
    const reason = err instanceof Error ? err.message : "AI provider unavailable";
    result = {
      ...deep.research,
      score: undefined,
      tier: undefined,
      kill_switch_triggered: false,
      disqualification_reason: null,
      missing_data: [],
      notes: [deep.research.notes, `AI research narrative unavailable (${reason.slice(0, 240)}); deterministic evidence saved.`]
        .filter(Boolean)
        .join("\n")
        .slice(0, 1_500),
    };
  }

  const killReason = result.disqualification_reason || "";
  // A model kill-switch based on infrastructure failure / no facts is not
  // evidence about the lead and must not disqualify it.
  const killSwitch = Boolean(
    result.kill_switch_triggered &&
      !isInfrastructureFailureReason(killReason) &&
      (isHardDisqualifierReason(killReason) || deep.research.research_status === "verified"),
  );
  const clampedScore = killSwitch
    ? 0
    : Math.max(0, Math.min(100, Number(result.score ?? result.confidence ?? 0)));
  // The model adds scoring and narrative; verified proof always comes from
  // the deterministic pipeline. A model-only issue has no checked source
  // page behind it, so it is kept visible as needs-check, never verified.
  const verifiedIssues = verifiedOnlyIssues(deep.issues);
  const modelOnlyIssues = filterGroundedSiteIssues(result.verified_site_issues ?? [])
    .filter(
      (modelIssue) =>
        !verifiedIssues.some(
          (known) =>
            known.category === modelIssue.category &&
            known.issue.toLowerCase() === modelIssue.issue.toLowerCase(),
        ),
    )
    .map((issue) => ({ ...issue, verification: "unverified" as const }));
  const unverifiedIssues = partitionIssuesByVerification([
    ...(deep.research.unverified_site_issues ?? []),
    ...modelOnlyIssues,
  ]).unverified;

  const merged: ResearchResult = {
    ...result,
    ...deep.research,
    verified_site_issues: verifiedIssues,
    unverified_site_issues: unverifiedIssues,
    audit_evidence: deep.research.audit_evidence,
    mobile_screenshot_url: deep.mobileScreenshotUrl,
    desktop_screenshot_url: deep.desktopScreenshotUrl,
    score: killSwitch ? clampedScore : deep.research.research_status === "verified" ? clampedScore : (lead.score ?? undefined),
    kill_switch_triggered: killSwitch,
    disqualification_reason: killSwitch ? result.disqualification_reason || "Hard kill-switch triggered." : null,
    tier: killSwitch
      ? "DISQUALIFIED"
      : deep.research.research_status === "verified"
        ? clampedScore >= 80
          ? "A"
          : clampedScore >= 65
            ? "B"
            : clampedScore >= 50
              ? "C"
              : "DISQUALIFIED"
        : undefined,
    checked_at: new Date().toISOString(),
    technical_signals: deep.research.technical_signals,
    // Deep spread would otherwise erase the model's current gap list.
    missing_data: result.missing_data ?? [],
    contact_verification_status: assessEmailGate(lead).verified
      ? "Verified"
      : "Needs Contact Verification",
  };
  const completeness = assessResearchCompleteness({
    research: merged,
    researchAt: merged.checked_at,
  });
  return {
    ...merged,
    research_status: completeness.complete ? "verified" : "limited_public_info",
    missing_data: completeness.complete ? [] : completeness.missing,
  };
}
