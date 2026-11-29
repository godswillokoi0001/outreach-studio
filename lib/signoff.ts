/**
 * One canonical sender sign-off.
 *
 * Models like to end a cold email with "Best,\nGodswill" while the account
 * signature/footer already renders "Godswill Okoi" underneath — the prospect
 * then sees two different names stacked. These helpers strip whatever closing
 * block the model wrote and put back exactly one line, using the name the user
 * configured in Settings (first name or full name, their choice).
 */

export interface SenderIdentity {
  /** Settings → Sender display name, exactly as configured. */
  fullName?: string | null;
  firstName?: string | null;
  company?: string | null;
  role?: string | null;
}

const VALEDICTION_RE =
  /^(?:best|best regards|kind regards|warm regards|regards|thanks|thank you|thanks so much|many thanks|cheers|sincerely|respectfully|speak soon|talk soon|all the best|best wishes|looking forward|hope to hear)[\s,!.]*$/i;

function squeeze(value: string): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function bare(value: string): string {
  return squeeze(value)
    .toLowerCase()
    .replace(/[.,!;:'"()]+$/g, "")
    .replace(/^[.,!;:'"()]+/g, "");
}

export function splitSenderName(raw?: string | null): { full: string; first: string } {
  const full = squeeze(raw ?? "");
  return { full, first: full.split(" ")[0] ?? "" };
}

function identityNames(identity: SenderIdentity): string[] {
  const full = squeeze(identity.fullName ?? "");
  const first = squeeze(identity.firstName ?? "") || full.split(" ")[0] || "";
  return Array.from(new Set([full, first].map(bare).filter(Boolean)));
}

/** True when the line is just the sender's name (first, full or reversed full). */
export function isSenderNameLine(line: string, identity: SenderIdentity): boolean {
  const value = bare(line);
  if (!value) return false;
  const names = identityNames(identity);
  if (names.includes(value)) return true;
  // "Okoi, Godswill" / "Godswill Okoi | Founder" still count as the same person.
  const primary = names[0];
  if (primary && value.startsWith(`${primary} `) && value.length <= primary.length + 40) return true;
  if (primary && value.startsWith(`${primary},`)) return true;
  const reversed = primary?.split(" ").length === 2 ? primary.split(" ").reverse().join(" ") : "";
  return Boolean(reversed && value === reversed);
}

function isSignatureDetailLine(line: string, identity: SenderIdentity): boolean {
  const value = bare(line);
  if (!value) return false;
  const company = bare(identity.company ?? "");
  const role = bare(identity.role ?? "");
  if (company && (value === company || value.startsWith(`${company} `) || value.endsWith(` ${company}`))) return true;
  if (role && (value === role || value.startsWith(`${role},`) || value.startsWith(`${role} |`))) return true;
  if (/^(?:founder|co-?founder|ceo|owner|director|principal|consultant|freelancer|designer|developer|marketer|strategist|specialist|agency|studio)$/i.test(value)) {
    return true;
  }
  return false;
}

/**
 * Remove a trailing closing block the AI wrote (`Best,` / name / company lines).
 * A message that only ends with a question or a plain paragraph is untouched.
 */
export function stripTrailingSignOff(body: string, identity: SenderIdentity): string {
  const source = (body ?? "").replace(/\r\n/g, "\n");
  if (!source.trim()) return source;
  const lines = source.split("\n");

  let end = lines.length - 1;
  while (end >= 0 && !lines[end].trim()) end -= 1;
  if (end < 1) return source;

  let start = end + 1;
  let consumedName = false;
  let consumedClosing = false;
  for (let i = end; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) break;
    const name = isSenderNameLine(line, identity);
    const detail = isSignatureDetailLine(line, identity);
    const closing = VALEDICTION_RE.test(line);
    if (!name && !detail && !closing) break;
    if (name) consumedName = true;
    if (closing) consumedClosing = true;
    start = i;
  }

  // Without a name or a closing word this is prose ("Thanks for reading.").
  if ((!consumedName && !consumedClosing) || start === 0) return source;
  return lines
    .slice(0, start)
    .join("\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Collapse accidental duplicate closing blocks (`Best,\n\nBest,\nGodswill Okoi`)
 * down to one, and drop a trailing repeated sender name. This runs on the raw
 * model body before any signature/template wrapping, so the prospect never
 * sees the same valediction twice.
 */
export function stripDuplicateSignOff(body: string, senderName?: string | null): string {
  const source = (body ?? "").replace(/\r\n/g, "\n");
  if (!source.trim()) return source;
  const identity: SenderIdentity = { fullName: squeeze(senderName ?? "") || undefined };
  const names = identityNames(identity);

  const lines = source.split("\n");
  const out: string[] = [];
  let lastClosing = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const line = rawLine.trim();
    const closing = VALEDICTION_RE.test(line);
    if (closing && lastClosing >= 0) {
      // Two closings with only blanks between them: keep the first one only.
      const between = out.slice(lastClosing + 1).filter((l) => l.trim());
      if (between.length === 0) continue;
    }
    if (names.length > 0 && names.includes(bare(line))) {
      // Keep the canonical final name, drop a repeated one above it.
      const laterNonBlank = lines
        .slice(i + 1)
        .some((l) => l.trim() && !VALEDICTION_RE.test(l.trim()));
      if (laterNonBlank) continue;
      if (out.slice(-3).some((l) => names.includes(bare(l)))) continue;
    }
    if (closing) lastClosing = out.length;
    out.push(rawLine);
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    // One closing word, then the name on the next line — never a blank gap.
    .replace(
      /((?:best|best regards|kind regards|warm regards|regards|thanks|thank you|sincerely|cheers|all the best)[ \t,!.]*)\n{2,}/gi,
      "$1\n",
    )
    .trim();
}

/** Strip the model's own closing and append the configured name exactly once. */
export function applyCanonicalSignOff(body: string, identity: SenderIdentity, valediction = "Best"): string {
  const stripped = stripTrailingSignOff(stripDuplicateSignOff(body, identity.fullName), identity);
  const name = squeeze(identity.fullName ?? "") || squeeze(identity.firstName ?? "");
  if (!name) return stripped;
  if (bodyEndsWithSenderName(stripped, identity)) return stripped;
  return `${stripped.trim()}\n\n${valediction},\n${name}`;
}

/** True when the last non-empty lines already are the configured sign-off. */
export function bodyEndsWithSenderName(body: string, identity: SenderIdentity): boolean {
  const lines = (body ?? "").replace(/\r\n/g, "\n").trimEnd().split("\n");
  let checked = 0;
  for (let i = lines.length - 1; i >= 0 && checked < 4; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    checked += 1;
    if (isSenderNameLine(line, identity)) return true;
    if (VALEDICTION_RE.test(line) || isSignatureDetailLine(line, identity)) continue;
    return false;
  }
  return false;
}
