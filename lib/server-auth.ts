import { createHash } from "node:crypto";
import type { NextRequest } from "next/server";
import { getOpenTrackingTestCookieResolver, persistActiveSenderIpHash } from "./open-tracking";
import { supabaseServer } from "./supabase-server";
import {
  AUTH_COOKIE_PATTERN,
  clientIpFromHeaders,
  hashSenderIp,
  hashUserAgent,
  recordActiveOwnerFingerprint,
  recordActiveSenderIpHash,
} from "./tracking-guard";

export class AuthError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status = 401, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface AuthUser {
  /** Supabase Auth user id. */
  id: string;
  /** Id that owns every row for this person (strictly 1-to-1 per account). */
  ownerId: string;
  email: string;
  name: string;
  avatarUrl: string | null;
}

/** Short-lived cache so one page view does not re-resolve the owner on every request. */
const ownerCache = new Map<string, { ownerId: string; email: string; expires: number }>();
const OWNER_TTL_MS = 5 * 60 * 1000;

export function clearOwnerCache(supabaseUserId?: string): void {
  if (supabaseUserId) ownerCache.delete(supabaseUserId);
  else ownerCache.clear();
  authCache.clear();
}

/**
 * Verified-session cache (45s). Every API invocation used to pay a Supabase
 * auth.getUser network call plus a suspension-row query — at ~97k middleware
 * hits that is the single largest repeatable CPU/IO cost. The cache key is a
 * SHA-256 of the bearer token (never the token itself), entries die at the
 * token's own exp, and a suspended account is never cached, so suspension
 * takes effect within one cache window at worst.
 */
const AUTH_CACHE_TTL_MS = 45_000;
const authCache = new Map<string, { user: AuthUser; expires: number }>();

export function authCacheKey(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function tokenExpiryMs(token: string): number | null {
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof json.exp === "number" ? json.exp * 1000 : null;
  } catch {
    return null;
  }
}

type AccountLinkRow = { email?: string; legacy_owner_id?: string; supabase_user_id?: string | null };

function bearerToken(req: NextRequest): string {
  const header = req.headers.get("Authorization") ?? "";
  if (header.startsWith("Bearer ")) return header.slice(7).trim();
  return "";
}

/**
 * Verifies the Supabase access token on the request and resolves the data owner
 * strictly from the authenticated server session (never from client payloads).
 */
export async function verifyRequest(req: NextRequest): Promise<AuthUser> {
  if (!supabaseServer) {
    throw new AuthError("Supabase is not configured on this deployment.", 503);
  }

  const token = bearerToken(req);
  if (!token) {
    throw new AuthError("Authentication required. Sign in with Google to continue.", 401);
  }

  const cacheKey = authCacheKey(token);
  const cachedAuth = authCache.get(cacheKey);
  if (cachedAuth && cachedAuth.expires > Date.now()) {
    // Still refresh the owner self-open fingerprint on cache hits, so the
    // sender's current IP/browser is always excluded from open tracking.
    const ipHash = hashSenderIp(clientIpFromHeaders(req.headers));
    if (ipHash) {
      const uaHash = hashUserAgent(req.headers.get("user-agent"));
      recordActiveOwnerFingerprint(cachedAuth.user.ownerId, ipHash, uaHash);
      void persistActiveSenderIpHash(cachedAuth.user.ownerId, ipHash, uaHash).catch(() => undefined);
    }
    return cachedAuth.user;
  }
  if (cachedAuth) authCache.delete(cacheKey);

  const { data, error } = await supabaseServer.auth.getUser(token);
  if (error || !data.user) {
    throw new AuthError("Invalid or expired session. Sign in again.", 401);
  }

  const email = (data.user.email ?? "").trim().toLowerCase();
  if (!email) {
    throw new AuthError("A Google account with a verified email address is required.", 401);
  }

  const metadata = (data.user.user_metadata ?? {}) as Record<string, unknown>;
  const name =
    (typeof metadata.full_name === "string" && metadata.full_name) ||
    (typeof metadata.name === "string" && metadata.name) ||
    email;
  const avatarUrl =
    (typeof metadata.avatar_url === "string" && metadata.avatar_url.trim()) ||
    (typeof metadata.picture === "string" && metadata.picture.trim()) ||
    null;

  const ownerId = await resolveOwnerId(data.user.id, email);

  // Record active hashed sender IP (24h TTL) to block non-proxy self-opens.
  const requestIpHash = hashSenderIp(clientIpFromHeaders(req.headers));
  if (requestIpHash) {
    const uaHash = hashUserAgent(req.headers.get("user-agent"));
    recordActiveSenderIpHash(ownerId, requestIpHash);
    recordActiveOwnerFingerprint(ownerId, requestIpHash, uaHash);
    void persistActiveSenderIpHash(ownerId, requestIpHash, uaHash).catch(() => undefined);
  }

  // Enforce suspension immediately across every authenticated route.
  try {
    const metaRow = await supabaseServer
      .from("knowledge")
      .select("content")
      .eq("id", `system_user_meta_${ownerId}`)
      .eq("owner_id", ownerId)
      .maybeSingle();
    const content = (metaRow.data as { content?: string } | null)?.content;
    if (content) {
      const parsed = JSON.parse(content) as { status?: string };
      if (parsed.status === "suspended") {
        throw new AuthError("Your account has been suspended by an administrator. Contact support.", 403);
      }
    }
  } catch (err) {
    if (err instanceof AuthError) throw err;
  }

  const authUser: AuthUser = { id: data.user.id, ownerId, email, name, avatarUrl };
  const expMs = tokenExpiryMs(token);
  const expires = Math.min(Date.now() + AUTH_CACHE_TTL_MS, expMs ?? Number.POSITIVE_INFINITY);
  if (expires > Date.now()) {
    if (authCache.size > 500) authCache.clear();
    authCache.set(cacheKey, { user: authUser, expires });
  }
  return authUser;
}

export async function resolveOwnerId(supabaseUserId: string, email: string): Promise<string> {
  if (!supabaseServer) throw new AuthError("Supabase is not configured on this deployment.", 503);

  const normEmail = email.trim().toLowerCase();
  const cached = ownerCache.get(supabaseUserId);
  if (cached && cached.email === normEmail && cached.expires > Date.now()) {
    return cached.ownerId;
  }

  let ownerId: string | null = null;

  const byId = await supabaseServer
    .from("account_links")
    .select("email, legacy_owner_id")
    .eq("supabase_user_id", supabaseUserId)
    .maybeSingle();
  const idRow = byId.data as AccountLinkRow | null;
  if (idRow?.legacy_owner_id) {
    const claimedOwner = String(idRow.legacy_owner_id);
    // Double-check 1-to-1 isolation: if a legacy collision attached multiple accounts
    // to the same owner id, automatically split secondary accounts onto their own UUID.
    const { data: shared } = await supabaseServer
      .from("account_links")
      .select("email, supabase_user_id, created_at")
      .eq("legacy_owner_id", claimedOwner)
      .order("created_at", { ascending: true });
    const ownersList = (shared ?? []) as { email: string; supabase_user_id: string | null }[];
    if (ownersList.length > 1 && ownersList[0]?.supabase_user_id !== supabaseUserId) {
      ownerId = supabaseUserId;
      await supabaseServer
        .from("account_links")
        .update({ legacy_owner_id: supabaseUserId, updated_at: new Date().toISOString() } as never)
        .eq("supabase_user_id", supabaseUserId);
    } else {
      ownerId = claimedOwner;
    }
  }

  if (!ownerId) {
    const byEmail = await supabaseServer
      .from("account_links")
      .select("legacy_owner_id, supabase_user_id")
      .ilike("email", normEmail)
      .maybeSingle();
    const emailRow = byEmail.data as AccountLinkRow | null;

    if (emailRow && (!emailRow.supabase_user_id || emailRow.supabase_user_id === supabaseUserId)) {
      const candidateOwner = String(emailRow.legacy_owner_id ?? supabaseUserId);
      const { data: conflict } = await supabaseServer
        .from("account_links")
        .select("email")
        .eq("legacy_owner_id", candidateOwner)
        .neq("email", normEmail)
        .limit(1);

      ownerId = conflict && conflict.length > 0 ? supabaseUserId : candidateOwner;
      await supabaseServer
        .from("account_links")
        .update({
          supabase_user_id: supabaseUserId,
          legacy_owner_id: ownerId,
          updated_at: new Date().toISOString(),
        } as never)
        .ilike("email", normEmail);
    } else {
      // Brand-new account (or unclaimed collision): allocate isolated workspace keyed by supabaseUserId.
      const inserted = await supabaseServer
        .from("account_links")
        .insert({ email: normEmail, legacy_owner_id: supabaseUserId, supabase_user_id: supabaseUserId } as never)
        .select("legacy_owner_id")
        .maybeSingle();
      const insertedRow = inserted.data as AccountLinkRow | null;
      ownerId = insertedRow?.legacy_owner_id ? String(insertedRow.legacy_owner_id) : supabaseUserId;
    }
  }

  ownerCache.set(supabaseUserId, { ownerId, email: normEmail, expires: Date.now() + OWNER_TTL_MS });
  return ownerId;
}

function extractAccessTokenFromAuthCookies(cookies: { name: string; value: string }[]): string | null {
  const authCookies = cookies.filter((c) => AUTH_COOKIE_PATTERN.test(c.name.trim()));
  if (authCookies.length === 0) return null;

  // Group chunked cookies like sb-xyz-auth-token.0, sb-xyz-auth-token.1 by base name.
  const groups = new Map<string, { index: number; value: string }[]>();
  for (const cookie of authCookies) {
    const match = cookie.name.trim().match(/^(.*-auth-token)(?:\.(\d+))?$/i);
    if (!match) continue;
    const base = match[1];
    const index = match[2] ? Number(match[2]) : -1;
    const list = groups.get(base) ?? [];
    list.push({ index, value: cookie.value });
    groups.set(base, list);
  }

  for (const parts of groups.values()) {
    parts.sort((a, b) => a.index - b.index);
    const joined = parts.map((p) => p.value).join("");
    const decoded = (() => {
      try {
        return decodeURIComponent(joined);
      } catch {
        return joined;
      }
    })();

    const tryParseToken = (jsonText: string): string | null => {
      try {
        const parsed = JSON.parse(jsonText) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const tok = (parsed as { access_token?: unknown }).access_token;
          if (typeof tok === "string" && tok.trim()) return tok.trim();
        }
        if (Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0].trim()) {
          return parsed[0].trim();
        }
      } catch {
        /* ignore parse failures */
      }
      return null;
    };

    if (decoded.startsWith("base64-")) {
      try {
        const b64 = decoded.slice(7).replace(/-/g, "+").replace(/_/g, "/");
        const jsonText = Buffer.from(b64, "base64").toString("utf8");
        const tok = tryParseToken(jsonText);
        if (tok) return tok;
      } catch {
        /* ignore invalid base64 */
      }
    }
    const direct = tryParseToken(decoded);
    if (direct) return direct;
  }

  return null;
}

/**
 * Resolve the authenticated `ownerId` from browser cookies if present
 * (used by open tracking to block self-opens only for the message's owner).
 */
export async function resolveOwnerIdFromCookies(
  cookies: { name: string; value: string }[],
): Promise<string | null> {
  const testResolver = getOpenTrackingTestCookieResolver();
  if (testResolver) {
    return testResolver(cookies);
  }
  if (!supabaseServer) return null;
  const token = extractAccessTokenFromAuthCookies(cookies);
  if (!token) return null;
  try {
    const { data, error } = await supabaseServer.auth.getUser(token);
    if (error || !data.user) return null;
    const email = (data.user.email ?? "").trim().toLowerCase();
    if (!email) return null;
    return await resolveOwnerId(data.user.id, email);
  } catch {
    return null;
  }
}
