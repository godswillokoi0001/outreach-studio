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
  | "polluted_name_mixed_with_org"
  | "role_placeholder"
  | "unverified_name"
  | "domain_name";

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

const DOMAIN_TOKEN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|org|net|church|ministry|faith|co|io|us|uk|ca|au|nz|info|biz|me|tv|cc|site|online|life|community|family|today|world|global|digital|agency|studio|design|media|group|center|centre|school|education|health|care|legal|law|dental|clinic|services|solutions|consulting|partners|associates|foundation|charity|ngo|gov|edu|mil|int|aero|asia|eu|de|fr|es|it|nl|be|ch|at|se|no|dk|fi|ie|pt|pl|za|ng|gh|ke|in|pk|bd|lk|ph|sg|hk|jp|kr|cn|br|mx|ar|cl|pe|ve|co\.uk|org\.uk|com\.au|co\.nz|co\.za)$/i;

function hostFromValue(raw: string | null | undefined): string {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) return "";
  const emailHost = value.includes("@") ? value.split("@").pop() ?? "" : "";
  const candidate = (emailHost || value)
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split(/[/?#\s]/)[0]
    .replace(/[.,;:]+$/, "");
  return DOMAIN_TOKEN_RE.test(candidate) ? candidate : "";
}

function domainStem(host: string): string {
  const labels = host.split(".").filter(Boolean);
  if (labels.length < 2) return "";
  const suffix2 = labels.slice(-2).join(".");
  const stemLabels = /^(?:co|org|com|net|ac|gov)\.[a-z]{2}$/.test(suffix2) ? labels.slice(0, -2) : labels.slice(0, -1);
  return stemLabels.join("").replace(/[^a-z0-9]/g, "");
}

function compactName(raw: string | null | undefined): string {
  return String(raw ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * A domain, email address or website is never a display name. This catches
 * "calvaryccm.com", "www.thefoundrywv.com", "info@calvaryccm.com" and, when
 * the lead's website/email is known, the bare domain stem ("calvaryccm").
 */
export function isDomainLikeName(
  raw: string | null | undefined,
  context: { website?: string | null; email?: string | null } = {},
): boolean {
  const value = String(raw ?? "").trim();
  if (!value) return false;
  if (/@|https?:\/\/|\bwww\./i.test(value)) return true;
  const words = value.replace(/[,!]+$/, "").split(/\s+/).filter(Boolean);
  if (words.some((word) => DOMAIN_TOKEN_RE.test(word.replace(/[.,;:]+$/, "")))) return true;
  const hosts = [hostFromValue(context.website), hostFromValue(context.email)].filter(Boolean);
  const compact = compactName(value.replace(/\bteam$/i, ""));
  return hosts.some((host) => compact === compactName(host) || compact === domainStem(host));
}

const PLACEHOLDER_ORG_RE = /^(?:n\/?a|na|none|null|unknown|not provided|verified google listing|google listing|church office|the office|office|info|contact|admin|support|welcome|home|website|lead[_-]?[a-z0-9]+)$/i;

/**
 * The only organisation name a greeting may use: a real display name such as
 * "Calvary Community Church". Domains/emails/URLs/placeholders return null,
 * so the caller falls back to "Hello team," instead of greeting a website.
 */
export function cleanOrgDisplayName(
  raw: string | null | undefined,
  context: { website?: string | null; email?: string | null } = {},
): string | null {
  const org = String(raw ?? "").replace(/\s+/g, " ").trim().replace(/[,!]+$/, "");
  if (!org || org.length > 34) return null;
  if (PLACEHOLDER_ORG_RE.test(org) || isRoleOnlyGreetingName(org)) return null;
  if (isDomainLikeName(org, context)) return null;
  if (/[<>{}\[\]@/\\|]/.test(org) || /\d{3,}/.test(org)) return null;
  if (!/[a-z]/i.test(org)) return null;
  return org;
}

/**
 * Words that describe a job or a mailbox, never a person. A greeting made
 * only of these ("Hi Senior Pastor,", "Hi Church Office,", "Hi Pastor,") is a
 * placeholder scraped from a staff page, not personalization.
 */
const ROLE_PLACEHOLDER_TOKENS = new Set([
  "senior", "associate", "assistant", "executive", "lead", "head", "chief",
  "pastor", "pastoral", "reverend", "rev", "minister", "ministry", "elder",
  "deacon", "bishop", "priest", "father", "rabbi", "imam", "chaplain",
  "church", "office", "admin", "administrator", "staff", "team", "info",
  "contact", "welcome", "director", "manager", "coordinator", "secretary",
  "principal", "founder", "owner", "president", "ceo", "dr", "doctor",
  "professor", "prof", "mr", "mrs", "ms", "miss", "sister", "brother",
]);

/** True when every word is a role/mailbox word: no person is being greeted. */
export function isRoleOnlyGreetingName(raw: string | null | undefined): boolean {
  const tokens = nameTokens(raw);
  return tokens.length > 0 && tokens.every((token) => ROLE_PLACEHOLDER_TOKENS.has(token.replace(/\./g, "")));
}

/** "Hello <Church> team" / "Hi team": a neutral greeting, always allowed. */
export function isTeamGreetingName(
  raw: string | null | undefined,
  context: { website?: string | null; email?: string | null } = {},
): boolean {
  if (isDomainLikeName(raw, context)) return false;
  const tokens = nameTokens(raw);
  return tokens.length >= 1 && tokens.length <= 7 && tokens[tokens.length - 1] === "team";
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
  if (isDomainLikeName(raw)) return { name: null, problem: "domain_name", token: String(raw).trim() };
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
 * Allowed: "there", "<Church> team", "Patel", "Pastor Lewis", "Dr. Patel".
 * Rejected: role-only placeholders ("Pastor", "Senior Pastor", "Church Office").
 * Rejected: three or more words, any nav/org noun, or the company name glued on.
 */
export function evaluateGreetingName(input: {
  greetingName: string | null | undefined;
  contactName?: string | null;
  companyName?: string | null;
  role?: string | null;
  verified?: boolean;
  website?: string | null;
  email?: string | null;
}): GreetingNameVerdict {
  const suggested = safeGreeting(input);
  const tokens = nameTokens(input.greetingName);
  if (tokens.length === 0) return { ok: true, problem: null, token: null, suggested };
  if (/^(there|team|all|friends|again)$/.test(tokens.join(" "))) {
    return { ok: true, problem: null, token: null, suggested };
  }
  if (isDomainLikeName(input.greetingName, input)) {
    return { ok: false, problem: "domain_name", token: String(input.greetingName).trim(), suggested };
  }
  // "Hello Fairview Presbyterian Church team," greets the organisation, not a
  // scraped person, so org words inside it are expected and allowed.
  if (isTeamGreetingName(input.greetingName, input)) {
    return { ok: true, problem: null, token: null, suggested };
  }
  if (isRoleOnlyGreetingName(input.greetingName)) {
    return { ok: false, problem: "role_placeholder", token: tokens.join(" "), suggested };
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

  // A person greeting is only allowed when it names the VERIFIED contact.
  // "Hi Pastor New," passed every hygiene rule while the verified contact was
  // someone else, so the fix path released it and scheduling held it — the
  // same copy must give the same verdict everywhere, deterministically.
  const personTokens = tokens.filter((token) => !isTitleToken(token));
  const contactTokens = nameTokens(
    sanitizeContactName(input.contactName, { companyName: input.companyName }).name,
  );
  // verified === undefined means the caller has no verification signal
  // (hygiene only); Gatekeeper/protocol always pass a boolean, so the
  // pass/schedule verdicts are strict. Explicit false, or a greeting that
  // names someone other than the verified contact, always fails.
  const matchesVerifiedContact =
    input.verified === undefined ||
    (input.verified === true &&
      personTokens.length > 0 &&
      personTokens.every((token) => contactTokens.includes(token)));
  if (!matchesVerifiedContact) {
    return {
      ok: false,
      problem: "unverified_name",
      token: personTokens.join(" ") || tokens.join(" "),
      suggested,
    };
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
  website?: string | null;
  email?: string | null;
}): string {
  const title = titleFromRole(input.role);
  const clean = sanitizeContactName(input.contactName, { companyName: input.companyName }).name;
  const first = clean ? clean.split(/\s+/)[0] ?? "" : "";

  if (first && input.verified === true) {
    return title ? `Hi ${title} ${first},` : `Hi ${first},`;
  }
  // No verified person: never greet a job title ("Hi Pastor,", "Hi Senior
  // Pastor,", "Hi Church Office,"). Greet the organisation's team instead,
  // or fall back to the neutral greeting when no clean org name is known.
  const org = cleanOrgDisplayName(input.companyName, input);
  if (org) return `Hello ${org} team,`;
  return "Hello team,";
}

export interface GreetingRepairResult {
  body: string;
  changed: boolean;
  greetingName: string | null;
  problem: ContactNameProblem | null;
}

/**
 * Deterministically repair an unverified/domain/role greeting to exactly
 * "Hello team," without AI. A verified greeting naming the verified contact,
 * and an already-clean team greeting, are left untouched. This is the urgent
 * autofix path: greeting-only blockers must never depend on a provider.
 */
export function repairUnverifiedGreeting(
  body: string,
  input: {
    contactName?: string | null;
    companyName?: string | null;
    role?: string | null;
    verified?: boolean;
    website?: string | null;
    email?: string | null;
  } = {},
): GreetingRepairResult {
  const lines = String(body ?? "").split("\n");
  const idx = lines.findIndex((line) => line.trim().length > 0);
  if (idx < 0) return { body, changed: false, greetingName: null, problem: null };
  const match = lines[idx].match(/^(\s*)(?:hi|hello|hey|dear|good morning|good afternoon)\s+([^,\n!]{1,80})[,!](.*)$/i);
  if (!match) return { body, changed: false, greetingName: null, problem: null };
  const [, indent, rawName, trailing] = match;
  const greetingName = rawName.trim();
  if (/^(?:there|team|all|friends|again)$/i.test(greetingName)) {
    return { body, changed: false, greetingName, problem: null };
  }
  if (isTeamGreetingName(greetingName, input)) {
    return { body, changed: false, greetingName, problem: null };
  }
  const verdict = evaluateGreetingName({ greetingName, ...input });
  if (verdict.ok && input.verified === true) {
    return { body, changed: false, greetingName, problem: null };
  }
  // A polluted greeting for a genuinely verified contact repairs to that
  // verified person; unverified/domain/role greetings go to Hello team.
  const replacement = input.verified === true ? safeGreeting(input) : "Hello team,";
  lines[idx] = `${indent}${replacement}${trailing ?? ""}`;
  return {
    body: lines.join("\n"),
    changed: true,
    greetingName,
    problem: verdict.problem ?? "unverified_name",
  };
}

/**
 * Repair ONLY a domain/email/website greeting in stored copy, leaving every
 * other word untouched. Used for already-scheduled follow-ups and drafts:
 * "Hello calvaryccm.com team," -> verified person, else church display name,
 * else "Hello team,". Caller must Gatekeeper-recheck before sending.
 */
export function repairDomainGreeting(
  body: string,
  input: {
    contactName?: string | null;
    companyName?: string | null;
    role?: string | null;
    verified?: boolean;
    website?: string | null;
    email?: string | null;
  },
): string {
  const lines = String(body ?? "").split("\n");
  const idx = lines.findIndex((line) => line.trim().length > 0);
  if (idx < 0) return body;
  const match = lines[idx].match(/^(\s*)(?:hi|hello|hey|dear|good morning|good afternoon)\s+([^,\n!]{1,60})[,!](.*)$/i);
  if (!match) return body;
  const [, indent, greetingName, trailing] = match;
  if (!isDomainLikeName(greetingName, input)) return body;
  lines[idx] = `${indent}${safeGreeting(input)}${trailing ?? ""}`;
  return lines.join("\n");
}

/** One human-readable reason, for the Gatekeeper report. */
export function describeGreetingProblem(verdict: GreetingNameVerdict, greetingName: string): string {
  if (verdict.problem === "domain_name") {
    return `The greeting "${greetingName}" uses a website domain or email address as a name.`;
  }
  if (verdict.problem === "too_many_words") {
    return `The greeting "${greetingName}" has more than ${MAX_GREETING_NAME_TOKENS} name words, which is scraped navigation text, not a person's name.`;
  }
  if (verdict.problem === "role_placeholder") {
    return `The greeting "${greetingName}" is a job title, not a verified person's name.`;
  }
  if (verdict.problem === "unverified_name") {
    return `Greeting uses an unverified name (${greetingName}) instead of the verified contact name.`;
  }
  if (verdict.problem === "polluted_name_mixed_with_org") {
    return `The greeting "${greetingName}" mixes their organisation's name into the person's name.`;
  }
  return `The greeting "${greetingName}" contains the word "${verdict.token ?? ""}", which is site navigation or an organisation name, not part of a person's name.`;
}
