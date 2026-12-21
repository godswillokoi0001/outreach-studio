/**
 * Research evidence honesty: source threading, freemail exclusion and the
 * entity-match guard.
 *
 * A website issue may only be labelled "verified" when it carries a real
 * source URL (the page that was actually checked) and a checked-at timestamp.
 * Model/vision observations and legacy records without that provenance stay
 * visible as unverified ("needs check") instead of being presented as proof.
 * Nothing here touches the network; every helper is pure and unit-testable.
 */

/**
 * Free-mail / ISP mailbox domains. A lead whose only address is on one of
 * these has no company website to infer — auditing gmail.com as if it were
 * the prospect's site would invent findings about the wrong entity.
 */
export const FREEMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "yahoo.co.uk",
  "yahoo.ca",
  "yahoo.com.au",
  "yahoo.in",
  "ymail.com",
  "rocketmail.com",
  "outlook.com",
  "outlook.co.uk",
  "hotmail.com",
  "hotmail.co.uk",
  "live.com",
  "live.co.uk",
  "msn.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "aol.co.uk",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "gmx.com",
  "gmx.co.uk",
  "gmx.de",
  "mail.com",
  "yandex.com",
  "yandex.ru",
  "zoho.com",
  "fastmail.com",
  "tutanota.com",
  "tuta.io",
  "hushmail.com",
  "comcast.net",
  "att.net",
  "sbcglobal.net",
  "verizon.net",
  "cox.net",
  "charter.net",
  "earthlink.net",
  "btinternet.com",
  "sky.com",
  "virginmedia.com",
  "talktalk.net",
  "orange.fr",
  "free.fr",
  "web.de",
  "t-online.de",
  "163.com",
  "126.com",
  "qq.com",
  "sina.com",
  "naver.com",
  "daum.net",
  "rediffmail.com",
  "inbox.com",
  "mail.ru",
  "bk.ru",
  "list.ru",
]);

/** Hostname of a URL or bare host, lower-cased without a leading www. */
export function hostOfUrl(raw: string | null | undefined): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    return url.hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

/** True when a domain, email address or URL belongs to a free-mail provider. */
export function isFreemailDomain(source: string | null | undefined): boolean {
  const value = String(source ?? "").trim().toLowerCase();
  if (!value) return false;
  const host = value.includes("@")
    ? value.slice(value.lastIndexOf("@") + 1).replace(/[^a-z0-9.-]/g, "")
    : hostOfUrl(value);
  if (!host) return false;
  if (FREEMAIL_DOMAINS.has(host)) return true;
  // Subdomains of a freemail provider (mail.gmail.com) are still freemail.
  return Array.from(FREEMAIL_DOMAINS).some((domain) => host.endsWith(`.${domain}`));
}

/** Company domain of a work email; null for freemail or malformed addresses. */
export function emailCompanyDomain(email: string | null | undefined): string | null {
  const clean = String(email ?? "").trim().toLowerCase();
  const at = clean.lastIndexOf("@");
  if (at <= 0) return null;
  const domain = clean.slice(at + 1).replace(/[^a-z0-9.-]/g, "");
  if (!domain.includes(".") || isFreemailDomain(domain)) return null;
  return domain;
}

/**
 * The website to inspect for a lead: the stored website, or (only when that
 * is missing) the company domain of a work email. Freemail is never inferred
 * as a website, and a stored "website" that is really a freemail host is
 * rejected rather than audited.
 */
export function inferLeadWebsite(lead: {
  website?: string | null;
  email?: string | null;
}): string | null {
  const raw = String(lead.website ?? "").trim();
  if (raw) {
    try {
      const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
      const parsed = new URL(withScheme);
      if (!parsed.hostname.includes(".")) return null;
      if (isFreemailDomain(parsed.hostname)) return null;
      return parsed.toString();
    } catch {
      return null;
    }
  }
  const domain = emailCompanyDomain(lead.email);
  return domain ? `https://${domain}` : null;
}

const PLACEHOLDER_HOSTS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "example.invalid",
  "localhost",
  "test.com",
]);

/**
 * A source URL is real evidence only when it is an http(s) page on a public
 * host — never empty, never a placeholder, never a freemail provider page.
 */
export function isRealSourceUrl(raw: string | null | undefined): boolean {
  const value = String(raw ?? "").trim();
  if (!value) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.replace(/^www\./i, "").toLowerCase();
  if (!host.includes(".")) return false;
  if (PLACEHOLDER_HOSTS.has(host) || host.endsWith(".invalid") || host.endsWith(".local")) {
    return false;
  }
  if (isFreemailDomain(host)) return false;
  return true;
}

export interface EvidenceStamp {
  source_url?: string | null;
  checked_at?: string | null;
  exact_quote?: string | null;
  verification?: "verified" | "unverified" | string | null;
}

/**
 * An issue/evidence item is verified only with a real source URL, a valid
 * checked-at timestamp, and no explicit unverified marker (model/vision
 * observations are stamped unverified even though their page URL is known).
 */
export function isVerifiedEvidence(item: EvidenceStamp | null | undefined): boolean {
  if (!item) return false;
  if (item.verification === "unverified") return false;
  if (!isRealSourceUrl(item.source_url)) return false;
  const stamp = String(item.checked_at ?? "").trim();
  return Boolean(stamp) && !Number.isNaN(Date.parse(stamp));
}

/** Fill in missing provenance from the page that was actually checked. */
export function stampEvidence<T extends EvidenceStamp>(
  item: T,
  source: { sourceUrl: string | null | undefined; checkedAt: string },
): T {
  const sourceUrl = isRealSourceUrl(item.source_url)
    ? String(item.source_url).trim()
    : isRealSourceUrl(source.sourceUrl)
      ? String(source.sourceUrl).trim()
      : undefined;
  const checkedAt =
    item.checked_at && !Number.isNaN(Date.parse(item.checked_at))
      ? item.checked_at
      : source.checkedAt;
  const stamped: T = { ...item, source_url: sourceUrl, checked_at: checkedAt };
  if (stamped.verification !== "unverified") {
    stamped.verification = isVerifiedEvidence(stamped) ? "verified" : "unverified";
  }
  return stamped;
}

/** Split issues into honestly-verified and needs-check buckets. */
export function partitionIssuesByVerification<T extends EvidenceStamp>(
  issues: T[] | null | undefined,
): { verified: T[]; unverified: T[] } {
  const verified: T[] = [];
  const unverified: T[] = [];
  for (const issue of issues ?? []) {
    const labelled: T = {
      ...issue,
      verification: isVerifiedEvidence(issue) ? "verified" : "unverified",
    };
    (labelled.verification === "verified" ? verified : unverified).push(labelled);
  }
  return { verified, unverified };
}

// ---------------------------------------------------------------------------
// Entity match: is the researched site plausibly THIS lead?
// ---------------------------------------------------------------------------

/** Words that describe a category, not a specific organisation. */
const GENERIC_ORG_WORDS = new Set([
  "church", "churches", "ministries", "ministry", "presbyterian", "baptist",
  "catholic", "methodist", "anglican", "pentecostal", "assembly", "fellowship",
  "mission", "missions", "the", "and", "of", "for", "inc", "llc", "ltd",
  "company", "co", "group", "services", "service", "agency", "studio",
  "center", "centre", "academy", "school", "foundation", "parish", "chapel",
  "temple", "mosque", "synagogue", "cathedral", "diocese", "congregation",
  "saint", "st", "community", "international", "global", "national",
  "united", "general", "central",
]);

/**
 * Name words that are common in copy but still identifying in a title,
 * heading or domain ("Grace Presbyterian Church", "New Life Fellowship").
 * They only decide a match when the name has no distinctive token at all.
 */
const WEAK_ORG_WORDS = new Set([
  "first", "second", "third", "new", "life", "grace", "faith", "hope",
  "love", "north", "south", "east", "west", "river", "mount", "mountain",
  "valley", "harbor", "harbour", "cornerstone", "harvest", "victory",
  "trinity", "calvary", "bethel", "zion", "emmanuel", "redeemer",
]);

/** Distinctive tokens of an organisation name ("areumdown" out of the rest). */
export function entityNameTokens(name: string | null | undefined): string[] {
  return Array.from(
    new Set(
      String(name ?? "")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((token) => token.length > 2 && !GENERIC_ORG_WORDS.has(token)),
    ),
  );
}

export interface EntityMatchAssessment {
  status: "matched" | "mismatch" | "unknown";
  reason: string;
}

/**
 * Before research can be called verified, the researched site must plausibly
 * belong to the lead. A match is any of: the site host is the lead's work
 * email domain, a distinctive name token appears in the host, or every
 * distinctive token appears in the page title/heading/text. A reachable page
 * with real copy that mentions none of the distinctive tokens is a mismatch
 * (wrong website on the record, or a domain that changed hands). Thin or
 * script-only pages are "unknown" — not proof of a mismatch.
 */
export function assessEntityMatch(input: {
  business?: string | null;
  email?: string | null;
  siteUrl?: string | null;
  siteTitle?: string | null;
  siteHeading?: string | null;
  siteText?: string | null;
}): EntityMatchAssessment {
  const tokens = entityNameTokens(input.business);
  const siteHost = hostOfUrl(input.siteUrl);
  const hostCompact = siteHost.replace(/[^a-z0-9]/g, "");
  const emailDomain = emailCompanyDomain(input.email);

  if (siteHost && emailDomain && (siteHost === emailDomain || siteHost.endsWith(`.${emailDomain}`))) {
    return { status: "matched", reason: "Site host matches the lead's work-email domain." };
  }
  if (tokens.length === 0) {
    const weak = Array.from(
      new Set(
        String(input.business ?? "")
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((token) => WEAK_ORG_WORDS.has(token)),
      ),
    );
    if (weak.length === 0) {
      return { status: "unknown", reason: "Lead name has no distinctive tokens to match against the site." };
    }
    const identityText = [input.siteTitle, input.siteHeading].filter(Boolean).join(" ").toLowerCase();
    const identityWords = identityText.split(/\s+/).filter(Boolean).length;
    if (weak.some((token) => hostCompact.includes(token))) {
      return { status: "matched", reason: "Site domain contains part of the lead's name." };
    }
    if (identityWords < 3) {
      return { status: "unknown", reason: "Site title/heading was too thin to confirm it belongs to this lead." };
    }
    if (weak.every((token) => new RegExp(`\\b${token}\\b`).test(identityText))) {
      return { status: "matched", reason: "Site title/heading names the lead's organisation." };
    }
    return {
      status: "mismatch",
      reason: `Researched site (${siteHost || "unknown host"}) does not mention "${String(input.business ?? "").trim()}" — it may belong to a different organisation.`,
    };
  }
  if (hostCompact && tokens.some((token) => hostCompact.includes(token))) {
    return { status: "matched", reason: "Site domain contains a distinctive part of the lead's name." };
  }
  const haystack = [input.siteTitle, input.siteHeading, input.siteText]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  const wordCount = haystack.split(/\s+/).filter(Boolean).length;
  if (wordCount < 12) {
    return { status: "unknown", reason: "Site copy was too thin to confirm it belongs to this lead." };
  }
  const present = tokens.filter((token) =>
    new RegExp(`\\b${token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(haystack),
  );
  if (present.length === tokens.length) {
    return { status: "matched", reason: "Site copy names the lead's organisation." };
  }
  if (present.length > 0 && tokens.length > 1 && present.length >= Math.ceil(tokens.length / 2)) {
    return { status: "matched", reason: "Site copy mentions most of the lead's distinctive name." };
  }
  return {
    status: "mismatch",
    reason: `Researched site (${siteHost || "unknown host"}) does not mention "${String(input.business ?? "").trim()}" — it may belong to a different organisation.`,
  };
}
