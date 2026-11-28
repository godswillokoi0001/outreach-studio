import QRCode from "qrcode";
import { NextRequest, NextResponse } from "next/server";
import { buildTotpUri, decryptSecret } from "@/lib/key-vault";
import { findAdminAccountById } from "@/lib/platform/admin-credentials";
import {
  ADMIN_TRUSTED_SESSION_TTL_SECONDS,
  clearAdminCookies,
  readAdminChallengeFromRequest,
  readAdminReauthFromRequest,
  readAdminSessionFromRequest,
  setAdminSessionCookies,
} from "@/lib/platform/admin-session";
import { getPlatformAuthPolicy } from "@/lib/platform/store-server";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const session = readAdminSessionFromRequest(req);
  if (session) {
    const account = await findAdminAccountById(session.adminId);
    if (account && account.status === "active") {
      const reauthActive = readAdminReauthFromRequest(req, account.id);
      const res = NextResponse.json(
        {
          authenticated: true,
          admin: {
            id: account.id,
            email: account.email,
            name: account.name,
            role: account.role,
            reauthActive,
          },
        },
        { headers: { "Cache-Control": "private, no-store, max-age=0" } },
      );
      // Sliding refresh while active. "Ask at login only" keeps the trusted
      // 7-day window so navigating back to /admin never re-challenges.
      const authPolicy = await getPlatformAuthPolicy();
      setAdminSessionCookies(res, account, {
        totpVerified: true,
        ttlSeconds:
          authPolicy.adminTwoFactor === "login_only"
            ? ADMIN_TRUSTED_SESSION_TTL_SECONDS
            : undefined,
      });
      return res;
    }
  }

  const challenge = readAdminChallengeFromRequest(req);
  if (challenge) {
    const account = await findAdminAccountById(challenge.adminId);
    if (account && account.status === "active") {
      let setup: { secret: string; otpauthUri: string; qrDataUrl?: string } | undefined;
      if (!account.totpEnabled && account.totpSecretEncrypted) {
        try {
          const secret = decryptSecret(account.totpSecretEncrypted);
          const otpauthUri = buildTotpUri(secret, account.email, "Knowrevo Admin");
          const qrDataUrl = await QRCode.toDataURL(otpauthUri, { width: 220, margin: 1 }).catch(
            () => undefined,
          );
          setup = { secret, otpauthUri, qrDataUrl };
        } catch {
          setup = undefined;
        }
      }
      return NextResponse.json(
        {
          authenticated: false,
          challengePending: true,
          totpEnabled: account.totpEnabled,
          role: account.role,
          email: account.email,
          setup,
        },
        { headers: { "Cache-Control": "private, no-store, max-age=0" } },
      );
    }
  }

  const res = NextResponse.json(
    { authenticated: false, challengePending: false },
    { headers: { "Cache-Control": "private, no-store, max-age=0" } },
  );
  if (session) clearAdminCookies(res);
  return res;
}
