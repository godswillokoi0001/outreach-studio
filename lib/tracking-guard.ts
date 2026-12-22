/**
 * Open-tracking sanity guards.
 *
 * A pixel that fires on the sender's own preview, on Gmail's immediate
 * Sent-folder render, or on a mail-gateway link scanner produces fake opens
 * that make the pipeline look healthier than it is. These pure helpers decide
 * whether a hit is a real recipient open before anything is written.
 */

import { createHash } from "node:crypto";

/**
 * The 1x1 transparent GIF every open hit returns: 43 bytes, `image/gif`.
 *
 * Never an SVG (a 200-byte SVG is a document, not an image, and some proxies
 * block it) and never a generated PNG. 43 bytes per load is effectively zero
 * Fast Origin Transfer.
 */
export const OPEN_PIXEL_GIF_BASE64 = "R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==";

export const OPEN_PIXEL_HEADERS: Record<string, string> = {
  "Content-Type": "image/gif",
  "Content-Length": "43",
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
  Expires: "0",
};

export function openPixelBytes(): Uint8Array {
  return new Uint8Array(Buffer.from(OPEN_PIXEL_GIF_BASE64, "base64"));
}

/** The logged-in sender's own browser always carries a Supabase auth cookie. */
export const AUTH_COOKIE_PATTERN = /^sb-.*-auth-token(?:\.\d+)?$/i;

export function hasSenderSessionCookie(cookieNames: string[]): boolean {
  return cookieNames.some((name) => AUTH_COOKIE_PATTERN.test(name.trim()));
}

const PREFETCH_HEADERS = ["sec-purpose", "purpose", "x-purpose", "x-moz"];

export function isPrefetchRequest(headers: { get(name: string): string | null }): boolean {
  for (const name of PREFETCH_HEADERS) {
    const value = (headers.get(name) ?? "").toLowerCase();
    if (value.includes("prefetch") || value.includes("prerender") || value.includes("preview")) {
      return true;
    }
  }
  const cacheControl = (headers.get("cache-control") ?? "").toLowerCase();
  return cacheControl.includes("no-cache") && (headers.get("purpose") ?? "").length > 0;
}

const BOT_PATTERN =
  /googlebot|bingpreview|bingbot|yahoo!?\s?slurp|outlook-?image|microsoft\s?preview|barracuda|proofpoint|mimecast|symantec|messagelabs|sophos|forcepoint|fireeye|cloudmark|spamhaus|bitdefender|kaspersky|mailchimp|sendgrid|postmark|mandrill|amazonses|headlesschrome|phantomjs|puppeteer|playwright|python-requests|python-urllib|go-http-client|axios\/|curl\/|wget\/|slackbot|slack-imgproxy|discordbot|telegrambot|whatsapp|facebookexternalhit|linkedinbot|twitterbot|bot\b|spider|crawler|scanner|preview/i;

const MAIL_IMAGE_PROXY_PATTERN =
  /googleimageproxy|ggpht|googleusercontent|apple.*image.*proxy/i;

export function isMailImageProxyUserAgent(userAgent: string | null | undefined): boolean {
  const ua = (userAgent ?? "").trim();
  if (!ua) return false;
  return MAIL_IMAGE_PROXY_PATTERN.test(ua);
}

export function isScannerUserAgent(userAgent: string | null | undefined): boolean {
  const ua = (userAgent ?? "").trim();
  if (!ua) return false;
  if (isMailImageProxyUserAgent(ua)) return false;
  return BOT_PATTERN.test(ua);
}

export function hashUserAgent(userAgent: string | null | undefined, salt = process.env.TRACKING_IP_SALT ?? "knowrevo-open"): string | null {
  const clean = (userAgent ?? "").trim().slice(0, 400);
  if (!clean) return null;
  return createHash("sha256").update(`${salt}:ua:${clean}`).digest("hex").slice(0, 40);
}

export function hashSenderIp(ip: string | null | undefined, salt = process.env.TRACKING_IP_SALT ?? "knowrevo-open"): string | null {
  const clean = (ip ?? "").split(",")[0].trim();
  if (!clean) return null;
  return createHash("sha256").update(`${salt}:${clean}`).digest("hex").slice(0, 40);
}

/** First usable client IP from the proxy chain. */
export function clientIpFromHeaders(headers: { get(name: string): string | null }): string | null {
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return headers.get("x-real-ip")?.trim() || headers.get("cf-connecting-ip")?.trim() || null;
}

/**
 * Nothing counts as an open in the first 5 minutes after send.
 *
 * The sender's own Sent-folder render / self-check and immediate send-time
 * security pre-fetchers hit soon after delivery; 60s proved too short when
 * the owner opened the sent email to check it. A prospect open after this
 * window still records normally.
 */
export const IMMEDIATE_OPEN_GRACE_MS = 5 * 60_000;

/** Repeated hits from the same mail client inside this window are one open. */
export const OPEN_DEDUPE_WINDOW_MS = 30 * 60_000;

export function isDuplicateOpen(input: {
  lastOpenedAt?: string | null;
  lastUserAgent?: string | null;
  userAgent?: string | null;
  now?: number;
}): boolean {
  if (!input.lastOpenedAt) return false;
  const lastMs = Date.parse(input.lastOpenedAt);
  if (!Number.isFinite(lastMs)) return false;
  if ((input.now ?? Date.now()) - lastMs >= OPEN_DEDUPE_WINDOW_MS) return false;
  const lastUa = (input.lastUserAgent ?? "").trim();
  const ua = (input.userAgent ?? "").trim();
  // Same client re-rendering / proxy retrying: one open, not many. When we
  // have no UA evidence either way, still dedupe inside the window so a
  // burst of proxy hits cannot inflate the count.
  return !lastUa || !ua || lastUa === ua;
}

export const SENDER_IP_TTL_MS = 24 * 60 * 60 * 1000;

const activeSenderIpStore = new Map<string, Map<string, number>>();

export interface OwnerFingerprint {
  ipHash: string;
  uaHash?: string | null;
  expiresAt: number;
}

const activeOwnerFingerprintStore = new Map<string, OwnerFingerprint[]>();

export function recordActiveOwnerFingerprint(
  ownerId: string | null | undefined,
  ipHash: string | null | undefined,
  uaHash: string | null | undefined,
  nowMs = Date.now(),
): void {
  const owner = (ownerId ?? "").trim();
  const ip = (ipHash ?? "").trim();
  if (!owner || !ip) return;
  recordActiveSenderIpHash(owner, ip, nowMs);
  const existing = (activeOwnerFingerprintStore.get(owner) ?? []).filter(
    (f) => f.expiresAt > nowMs && !(f.ipHash === ip && (f.uaHash ?? null) === (uaHash ?? null)),
  );
  existing.push({ ipHash: ip, uaHash: uaHash ?? null, expiresAt: nowMs + SENDER_IP_TTL_MS });
  activeOwnerFingerprintStore.set(owner, existing.slice(-10));
}

export function getActiveOwnerFingerprints(
  ownerId: string | null | undefined,
  nowMs = Date.now(),
): OwnerFingerprint[] {
  const owner = (ownerId ?? "").trim();
  if (!owner) return [];
  const valid = (activeOwnerFingerprintStore.get(owner) ?? []).filter((f) => f.expiresAt > nowMs);
  if (valid.length) activeOwnerFingerprintStore.set(owner, valid);
  else activeOwnerFingerprintStore.delete(owner);
  return valid;
}

/** Record the owner's active hashed IP in memory for 24h anti-self-open checks. */
export function recordActiveSenderIpHash(
  ownerId: string | null | undefined,
  ipHash: string | null | undefined,
  nowMs = Date.now(),
): void {
  const owner = (ownerId ?? "").trim();
  const hash = (ipHash ?? "").trim();
  if (!owner || !hash) return;
  let bucket = activeSenderIpStore.get(owner);
  if (!bucket) {
    bucket = new Map<string, number>();
    activeSenderIpStore.set(owner, bucket);
  }
  bucket.set(hash, nowMs + SENDER_IP_TTL_MS);
  // Keep per-owner bucket bounded to recent IPs and prune expired entries.
  for (const [key, exp] of bucket.entries()) {
    if (exp <= nowMs) bucket.delete(key);
  }
  while (bucket.size > 10) {
    const oldest = bucket.keys().next().value;
    if (!oldest) break;
    bucket.delete(oldest);
  }
}

export function getActiveSenderIpHashes(ownerId: string | null | undefined, nowMs = Date.now()): string[] {
  const owner = (ownerId ?? "").trim();
  if (!owner) return [];
  const bucket = activeSenderIpStore.get(owner);
  if (!bucket) return [];
  const valid: string[] = [];
  for (const [hash, exp] of bucket.entries()) {
    if (exp > nowMs) valid.push(hash);
    else bucket.delete(hash);
  }
  return valid;
}

export function isAppRefererOrOrigin(headers: { get(name: string): string | null }): boolean {
  const candidates = [headers.get("referer"), headers.get("origin")];
  for (const raw of candidates) {
    const value = (raw ?? "").trim().toLowerCase();
    if (!value) continue;
    try {
      const host = new URL(value).hostname.toLowerCase();
      if (
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "knowrevo.site" ||
        host.endsWith(".knowrevo.site")
      ) {
        return true;
      }
    } catch {
      if (/(?:^|[/.])knowrevo\.site\b|\blocalhost\b|\b127\.0\.0\.1\b/i.test(value)) {
        return true;
      }
    }
  }
  return false;
}

export interface OpenDecisionInput {
  cookieNames: string[];
  /** Verified ownerId resolved from the request's auth cookie, when available. */
  cookieOwnerId?: string | null;
  /** Message ownerId, used alongside `cookieOwnerId` to confirm the hit came from the sender. */
  ownerId?: string | null;
  headers: { get(name: string): string | null };
  userAgent?: string | null;
  sentAt?: string | null;
  senderIpHash?: string | null;
  /** Recent active hashed IPs recorded for the sender in the last 24 hours. */
  senderIpHashes?: string[];
  ownerFingerprints?: OwnerFingerprint[];
  requestIpHash?: string | null;
  requestUaHash?: string | null;
  now?: number;
}

export interface OpenDecision {
  record: boolean;
  reason?: "sender_session" | "app_referer" | "prefetch" | "scanner" | "too_soon" | "same_ip" | "owner_fingerprint";
}

/** Single source of truth for "is this a real open?". */
export function decideOpen(input: OpenDecisionInput): OpenDecision {
  if (input.cookieOwnerId && input.ownerId) {
    if (input.cookieOwnerId === input.ownerId) {
      return { record: false, reason: "sender_session" };
    }
  } else if (hasSenderSessionCookie(input.cookieNames)) {
    return { record: false, reason: "sender_session" };
  }

  if (isAppRefererOrOrigin(input.headers)) {
    return { record: false, reason: "app_referer" };
  }
  if (isPrefetchRequest(input.headers)) {
    return { record: false, reason: "prefetch" };
  }
  if (isScannerUserAgent(input.userAgent)) {
    return { record: false, reason: "scanner" };
  }
  if (input.sentAt) {
    const sentMs = Date.parse(input.sentAt);
    if (Number.isFinite(sentMs) && (input.now ?? Date.now()) - sentMs < IMMEDIATE_OPEN_GRACE_MS) {
      return { record: false, reason: "too_soon" };
    }
  }
  // Owner's own browser fingerprint (IP + user-agent recorded on
  // authenticated Knowrevo requests): a direct pixel hit from that exact
  // browser is the sender checking their sent email, never the prospect.
  if (!isMailImageProxyUserAgent(input.userAgent) && input.requestIpHash) {
    for (const fp of input.ownerFingerprints ?? []) {
      if (fp.ipHash !== input.requestIpHash) continue;
      if (!fp.uaHash || !input.requestUaHash || fp.uaHash === input.requestUaHash) {
        return { record: false, reason: "owner_fingerprint" };
      }
    }
  }
  const knownSenderIps = new Set<string>(input.senderIpHashes ?? []);
  if (input.senderIpHash) knownSenderIps.add(input.senderIpHash);
  if (
    !isMailImageProxyUserAgent(input.userAgent) &&
    input.requestIpHash &&
    knownSenderIps.has(input.requestIpHash)
  ) {
    return { record: false, reason: "same_ip" };
  }
  return { record: true };
}
