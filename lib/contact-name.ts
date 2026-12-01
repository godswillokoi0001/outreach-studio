/**
 * Human-name hygiene for cold outreach.
 *
 * Scraping a site's nav text next to a person's name produces greetings like
 * "Hi Pastor Lewis Directions Adams," — "Directions" is a menu link and "Adams"
 * is the church. Greeting a stranger with that is the single most damaging line
 * in an email, so one shared, dependency-free rule set decides what a name may
 * contain, at extraction, in the writer, and again in the Gatekeeper.
 */

export type ContactNameProblem =
  | "too_many_words"
  | "blacklisted_token"
  | "polluted_name_mixed_with_org";

/** Words that are never part of a human's name: nav, UI, org or role nouns. */
export const NAME_BLOCKLIST: ReadonlySet<string> = new Set([
  "directions", "map", "location", "visit", "menu", "home", "about", "contact", "search", "find",
  "login", "staff", "leadership", "church", "ministry", "ministries", "fellowship", "presbyterian",
  "baptist", "methodist", "catholic", "lutheran", "chapel", "parish", "clinic", "dental", "law",
  "firm", "office", "admin", "support", "info", "welcome", "service", "services", "events",
  "schedule", "hours", "llc", "inc", "ltd", "group", "center", "centre", "inc.",
]);

/** Honorifics that may lead a name but are not part of it. */
const TITLES = new Set([
  "pastor", "rev", "reverend", "dr", "doctor", "fr", "father", "rabbi", "imam", "sister", "brother",
  "minister", "deacon", "elder", "mr", "mrs", "ms", "miss", "prof", "professor", "sir", "dame",
]);

/** Only used to split a company/church name into meaningful words. */
const ORG_STOPWORDS = new Set([
  "the", "of", "and", "for", "at", "in", "on", "to", "a", "an", "our", "your", "we", "us", "new",
]);

/** A greeting may carry at most a title plus ONE first name. */
export const MAX_GREETING_NAME_TOKENS = 2;

export function nameTokens(raw: string | null | undefined): string[] {
  return String(raw ?? "")
    .replace(/[\u2018\u2019]/g, "'")
    .split(/[\s,]+/)
    .map((token) => token.replace(/^[^A-Za-z]+|[^A-Za-z'.-]+$/g, "").toLowerCase())
    .filter(Boolean);
}

function isTitleToken(token: string): boolean {
  return TITLES.has(token.replace(/\./g, ""));
}

export function isBlockedNameToken(token: string): boolean {
  return NAME_BLOCKLIST.has(token.toLowerCase().replace(/\./g, ""));
}

/** Distinctive words from a company/church name (drops "the", "of", "and"…). */
export function orgNameWords(companyName: string | null | undefined): string[] {
  const words = nameTokens(companyName).filter(
    (token) => token.length >= 3 && !ORG_STOPWORDS.has(token) && /^[a-z]/.test(token),
  );
  return Array.from(new Set(words));
}

export interface ContactNameResult {
  /** The clean name (may be just a first name), or null when nothing usable. */
  name: string | null;
  /** Why text was dropped, when it was. */
  problem: ContactNameProblem | null;
  /** The offending token, for a readable reason. */
  token: string | null;
}

/**
 * Keep only the leading clean run of a scraped name.
 *
 * "Lewis Directions Adams" → "Lewis" (a nav link and the church name followed),
 * "John Smith" → "John Smith", "Directions" → null.
 */
export function sanitizeContactName(
  raw: string | null | undefined,
  options: { companyName?: string | null } = {},
): ContactNameResult {
  const original = nameTokens(raw);
  if (original.length === 0) return { name: null, problem: null, token: null };
  const orgWords = new Set(orgNameWords(options.companyName));
  const finalize = (tokens: string[]): string | null => {
    const name = tokens
      .slice(0, MAX_GREETING_NAME_TOKENS)
      .map((token) => token.replace(/^[a-z]/, (letter) => letter.toUpperCase()))
      .join(" ");
    return name || null;
  };

  const kept: string[] = [];
  for (const token of original) {
    if (isTitleToken(token) && kept.length === 0) continue;
    if (isBlockedNameToken(token)) {
      return { name: finalize(kept), problem: "blacklisted_token", token };
    }
    // Only a word glued AFTER the first name counts as the org leaking in; a
    // church called "Grace Chapel" must not block a pastor named Grace.
    if (orgWords.has(token) && kept.length >= 1) {
      return { name: finalize(kept), problem: "polluted_name_mixed_with_org", token };
    }
    if (!/^[a-z][a-z'.-]*$/.test(token)) {
      return { name: finalize(kept), problem: "blacklisted_token", token };
    }
    kept.push(token);
    if (kept.length >= 3) break;
  }

  return { name: finalize(kept), problem: null, token: null };
}

/**
 * Sanitise a scraped name but keep a leading honorific ("Dr. Maya Patel"),
 * because staff directories and JSON-LD carry it and the UI expects it.
 */
export function sanitizeContactNameKeepingTitle(
  raw: string | null | undefined,
  options: { companyName?: string | null } = {},
): string {
  const trimmed = String(raw ?? "").trim();
  const titleMatch = /^(dr|mr|mrs|ms|prof|professor|rev|reverend|pastor|father|sister|brother|deacon|elder)\.?\s+/i.exec(trimmed);
  const rest = titleMatch ? trimmed.slice(titleMatch[0].length) : trimmed;
  const clean = sanitizeContactName(rest, options).name;
  if (!clean) return "";
  return titleMatch ? `${titleMatch[0].trim()} ${clean}` : clean;
}

export interface GreetingNameVerdict {
  ok: boolean;
  problem: ContactNameProblem | null;
  token: string | null;
  /** The greeting we are allowed to use instead. */
  suggested: string;
}

/**
 * Decide whether a greeting line's name is acceptable.
 *
 * Allowed: "there", "Pastor", "Patel", "Pastor Lewis", "Dr. Patel".
 * Rejected: three or more words, any nav/org noun, or the company name glued on.
 */
export function evaluateGreetingName(input: {
  greetingName: string | null | undefined;
  contactName?: string | null;
  companyName?: string | null;
  role?: string | null;
  verified?: boolean;
}): GreetingNameVerdict {
  const suggested = safeGreeting(input);
  const tokens = nameTokens(input.greetingName);
  if (tokens.length === 0) return { ok: true, problem: null, token: null, suggested };
  if (/^(there|team|all|friends|again)$/.test(tokens.join(" "))) {
    return { ok: true, problem: null, token: null, suggested };
  }

  if (tokens.length > MAX_GREETING_NAME_TOKENS) {
    return { ok: false, problem: "too_many_words", token: tokens[MAX_GREETING_NAME_TOKENS] ?? null, suggested };
  }

  const blocked = tokens.find((token) => isBlockedNameToken(token) && !isTitleToken(token));
  if (blocked) {
    return { ok: false, problem: "blacklisted_token", token: blocked, suggested };
  }

  const orgWords = new Set(orgNameWords(input.companyName));
  const glued = tokens.findIndex((token, index) => index >= 1 && orgWords.has(token));
  if (glued >= 0) {
    return { ok: false, problem: "polluted_name_mixed_with_org", token: tokens[glued], suggested };
  }

  return { ok: true, problem: null, token: null, suggested };
}

function titleFromRole(role: string | null | undefined): string {
  const value = String(role ?? "").toLowerCase();
  if (/\b(?:pastor|pastoral)\b/.test(value)) return "Pastor";
  if (/\b(?:reverend|rev\.?)\b/.test(value)) return "Rev.";
  if (/\b(?:dr|doctor)\b/.test(value)) return "Dr.";
  if (/\bfather\b/.test(value)) return "Father";
  if (/\brabbi\b/.test(value)) return "Rabbi";
  return "";
}

/** The only greetings the app is ever allowed to produce. */
export function safeGreeting(input: {
  contactName?: string | null;
  companyName?: string | null;
  role?: string | null;
  verified?: boolean;
}): string {
  const title = titleFromRole(input.role);
  const clean = sanitizeContactName(input.contactName, { companyName: input.companyName }).name;
  const first = clean ? clean.split(/\s+/)[0] ?? "" : "";

  if (first && input.verified !== false) {
    return title ? `Hi ${title} ${first},` : `Hi ${first},`;
  }
  // A role title is public and safe even when the name is not verified.
  if (title) return `Hi ${title},`;
  return "Hi there,";
}

/** One human-readable reason, for the Gatekeeper report. */
export function describeGreetingProblem(verdict: GreetingNameVerdict, greetingName: string): string {
  if (verdict.problem === "too_many_words") {
    return `The greeting "${greetingName}" has more than ${MAX_GREETING_NAME_TOKENS} name words, which is scraped navigation text, not a person's name.`;
  }
  if (verdict.problem === "polluted_name_mixed_with_org") {
    return `The greeting "${greetingName}" mixes their organisation's name into the person's name.`;
  }
  return `The greeting "${greetingName}" contains the word "${verdict.token ?? ""}", which is site navigation or an organisation name, not part of a person's name.`;
}
