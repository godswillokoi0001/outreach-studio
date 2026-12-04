/**
 * The one place an outbound RFC 2822 message is assembled.
 *
 * The bug this file closes: a body containing
 * `[The School of Prophets](https://theschoolofprophets.site)` reached an inbox
 * as that literal text. Formatting was applied by the caller, so any path that
 * handed `buildRawEmail` a prebuilt (or missing) html body skipped it. The MIME
 * builder now owns the guarantee: both the text/html and text/plain parts are
 * sanitized here, and a raw `[Label](url)` cannot survive either.
 */

import { escapeEmailHtml, formatEmailHtml, formatEmailText, safeEmailHref, wrapEmailHtml } from "./email-format";

export interface OutboundEmailMimeInput {
  to: string;
  from: string;
  fromName: string;
  subject: string;
  body: string;
  rfcMessageId: string;
  inReplyTo?: string | null;
  references?: string | null;
  openPixelUrl?: string | null;
  htmlBody?: string;
  plainBody?: string;
}

const MARKDOWN_LINK = /\[([^\]\n]{1,160})\]\(\s*((?:https?:\/\/|mailto:|tel:)[^\s)]{1,500})\s*\)/gi;
const RAW_MARKDOWN_LINK = /\[[^\]\n]{1,160}\]\((?:https?:\/\/|mailto:|tel:)[^\s)]*\)/i;

/** True when a rendered part still contains literal Markdown link syntax. */
export function hasRawMarkdownLink(value: string): boolean {
  return RAW_MARKDOWN_LINK.test(value ?? "");
}

function anchorFor(label: string, url: string): string {
  const href = safeEmailHref(url);
  if (!href) return escapeEmailHtml(label);
  return `<a href="${escapeEmailHtml(href)}" target="_blank" rel="noopener noreferrer" style="color:#1a73e8;text-decoration:underline;">${escapeEmailHtml(label)}</a>`;
}

/**
 * Hard final guard: an outbound inbox never receives an SVG.
 *
 * Gmail and Outlook show an inline/attached SVG as a broken image or a
 * paperclip, and some clients refuse the message outright. Whatever a saved
 * template, footer or pasted signature contains, the blocks, the `data:`
 * payloads, the `.svg` images and any `image/svg+xml` mention are removed here
 * — the single exit every sender goes through.
 */
export function stripSvgFromEmailHtml(html: string): string {
  return (html ?? "")
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, "")
    .replace(/<svg\b[^>]*\/?>/gi, "")
    .replace(/<img\b[^>]*\bsrc\s*=\s*["'][^"']*(?:\.svg(?:\?|#|["'])|image\/svg\+xml)[^"']*["'][^>]*>/gi, "")
    .replace(/data:image\/svg\+xml[^"')\s>]*/gi, "")
    .replace(/\bsrc\s*=\s*["'][^"']*\.svg[^"']*["']/gi, "");
}

/** Same guard for the text/plain part: no SVG data URI ever leaks through. */
export function stripSvgFromEmailText(text: string): string {
  return (text ?? "")
    .replace(/data:image\/svg\+xml[^\s"')]*/gi, "")
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, "");
}

/** Any leftover `[Label](url)` in an HTML part becomes a real anchor. */
function ensureHtmlLinks(html: string): string {
  return (html ?? "").replace(MARKDOWN_LINK, (_match, label: string, url: string) => anchorFor(label, url));
}

/** Any leftover `[Label](url)` in a text part becomes `Label: url`. */
function ensureTextLinks(text: string): string {
  return (text ?? "").replace(MARKDOWN_LINK, (_match, label: string, url: string) => `${label}: ${url}`);
}

function wrapBase64(value: string): string {
  return value.replace(/(.{76})/g, "$1\r\n");
}

function bytesToBinary(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += String.fromCharCode(b);
  return out;
}

function encodeBase64(value: string): string {
  return wrapBase64(btoa(bytesToBinary(new TextEncoder().encode(value))));
}

function encodeSubject(subject: string): string {
  if (/^[\x20-\x7E]*$/.test(subject)) return subject;
  return `=?UTF-8?B?${btoa(bytesToBinary(new TextEncoder().encode(subject)))}?=`;
}

/**
 * Build a complete multipart/alternative message.
 *
 * The HTML part is the primary rendering (Gmail, Outlook, Apple Mail) and the
 * plain part is the fallback, so the recipient always sees one clean link.
 */
export function formatOutboundEmailMime(input: OutboundEmailMimeInput): string {
  const pixel = input.openPixelUrl
    ? `<img src="${escapeEmailHtml(input.openPixelUrl)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;opacity:0;" />`
    : "";

  const rawHtml = input.htmlBody
    ? input.htmlBody.replace(/<\/body>/i, `${pixel}</body>`)
    : wrapEmailHtml(input.body ?? "", pixel);
  const html = stripSvgFromEmailHtml(ensureHtmlLinks(rawHtml));
  const plainText = stripSvgFromEmailText(
    ensureTextLinks((input.plainBody ?? formatEmailText(input.body ?? "")).trim()),
  );

  const boundary = `os_alt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const headers = [
    `From: ${input.fromName ? `${input.fromName} ` : ""}<${input.from}>`,
    `To: ${input.to}`,
    `Subject: ${encodeSubject(input.subject)}`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${input.rfcMessageId}`,
    `MIME-Version: 1.0`,
    `X-Outreach-Message-Id: ${input.rfcMessageId.replace(/[<>]/g, "")}`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  if (input.references) headers.splice(7, 0, `References: ${input.references}`);
  if (input.inReplyTo) headers.splice(7, 0, `In-Reply-To: ${input.inReplyTo}`);

  const textPart = [
    `--${boundary}`,
    `Content-Type: text/plain; charset="UTF-8"`,
    `Content-Transfer-Encoding: base64`,
    "",
    encodeBase64(plainText),
  ].join("\r\n");

  const htmlPart = [
    `--${boundary}`,
    `Content-Type: text/html; charset="UTF-8"`,
    `Content-Transfer-Encoding: base64`,
    "",
    encodeBase64(html),
  ].join("\r\n");

  return `${headers.join("\r\n")}\r\n\r\n${textPart}\r\n${htmlPart}\r\n--${boundary}--`;
}

/** Decode both MIME parts of a message built above (used by the tests). */
export function decodeOutboundMime(raw: string): { text: string; html: string } {
  const boundary = /boundary="([^"]+)"/.exec(raw)?.[1] ?? "";
  const decode = (part: string) => {
    const body = part.split("\r\n\r\n").slice(1).join("\r\n\r\n");
    const base64 = body.replace(/\r?\n/g, "").replace(/--.*$/, "").trim();
    try {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      return new TextDecoder().decode(bytes);
    } catch {
      return "";
    }
  };
  const parts = boundary ? raw.split(`--${boundary}`) : [];
  const text = parts.find((part) => /Content-Type: text\/plain/i.test(part)) ?? "";
  const html = parts.find((part) => /Content-Type: text\/html/i.test(part)) ?? "";
  return { text: decode(text), html: decode(html) };
}

export { formatEmailHtml };
