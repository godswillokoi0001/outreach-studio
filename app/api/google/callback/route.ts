import { NextRequest, NextResponse } from "next/server";
import {
  STATE_COOKIE,
  TOKEN_COOKIE,
  TOKEN_COOKIE_MAX_AGE,
  exchangeCode,
  openRecord,
  redirectUriFor,
  sealRecord,
} from "@/lib/google-oauth";
import { resolveOwnerId } from "@/lib/server-auth";
import { saveGoogleConnection } from "@/lib/scheduler-server";

interface StateRecord {
  uid: string;
  email: string;
  nonce: string;
  redirectUri: string;
  at: number;
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const back = new URL("/integrations", url.origin);
  const fail = (message: string) => {
    back.searchParams.set("google", "error");
    back.searchParams.set("reason", message);
    return NextResponse.redirect(back);
  };

  try {
    const error = url.searchParams.get("error");
    if (error) return fail(error === "access_denied" ? "Google access was declined." : error);

    const code = url.searchParams.get("code");
    const stateParam = url.searchParams.get("state");
    const nonce = req.cookies.get(STATE_COOKIE)?.value;
    if (!code || !stateParam) return fail("Google did not return an authorization code.");

    const state = await openRecord<StateRecord>(stateParam);
    if (!state || !nonce || state.nonce !== nonce) {
      return fail("The Google response could not be verified. Start the connection again.");
    }
    if (Date.now() - state.at > 10 * 60 * 1000) return fail("The connection request expired. Try again.");

    const result = await exchangeCode(code, state.redirectUri || redirectUriFor(req));
    const sealed = await sealRecord({
      uid: state.uid,
      email: result.email || state.email,
      refreshToken: result.refreshToken,
      scopes: result.scopes,
    });

    // Mirror the sealed token server-side so scheduled sends can run while
    // nobody is signed in. The browser cookie stays the primary copy.
    let mirrorError: string | null = null;
    try {
      const ownerId = await resolveOwnerId(state.uid, result.email || state.email);
      await saveGoogleConnection({
        ownerId,
        supabaseUserId: state.uid,
        email: result.email || state.email,
        sealedToken: sealed,
      });
    } catch (err) {
      mirrorError = err instanceof Error ? err.message : String(err);
      console.warn("[google/callback] could not persist the scheduled-send connection:", err);
    }

    const redirect = new URL("/integrations", url.origin);
    if (mirrorError) {
      redirect.searchParams.set("google", "error");
      redirect.searchParams.set(
        "reason",
        "Google connected in this browser, but saving it for scheduled sends failed. Reconnect Gmail and Sheets to retry.",
      );
    } else {
      redirect.searchParams.set("google", "connected");
      if (result.missingScopes.length > 0) {
        redirect.searchParams.set(
          "reason",
          `Connected, but Google did not grant: ${result.missingScopes.join(", ")}. Reconnect and allow every permission.`,
        );
      }
    }
    const res = NextResponse.redirect(redirect);
    res.cookies.set({
      name: TOKEN_COOKIE,
      value: sealed,
      httpOnly: true,
      sameSite: "lax",
      secure: url.protocol === "https:",
      path: "/",
      maxAge: TOKEN_COOKIE_MAX_AGE,
    });
    res.cookies.set({ name: STATE_COOKIE, value: "", path: "/", maxAge: 0 });
    return res;
  } catch (err) {
    return fail(err instanceof Error ? err.message : "Google connection failed.");
  }
}
