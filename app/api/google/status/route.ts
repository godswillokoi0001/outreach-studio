import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import {
  TOKEN_COOKIE,
  TOKEN_COOKIE_MAX_AGE,
  googleConnectionStatus,
  openRecord,
  oauthConfigured,
  refreshAccessToken,
  sealRecord,
  verifyGrantedScopes,
  type RefreshRecord,
} from "@/lib/google-oauth";
import { deleteGoogleConnection, saveGoogleConnection } from "@/lib/scheduler-server";

/**
 * Truthful Google connection status: connected AND granted scopes.
 * Legacy records without stored scopes are verified live via tokeninfo
 * (and the verified scopes are persisted) instead of assuming send access.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const configured = oauthConfigured();
    const record = configured ? await openRecord<RefreshRecord>(req.cookies.get(TOKEN_COOKIE)?.value) : null;
    const connected = Boolean(record && record.uid === user.id);
    if (!connected || !record) {
      return NextResponse.json(
        googleConnectionStatus({ configured, connected: false, email: null, scopes: null }),
      );
    }

    let scopes: string[] | null = Array.isArray(record.scopes) ? record.scopes : null;
    let verifiedNow = false;
    if (scopes === null) {
      try {
        const refreshed = await refreshAccessToken(record.refreshToken);
        scopes = refreshed.scopes ?? (await verifyGrantedScopes(refreshed.accessToken));
        verifiedNow = scopes !== null;
      } catch {
        scopes = null;
      }
    }

    const status = googleConnectionStatus({
      configured,
      connected: true,
      email: record.email,
      scopes,
    });
    const res = NextResponse.json(status);
    if (verifiedNow && scopes) {
      try {
        const sealed = await sealRecord({ ...record, scopes });
        res.cookies.set({
          name: TOKEN_COOKIE,
          value: sealed,
          httpOnly: true,
          sameSite: "lax",
          secure: new URL(req.url).protocol === "https:",
          path: "/",
          maxAge: TOKEN_COOKIE_MAX_AGE,
        });
        await saveGoogleConnection({
          ownerId: user.ownerId,
          supabaseUserId: user.id,
          email: record.email,
          sealedToken: sealed,
        }).catch(() => undefined);
      } catch {
        /* status above is still truthful for this response */
      }
    }
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}

/** Disconnect: forget the refresh token for this browser and scheduled sends. */
export async function DELETE(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    let ok = true;
    let warning: string | null = null;
    try {
      await deleteGoogleConnection(user.ownerId);
    } catch (err) {
      ok = false;
      warning =
        "Disconnected in this browser, but removing the scheduled-send connection failed. Scheduled sends may still use the stored connection until it is removed.";
      console.warn("[google/status] could not remove the scheduled-send connection:", err);
    }
    const res = NextResponse.json({ ok, ...(warning ? { warning } : {}) });
    res.cookies.set({ name: TOKEN_COOKIE, value: "", path: "/", maxAge: 0 });
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
