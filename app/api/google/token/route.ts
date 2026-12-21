import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import {
  TOKEN_COOKIE,
  googleConnectionStatus,
  openRecord,
  oauthConfigured,
  refreshAccessToken,
  sealRecord,
  verifyGrantedScopes,
  type RefreshRecord,
} from "@/lib/google-oauth";
import { saveGoogleConnection } from "@/lib/scheduler-server";

/** Hands the browser a short-lived access token from the stored refresh token. */
export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    if (!oauthConfigured()) {
      return NextResponse.json(
        googleConnectionStatus({ configured: false, connected: false, scopes: null }),
        { status: 200 },
      );
    }
    const sealed = req.cookies.get(TOKEN_COOKIE)?.value;
    const record = await openRecord<RefreshRecord>(sealed);
    if (!record || record.uid !== user.id) {
      return NextResponse.json(
        {
          ...googleConnectionStatus({ configured: true, connected: false, scopes: null }),
          reason: "not_connected",
        },
        { status: 200 },
      );
    }
    const refreshed = await refreshAccessToken(record.refreshToken);
    const { accessToken, expiresIn } = refreshed;
    let scopes: string[] | null = refreshed.scopes ?? (Array.isArray(record.scopes) ? record.scopes : null);
    if (scopes === null) scopes = await verifyGrantedScopes(accessToken);
    const sealedWithScopes =
      scopes && JSON.stringify(scopes) !== JSON.stringify(record.scopes ?? null)
        ? await sealRecord({ ...record, scopes }).catch(() => sealed as string)
        : (sealed as string);
    // Older sessions only had the cookie: migrate them to the server-side copy
    // so scheduled sends work for them too.
    try {
      await saveGoogleConnection({
        ownerId: user.ownerId,
        supabaseUserId: user.id,
        email: record.email,
        sealedToken: sealedWithScopes,
      });
    } catch (err) {
      console.warn("[google/token] could not persist the scheduled-send connection:", err);
    }
    return NextResponse.json({
      ...googleConnectionStatus({
        configured: true,
        connected: true,
        email: record.email,
        scopes,
      }),
      accessToken,
      expiresIn,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
