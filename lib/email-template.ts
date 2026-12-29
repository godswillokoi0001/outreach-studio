/**
 * Deliverability-safe outgoing email wrapper.
 *
 * Plain inline CSS, a 600px column, system fonts and no newsletter chrome:
 * the kind of message that stays in Gmail's Primary tab. Signature links are
 * rendered as clean native text anchors — no <svg>, no icon images and no
 * attachments. A remote icon (SVG or PNG) is what Gmail shows as a broken
 * image or a paperclip, so the portfolio and LinkedIn links are plain words.
 */

import { escapeEmailHtml, formatEmailHtml, formatEmailText } from "./email-format";
import { bodyEndsWithSenderName, isSenderNameLine, stripDuplicateSignOff } from "./signoff";

export type EmailTemplateStyle = "plain_personal" | "executive_clean" | "accent_bar";

export const EMAIL_TEMPLATE_OPTIONS: { id: EmailTemplateStyle; label: string; blurb: string }[] = [
  { id: "plain_personal", label: "Plain Personal", blurb: "Bare text and clean links. Reads like a one-to-one note." },
  { id: "executive_clean", label: "Executive Clean", blurb: "Crisp type, a hairline divider and plain text links. Recommended." },
  { id: "accent_bar", label: "Accent Bar", blurb: "A slim accent bar beside the signature block." },
];

export function normalizeEmailTemplate(raw: unknown): EmailTemplateStyle {
  return raw === "plain_personal" || raw === "accent_bar" ? raw : "executive_clean";
}

export interface SignatureLink {
  label: string;
  url: string;
}

/**
 * The visible word for a signature link. A markdown label wins; otherwise the
 * domain decides, so a bare URL never prints as a 60-character string.
 */
export function signatureLabelForUrl(url: string, label = ""): string {
  const cleanLabel = (label ?? "").trim();
  if (cleanLabel && !/^https?:\/\//i.test(cleanLabel)) return cleanLabel;
  const clean = (url ?? "").toLowerCase();
  if (clean.startsWith("mailto:")) return "Email";
  if (/linkedin\.com/.test(clean)) return "LinkedIn";
  if (/(?:^|\/\/)(?:www\.)?(?:x\.com|twitter\.com)/.test(clean)) return "X";
  if (/github\.com/.test(clean)) return "GitHub";
  if (/instagram\.com/.test(clean)) return "Instagram";
  if (/calendly|cal\.com|calendar|booking|savvycal|tidycal/.test(clean)) return "Book a call";
  return "Portfolio";
}

/** Only http(s), mailto and tel survive into an email href. */
export function safeEmailUrl(raw: string): string | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  if (/^(?:https?:\/\/|mailto:|tel:)/i.test(value)) return value;
  if (/^www\./i.test(value)) return `https://${value}`;
  return null;
}

const MARKDOWN_LINK = /\[([^\]]+)\]\(([^)\s]+)\)/g;
const BARE_URL = /\bhttps?:\/\/[^\s<>"')]+/gi;

export function signatureLinksFromText(text: string): SignatureLink[] {
  const links: SignatureLink[] = [];
  const seen = new Set<string>();
  const push = (label: string, rawUrl: string) => {
    const url = safeEmailUrl(rawUrl);
    if (!url || seen.has(url)) return;
    seen.add(url);
    links.push({ label: signatureLabelForUrl(url, label), url });
  };

  for (const match of (text ?? "").matchAll(MARKDOWN_LINK)) {
    push(match[1] ?? "", match[2] ?? "");
  }
  for (const match of (text ?? "").matchAll(BARE_URL)) {
    push("", match[0] ?? "");
  }
  return links.slice(0, 7);
}

/**
 * Clean native text links: `Portfolio · LinkedIn`. No icon, no image, no
 * attachment and no raw URL printed beside the label — a remote image is what
 * Gmail and Outlook render as a broken SVG or a paperclip.
 */
export function renderSignatureLinksHtml(links: SignatureLink[], _appUrl = ""): string {
  void _appUrl;
  const anchors = links
    .map((link) => {
      const href = safeEmailUrl(link.url);
      if (!href) return "";
      return `<a href="${escapeEmailHtml(href)}" target="_blank" rel="noopener noreferrer" style="color:#1a73e8;text-decoration:underline;">${escapeEmailHtml(link.label)}</a>`;
    })
    .filter(Boolean);
  if (anchors.length === 0) return "";
  return `<div style="margin:14px 0 0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;font-size:13px;line-height:1.7;color:#1F2937;">${anchors.join(
    " &nbsp;&middot;&nbsp; ",
  )}</div>`;
}

export const OPT_OUT_FOOTER_LINE = "Reply stop and I won't follow up.";

/** True when copy already carries a recognisable opt-out instruction. */
export function hasOptOutLine(text: string): boolean {
  return /(?:reply\s+[\"']?stop\b|\bunsubscribe\b|\bopt[ -]?out\b|rather not hear from me|won't follow up|will not follow up)/i.test(text ?? "");
}

export interface OutgoingEmailInput {
  body: string;
  footer?: string;
  /** Append the canonical opt-out line at dispatch, even with no custom footer. */
  includeOptOutFooter?: boolean;
  template?: EmailTemplateStyle | string;
  appUrl?: string;
  senderName?: string;
  senderRole?: string;
  senderCompany?: string;
}

/** The signature block for the chosen template (HTML only). */
function renderSignature(input: OutgoingEmailInput, links: SignatureLink[], appUrl: string): string {
  const style = normalizeEmailTemplate(input.template);
  if (style === "plain_personal") {
    return renderSignatureLinksHtml(links, appUrl);
  }

  const name = (input.senderName ?? "").trim();
  const role = (input.senderRole ?? "").trim();
  const company = (input.senderCompany ?? "").trim();
  // The body already carries the configured sign-off: repeating it here is
  // exactly the "Godswill" + "Godswill Okoi" stack prospects were seeing.
  const alreadySigned = name ? bodyEndsWithSenderName(input.body ?? "", { fullName: name }) : false;
  const identity = alreadySigned
    ? ""
    : [name, role && company ? `${role}, ${company}` : role || company]
        .filter(Boolean)
        .map((line) => `<div style="font-size:14px;line-height:1.5;color:#111827;">${escapeEmailHtml(line)}</div>`)
        .join("");

  if (style === "accent_bar") {
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:22px;"><tr>
  <td style="width:3px;background:#111827;border-radius:2px;">&nbsp;</td>
  <td style="padding-left:14px;">${identity}${renderSignatureLinksHtml(links, appUrl)}</td>
</tr></table>`;
  }

  return `<div style="margin-top:22px;padding-top:14px;border-top:1px solid #E5E7EB;">${identity}${renderSignatureLinksHtml(
    links,
    appUrl,
  )}</div>`;
}

/** Full HTML document for an outgoing message. */
export function buildOutgoingEmailHtml(input: OutgoingEmailInput): string {
  const appUrl = (input.appUrl ?? process.env.NEXT_PUBLIC_APP_URL ?? "").replace(/\/$/, "");
  const links = signatureLinksFromText(input.footer ?? "");
  const bodyHtml = formatEmailHtml(stripDuplicateSignOff(input.body ?? "", input.senderName));
  const signature = renderSignature(input, links, appUrl);
  const optOut = input.includeOptOutFooter && !hasOptOutLine(input.body ?? "")
    ? `<p style="margin:18px 0 0;font-size:13px;line-height:1.6;color:#5f6b73;">${escapeEmailHtml(OPT_OUT_FOOTER_LINE)}</p>`
    : "";

  return `<!doctype html><html><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head>
<body style="margin:0;padding:0;background:#ffffff;">
<div style="max-width:600px;margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#1F2937;">
${bodyHtml}${signature}${optOut}
</div>
</body></html>`;
}

/**
 * The body already carries the canonical sign-off, so repeating the sender's
 * name/role from the footer would show the same person twice in plain text.
 * Keep the footer's real content (links, address) and drop only the identity
 * lines the signature block already covers.
 */
function stripDuplicateIdentityFromFooter(footer: string, input: OutgoingEmailInput): string {
  const fullName = (input.senderName ?? "").trim();
  if (!fullName) return footer;
  const role = (input.senderRole ?? "").trim().toLowerCase();
  const company = (input.senderCompany ?? "").trim().toLowerCase();
  const identity = { fullName, role: input.senderRole, company: input.senderCompany };
  return footer
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => {
      const text = line.trim();
      if (!text) return false;
      if (isSenderNameLine(text, identity)) return false;
      const bareLine = text.toLowerCase().replace(/[.,!;:'"()]+$/g, "").trim();
      if (role && (bareLine === role || bareLine.startsWith(`${role},`) || bareLine.startsWith(`${role} |`))) {
        return false;
      }
      if (company && (bareLine === company || bareLine.startsWith(`${company},`))) return false;
      return true;
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * The footer as plain text: every link is `Label: https://…`, joined with `|`
 * style separators and never a raw Markdown bracket or a lone long URL.
 */
function plainTextFooter(footer: string): string {
  let out = formatEmailText(footer);
  for (const link of signatureLinksFromText(footer)) {
    const labelled = `${link.label}: ${link.url}`;
    if (out.includes(labelled)) continue;
    if (out.includes(link.url)) out = out.replace(link.url, labelled);
  }
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/** Plain-text twin: markdown links become `Label: url`, never raw brackets. */
export function buildOutgoingEmailText(input: OutgoingEmailInput): string {
  const body = stripDuplicateSignOff(input.body ?? "", input.senderName).replace(/\r\n/g, "\n").trim();
  const footer = (input.footer ?? "").replace(/\r\n/g, "\n").trim();
  const alreadySigned =
    Boolean((input.senderName ?? "").trim()) &&
    bodyEndsWithSenderName(body, { fullName: input.senderName });
  const footerText = alreadySigned ? stripDuplicateIdentityFromFooter(footer, input) : footer;
  let combined = footerText ? `${body}\n\n${plainTextFooter(footerText)}` : body;
  if (input.includeOptOutFooter && !hasOptOutLine(combined)) {
    combined = combined ? `${combined}\n\n${OPT_OUT_FOOTER_LINE}` : OPT_OUT_FOOTER_LINE;
  }
  return formatEmailText(combined);
}
