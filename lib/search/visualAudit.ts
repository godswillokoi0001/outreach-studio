import type { VerifiedSiteIssue } from "@/lib/types";
import { stampEvidence } from "@/lib/research-evidence";

/**
 * Deterministic messy-UI inspection. Zero LLM calls: every finding is derived
 * from tags, inline CSS and live image responses in the fetched HTML, so it
 * keeps working while every free LLM is rate limited.
 */

const MAJOR_EVENT_WORDS =
  /\b(festival|fair|concert|event|webinar|sale|open day|open house|holiday|christmas|easter|summer camp|registration|conference|workshop|class|service times?)\b/i;

const CTA_RE =
  /\b(book|schedule|call|quote|estimate|contact|get started|request|appointment|consult|demo|buy now|order now|sign up)\b/i;

function cleanText(chunk: string): string {
  return chunk
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Returns undeniable structural/visual defects only. `today` is injectable so
 * expired-year detection is testable instead of dependent on the wall clock.
 */
export function inspectVisualAndStructuralMess(
  html: string,
  options?: { today?: Date; sourceUrl?: string | null; checkedAt?: string },
): VerifiedSiteIssue[] {
  if (!html || !html.trim()) return [];
  const today = options?.today ?? new Date();
  const issues: VerifiedSiteIssue[] = [];
  const lower = html.toLowerCase();

  // 1. Legacy table layouts / deprecated typography tags.
  const tableOpen = (html.match(/<table\b/gi) ?? []).length;
  const nestedTable = /<table\b[\s\S]*?<table\b/i.test(html);
  if (nestedTable || tableOpen >= 2) {
    issues.push({
      severity: "major",
      category: "layout_visual",
      issue: `Page is built with ${tableOpen || "nested"} HTML table${tableOpen === 1 ? "" : "s"}, so the layout is rigid and breaks on phones`,
      fix: "Rebuild the page grid with semantic sections and CSS flex/grid instead of table layout",
      evidence_type: "dom_verified",
      proof: `Served HTML contains ${tableOpen} <table> tag(s)${nestedTable ? ", including a nested table" : ""}`,
    });
  }
  const legacy = ["center", "font", "marquee"].filter((tag) =>
    new RegExp(`<${tag}\\b`, "i").test(html),
  );
  if (legacy.length > 0) {
    issues.push({
      severity: "major",
      category: "layout_visual",
      issue: `Page still uses deprecated <${legacy.join(">/<")}> tag${legacy.length === 1 ? "" : "s"}, which render inconsistently and look outdated`,
      fix: "Replace deprecated tags with CSS styling and standard semantic elements",
      evidence_type: "dom_verified",
      proof: `Served HTML contains deprecated <${legacy.join(">, <")}> tag(s)`,
    });
  }

  // 2. Inline style soup with conflicting typography/colours.
  const inlineStyles = html.match(/style\s*=\s*["'][^"']+["']/gi) ?? [];
  if (inlineStyles.length > 25) {
    const fonts = new Set(
      inlineStyles.flatMap((s) => (s.match(/font-family\s*:\s*([^;"']+)/gi) ?? []).map((f) => f.toLowerCase())),
    );
    const colors = new Set(
      inlineStyles.flatMap((s) => (s.match(/(?:^|[;:\s])color\s*:\s*([^;"']+)/gi) ?? []).map((c) => c.toLowerCase())),
    );
    if (fonts.size >= 3 || colors.size >= 6 || inlineStyles.length > 40) {
      issues.push({
        severity: "major",
        category: "layout_visual",
        issue: `Page styling is a patchwork of ${inlineStyles.length} inline style blocks with ${fonts.size} conflicting font stack(s) and ${colors.size} text colour(s), so it looks visually inconsistent`,
        fix: "Move styling into one stylesheet with a single type scale and a deliberate colour palette",
        evidence_type: "dom_verified",
        proof: `${inlineStyles.length} inline style attributes; ${fonts.size} distinct font-family values; ${colors.size} distinct text colours`,
      });
    }
  }

  // 3. Navigation: missing, collapsed to one item, or crammed.
  const navBlocks = (html.match(/<(?:header|nav)\b[\s\S]*?<\/(?:header|nav)>/gi) ?? []).join("\n");
  const navLinks = navBlocks.match(/<a\b[^>]*href=["'][^"'#][^"']*["'][^>]*>[\s\S]*?<\/a>/gi) ?? [];
  const navLabels = Array.from(
    new Set(navLinks.map((a) => cleanText(a)).filter((label) => label.length > 0)),
  );
  if (!/<(?:nav|header)\b/i.test(html)) {
    issues.push({
      severity: "major",
      category: "navigation",
      issue: "Page has no <nav> or <header> element, so there is no clear, labelled way around the site",
      fix: "Add a semantic header/navigation with links to the key pages",
      evidence_type: "dom_verified",
      proof: "Served HTML contains neither <nav> nor <header>",
    });
  } else if (navLabels.length === 1) {
    issues.push({
      severity: "major",
      category: "navigation",
      issue: `Navigation contains a single link (“${navLabels[0]}”), leaving visitors with nowhere else to go`,
      fix: "Add real navigation links for About, Services and Contact",
      evidence_type: "dom_verified",
      proof: `Only one unique navigation link label found: “${navLabels[0]}”`,
    });
  } else if (navLabels.length > 12) {
    issues.push({
      severity: "major",
      category: "navigation",
      issue: `Top navigation crams ${navLabels.length} links into one bar, so it wraps and is hard to scan or tap`,
      fix: "Reduce the top bar to 5-7 primary links and move the rest into grouped menus",
      evidence_type: "dom_verified",
      proof: `Header/nav contains ${navLabels.length} unique link labels`,
    });
  }

  // 4. Heading structure.
  const h1Count = (html.match(/<h1\b/gi) ?? []).length;
  if (h1Count === 0) {
    issues.push({
      severity: "major",
      category: "layout_visual",
      issue: "Page has no <h1>, so visitors and search engines get no clear headline",
      fix: "Add one descriptive <h1> headline at the top of the page",
      evidence_type: "dom_verified",
      proof: "Served HTML contains 0 <h1> elements",
    });
  } else if (h1Count >= 4) {
    issues.push({
      severity: "major",
      category: "layout_visual",
      issue: `Page uses ${h1Count} competing <h1> headings, so no single message stands out`,
      fix: "Keep one <h1> for the page headline and demote the rest to <h2>/<h3>",
      evidence_type: "dom_verified",
      proof: `Served HTML contains ${h1Count} <h1> elements`,
    });
  }

  // 5. Wall of text with no visual hierarchy.
  const paragraphs = html.match(/<p\b[^>]*>[\s\S]*?<\/p>/gi) ?? [];
  const longParagraphs = paragraphs
    .map((p) => cleanText(p).split(/\s+/).filter(Boolean).length)
    .filter((words) => words >= 70);
  const headingCount = (html.match(/<h[2-3]\b/gi) ?? []).length;
  if (longParagraphs.length >= 5 && headingCount < 3) {
    issues.push({
      severity: "major",
      category: "layout_visual",
      issue: `${longParagraphs.length} dense text blocks run 70+ words each with only ${headingCount} subheading(s), so the page reads as a wall of text`,
      fix: "Break copy into short scannable sections with subheadings, bullets and space",
      evidence_type: "dom_verified",
      proof: `${longParagraphs.length} paragraphs >= 70 words; ${headingCount} <h2>/<h3> headings`,
    });
  }

  // 6. Expired years still promoted (events, banners, copyright traps).
  const visibleText = cleanText(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " "),
  );
  const currentYear = today.getUTCFullYear();
  const yearMatches = Array.from(visibleText.matchAll(/\b(20\d{2})\b/g));
  const expired = yearMatches.find((m) => {
    const year = Number(m[1]);
    if (year >= currentYear || year < currentYear - 5) return false;
    const windowText = visibleText.slice(Math.max(0, (m.index ?? 0) - 80), (m.index ?? 0) + 80);
    return MAJOR_EVENT_WORDS.test(windowText);
  });
  if (expired) {
    const context = visibleText
      .slice(Math.max(0, (expired.index ?? 0) - 60), (expired.index ?? 0) + 70)
      .trim();
    issues.push({
      severity: "major",
      category: "outdated_content",
      issue: `Homepage still promotes a ${expired[1]} event/promotion that has already passed`,
      fix: "Remove or archive expired promotions and feature current information",
      evidence_type: "date_check",
      proof: `Visible page text reads “…${context}…” (current year ${currentYear})`,
      exact_quote: context, 
    });
  }

  // 7. Broken/placeholder images.
  const imgSources = (html.match(/<img\b[^>]*>/gi) ?? [])
    .map((tag) => tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1] ?? "")
    .filter((src) => src && !/^data:/i.test(src));
  const placeholderImage = imgSources.find((src) =>
    /(?:^|\/)(?:placeholder|placehold\.co|via\.placeholder|dummy|blank\.(?:gif|png)|transparent\.(?:gif|png))(?:\/|\.|$)/i.test(
      src,
    ),
  );
  if (placeholderImage) {
    issues.push({
      severity: "major",
      category: "layout_visual",
      issue: "Page displays a placeholder/dummy image instead of real photography",
      fix: "Replace placeholder graphics with real photos of the team, work or location",
      evidence_type: "dom_verified",
      proof: `<img src="${placeholderImage}">`,
    });
  } else if (imgSources.length === 0 && /<body\b/i.test(html)) {
    issues.push({
      severity: "minor",
      category: "layout_visual",
      issue: "Page has no images at all, so it feels sparse and text-only",
      fix: "Add one or two real, relevant photos near the top of the homepage",
      evidence_type: "dom_verified",
      proof: "Served HTML contains 0 <img> elements",
    });
  }

  // 8. Minor conversion-path notes (explicitly minor).
  const aboveFold = html.slice(0, 8_000);
  if (!CTA_RE.test(cleanText(aboveFold))) {
    issues.push({
      severity: "minor",
      category: "missing_pathway",
      issue: "The top of the homepage has no clear button to enquire or book",
      fix: "Add one plain primary action, such as a booking or contact link",
      evidence_type: "dom_verified",
      proof: "No booking/call/contact action text found in the first 8,000 characters of HTML",
    });
  }
  const hasBooking = /(?:book|schedule|appointment|reserve|contact|get a quote|request a quote)/i.test(
    cleanText(html),
  );
  if (!hasBooking) {
    issues.push({
      severity: "minor",
      category: "missing_pathway",
      issue: "No booking/contact path is visible on the page",
      fix: "Add a visible booking or enquiry link near the top of the page",
      evidence_type: "dom_verified",
      proof: "Page text contains no booking, scheduling, quote or contact wording",
    });
  }
  const wordCount = visibleText.split(/\s+/).filter(Boolean).length;
  if (wordCount > 0 && wordCount < 120) {
    issues.push({
      severity: "minor",
      category: "layout_visual",
      issue: `Page has only about ${wordCount} words, so visitors get too little context`,
      fix: "Add a short section explaining who you help, what you offer and proof",
      evidence_type: "dom_verified",
      proof: `Visible page text is ~${wordCount} words`,
    });
  }

  void lower;
  const checkedAt = options?.checkedAt ?? today.toISOString();
  return sortBySeverity(
    issues.map((issue) => stampEvidence(issue, { sourceUrl: options?.sourceUrl, checkedAt })),
  );
}

/** Major first, then minor; stable within a severity. */
export function sortBySeverity<T extends { severity?: "major" | "minor" }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const rank = (s?: "major" | "minor") => (s === "major" ? 0 : 1);
    return rank(a.severity) - rank(b.severity);
  });
}

/**
 * Live 404 probe for sampled <img> sources. Deterministic network check, never
 * an LLM call; limited so a page cannot stall research.
 */
export async function checkBrokenImagesParallel(
  baseUrl: string,
  html: string,
  maxImages = 5,
): Promise<VerifiedSiteIssue[]> {
  try {
    new URL(baseUrl);
  } catch {
    return [];
  }
  const sources: string[] = [];
  for (const tag of html.match(/<img\b[^>]*>/gi) ?? []) {
    const src = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1] ?? "";
    if (!src || /^data:/i.test(src) || /^javascript:/i.test(src)) continue;
    try {
      const resolved = new URL(src, baseUrl);
      if (!/^https?:$/.test(resolved.protocol)) continue;
      const clean = resolved.toString();
      if (!sources.includes(clean)) sources.push(clean);
    } catch {
      /* ignore malformed src */
    }
    if (sources.length >= maxImages) break;
  }
  if (sources.length === 0) return [];

  const checks = await Promise.all(
    sources.map(async (url) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3_000);
      try {
        const res = await fetch(url, {
          method: "GET",
          redirect: "follow",
          signal: controller.signal,
          cache: "no-store",
          headers: { "User-Agent": "Mozilla/5.0 (compatible; OutreachStudioAudit/1.0)" },
        });
        if (res.status === 404 || res.status === 410) return { url, status: res.status };
        return null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  const broken = checks.find((c): c is { url: string; status: number } => c !== null);
  if (!broken) return [];
  return [
    {
      severity: "major",
      category: "broken_link",
      issue: `A page image returns HTTP ${broken.status} and appears broken to visitors`,
      fix: "Restore the missing image or replace it with a real, compressed photo",
      evidence_type: "http_status",
      proof: `${broken.url} -> HTTP ${broken.status}`,
      source_url: broken.url,
      checked_at: new Date().toISOString(),
      verification: "verified" as const,
    },
  ];
}
