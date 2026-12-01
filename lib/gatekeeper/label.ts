/** Card headers in the Gatekeeper must always name something real. */

const EMPTY_LABELS = /^(?:n\/?a|na|none|null|unknown|undefined|-|—|this email|no name)$/i;

function clean(value: string | null | undefined): string {
  const text = String(value ?? "").trim();
  if (!text || EMPTY_LABELS.test(text)) return "";
  return text;
}

/** `business` without its scheme, path or leading www. */
export function domainFromUrl(raw: string | null | undefined): string {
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

/**
 * Lead company → verified contact → website domain → recipient email.
 * A held card can therefore never render "N/A".
 */
export function gatekeeperCardLabel(input: {
  company?: string | null;
  contactName?: string | null;
  website?: string | null;
  email?: string | null;
  fallback?: string | null;
}): string {
  return (
    clean(input.company) ||
    clean(input.contactName) ||
    domainFromUrl(input.website) ||
    clean(input.email) ||
    clean(input.fallback) ||
    "This email"
  );
}
