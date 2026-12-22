"use client";

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import type { Session } from "@supabase/supabase-js";
import {
  fetchCurrentUser,
  signInWithGoogle,
  signOut as signOutSupabase,
  subscribeAuthState,
  supabaseBrowser,
  supabaseConfigured,
  type AppUser,
} from "@/lib/auth";
import {
  ensureWorkspaceToken,
  readWorkspaceToken,
  startGoogleConnection,
  workspaceCanSend,
  workspaceStatus,
} from "@/lib/workspace";
import { clearWorkspaceToken, writeWorkspaceToken } from "@/lib/workspace-token";
import { invalidateDataCache } from "@/lib/db-client";
import { clearAllAccountClientData, syncActiveOwnerSessionMarker } from "@/lib/client-cleanup";
import { isWorkspaceRoute } from "@/lib/routes";
import { BrandLoader } from "./BrandLoader";
import { PreAuth } from "./PreAuth";
import { Shell } from "./Shell";

export interface WorkspaceIssue {
  /**
   * "verification" = Google blocked consent; "send-permission" = connected
   * but the grant cannot send Gmail; "other" = anything else.
   */
  kind: "verification" | "send-permission" | "other";
  message: string;
}

interface AuthContextValue {
  user: AppUser;
  /** False until the first Google-connection check finishes after a load. */
  workspaceReady: boolean;
  workspaceToken: string | null;
  workspaceEmail: string | null;
  /** True when the server has a stored refresh token, so Gmail/Sheets survive reloads. */
  workspacePersistent: boolean;
  /** true/false when the backend reports Gmail send scope; null = not reported. */
  workspaceCanSend: boolean | null;
  workspaceReconnectPath: string | null;
  /** Set when connecting Google failed, so the UI can explain how to fix it. */
  workspaceIssue: WorkspaceIssue | null;
  clearWorkspaceIssue: () => void;
  reconnectWorkspace: (force?: boolean) => Promise<boolean>;
  /** Clears the stored Google access immediately, without a page reload. */
  disconnectWorkspace: () => Promise<void>;
  refreshWorkspace: () => Promise<void>;
  refreshUser: () => Promise<AppUser | null>;
  patchUserLocal: (patch: Partial<AppUser>) => void;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider.");
  return ctx;
}

function friendlyAuthError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/exchange external code|invalid_grant|code verifier|code challenge/i.test(raw)) {
    return "That Google sign-in link had already been used or had expired, so it could not be completed. Click Continue with Google to start again.";
  }
  if (/redirect_uri_mismatch|invalid redirect|redirect.*not allowed/i.test(raw)) {
    return "Google sign-in returned to an address Supabase has not authorised. In Supabase → Authentication → URL Configuration, set the Site URL to this app's URL and add it to the redirect allow list, then try again.";
  }
  if (/provider is not enabled|unsupported provider/i.test(raw)) {
    return "Google sign-in is disabled for this Supabase project. Enable the Google provider in Supabase → Authentication → Providers.";
  }
  if (/invalid or expired session|jwt|unauthorized/i.test(raw)) {
    return "Your session expired. Sign in with Google again.";
  }
  if (/missing supabase|not configured/i.test(raw)) {
    return "Supabase is not configured. Add NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY to the environment.";
  }
  if (/has not completed the Google verification|Access blocked|access_denied/i.test(raw)) {
    return "Google blocked this request because the app is not verified. Sign-in works without it; Gmail and Sheets need your Google account added as a test user in Google Cloud Console → OAuth consent screen → Test users, until the app is verified.";
  }
  return raw;
}

/**
 * Reads a failed sign-in from the address bar and removes it, so a refresh
 * cannot replay an authorization code that has already been spent.
 */
function consumeAuthErrorFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  const url = new URL(window.location.href);
  const flagged = url.searchParams.get("auth") === "error";
  const hash = new URLSearchParams(url.hash.replace(/^#/, ""));
  const hashError = hash.get("error_description") ?? hash.get("error");
  if (!flagged && !hashError) return null;

  const reason = url.searchParams.get("reason") ?? hashError ?? "";
  url.searchParams.delete("auth");
  url.searchParams.delete("reason");
  url.hash = "";
  window.history.replaceState({}, "", `${url.pathname}${url.search}`);
  return friendlyAuthError(new Error(reason || "Google sign-in did not complete."));
}

/** Separates Google's verification block from ordinary failures. */
function classifyWorkspaceError(err: unknown): WorkspaceIssue {
  const raw = err instanceof Error ? err.message : String(err);
  const kind = /has not completed the Google verification|Access blocked|access_denied|verification process|unverified/i.test(
    raw,
  )
    ? "verification"
    : "other";
  return { kind, message: friendlyAuthError(err) };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const isPublicLegalPage =
    pathname === "/privacy-policy" ||
    pathname === "/terms" ||
    pathname === "/auth/reset-password";
  const isAdminRoute = pathname === "/admin" || pathname.startsWith("/admin/");
  // A mistyped address is not a sign-in prompt: let the 404 page render. The
  // marketing landing replaces every other signed-out route.
  const isUnknownRoute = !isWorkspaceRoute(pathname) && !pathname.startsWith("/auth");
  const [user, setUser] = useState<AppUser | null>(null);
  const [workspaceReady, setWorkspaceReady] = useState(false);
  const [workspaceToken, setWorkspaceToken] = useState<string | null>(null);
  const [workspaceEmail, setWorkspaceEmail] = useState<string | null>(null);
  const [workspacePersistent, setWorkspacePersistent] = useState(false);
  const [canSend, setCanSend] = useState<boolean | null>(null);
  const [reconnectPath, setReconnectPath] = useState<string | null>(null);
  const [workspaceIssue, setWorkspaceIssue] = useState<WorkspaceIssue | null>(null);
  // A deployment without Supabase credentials starts settled, with the reason
  // already shown: asking the placeholder client for a session never resolves.
  const [loading, setLoading] = useState(supabaseConfigured);
  const [authError, setAuthError] = useState<string | null>(
    supabaseConfigured
      ? null
      : "Sign-in is not configured for this deployment. Add NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY to the environment, then redeploy.",
  );
  const [signingIn, setSigningIn] = useState(false);

  const hydrateWorkspace = useCallback(async () => {
    let ready: boolean;
    let status: Awaited<ReturnType<typeof workspaceStatus>>;
    try {
      [ready, status] = await Promise.all([ensureWorkspaceToken(), workspaceStatus()]);
    } catch (err) {
      // A failed connection check must be visible, not an unhandled
      // rejection behind a button that appears to do nothing.
      setWorkspaceIssue(classifyWorkspaceError(err));
      return false;
    }
    setWorkspaceToken(ready ? readWorkspaceToken() : null);
    setWorkspaceEmail(status.email);
    setWorkspacePersistent(Boolean(status.configured && status.connected));
    const sendable = workspaceCanSend(status);
    setCanSend(sendable);
    setReconnectPath(status.reconnectPath ?? null);
    if (sendable === false) {
      setWorkspaceIssue({
        kind: "send-permission",
        message:
          status.reason && status.reason.includes(" ")
            ? status.reason
            : "Google is connected, but this connection was granted without permission to send Gmail. Nothing can be sent until you reconnect and approve sending.",
      });
    } else if (ready) {
      setWorkspaceIssue(null);
    }
    return ready;
  }, []);

  useEffect(() => {
    let active = true;

    if (!supabaseConfigured) {
      return () => {
        active = false;
      };
    }

    const applySession = async (session: Session | null) => {
      if (!active) return;

      if (!session?.access_token) {
        clearAllAccountClientData();
        syncActiveOwnerSessionMarker(null);
        setUser(null);
        setWorkspaceToken(null);
        setWorkspaceEmail(null);
        setWorkspacePersistent(false);
        setCanSend(null);
        setWorkspaceReady(false);
        setLoading(false);
        return;
      }

      try {
        const current = await fetchCurrentUser();
        if (!active) return;
        if (!current) {
          clearAllAccountClientData();
          syncActiveOwnerSessionMarker(null);
          setUser(null);
          setLoading(false);
          return;
        }
        // Purge all prior user caches/storage if a different account logs in
        syncActiveOwnerSessionMarker(current.ownerId);
        // A fresh Google consent can hand back a Workspace token; keep it in memory only.
        if (session.provider_token) writeWorkspaceToken(session.provider_token, 3600);
        setUser(current);
        setAuthError(null);
        // Paint the workspace now and check the Google connection afterwards:
        // waiting for the token exchange used to hold every screen hostage on reload.
        setLoading(false);
        void hydrateWorkspace().finally(() => {
          if (active) setWorkspaceReady(true);
        });
      } catch (err) {
        if (!active) return;
        setAuthError(friendlyAuthError(err));
        setUser(null);
      } finally {
        if (active) setLoading(false);
      }
    };

    void (async () => {
      // A failed callback leaves ?auth=error&reason=… in the address bar. Show
      // the reason once, then clean the URL so a refresh cannot replay a code
      // that was already spent.
      const notice = consumeAuthErrorFromUrl();
      const { data } = await supabaseBrowser.auth.getSession();
      if (notice && !data.session) setAuthError(notice);
      await applySession(data.session);
    })();

    const unsubscribe = subscribeAuthState((session) => {
      void applySession(session);
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [hydrateWorkspace]);

  const handleGoogleAuth = useCallback(async (): Promise<boolean> => {
    setSigningIn(true);
    setAuthError(null);
    try {
      // Redirects the browser to Google; the /auth/callback route completes it.
      await signInWithGoogle();
      return true;
    } catch (err) {
      setAuthError(friendlyAuthError(err));
      setSigningIn(false);
      return false;
    }
  }, []);

  const reconnectWorkspace = useCallback(async (force = false): Promise<boolean> => {
    setWorkspaceIssue(null);
    // A scope-short connection still has a token, so "already connected"
    // must not short-circuit a deliberate reconnect: force goes straight
    // back to Google consent to re-grant the missing permission.
    if (!force) {
      const ready = await hydrateWorkspace();
      if (ready) return true;
    }

    // The server-side client stores a refresh token, so the connection survives
    // reloads; there is no session-only popup fallback any more.
    let redirecting: boolean;
    try {
      redirecting = await startGoogleConnection(reconnectPath);
    } catch (err) {
      setWorkspaceIssue(classifyWorkspaceError(err));
      return false;
    }
    if (redirecting) return false; // the browser is navigating to Google

    setWorkspaceIssue({
      kind: "other",
      message:
        "A permanent Google connection is not available on this deployment yet, so Gmail and Sheets cannot be reconnected here. Nothing was changed.",
    });
    return false;
  }, [hydrateWorkspace, reconnectPath]);

  const disconnectWorkspace = useCallback(async (): Promise<void> => {
    // Clear local state first so every connected badge flips immediately.
    clearWorkspaceToken();
    setWorkspaceToken(null);
    setWorkspaceEmail(null);
    setWorkspacePersistent(false);
    setCanSend(null);
    setWorkspaceIssue(null);
    // Local state is cleared above; a server failure still propagates so
    // the caller can warn that the stored connection may remain.
    const { disconnectWorkspace: clearOnServer } = await import("@/lib/workspace");
    await clearOnServer();
  }, []);

  const signOut = async () => {
    await signOutSupabase();
    clearAllAccountClientData();
    syncActiveOwnerSessionMarker(null);
    clearWorkspaceToken();
    invalidateDataCache();
    setUser(null);
    setWorkspaceToken(null);
    setWorkspaceEmail(null);
    setWorkspaceIssue(null);
  };

  if (isPublicLegalPage || isAdminRoute || isUnknownRoute) return <>{children}</>;

  if (loading) {
    return <BrandLoader fullScreen />;
  }

  if (!user) {
    return <PreAuth onGoogleAuth={handleGoogleAuth} busy={signingIn} error={authError} />;
  }

  return (
    <AuthContext.Provider
      value={{
        user,
        workspaceReady,
        workspaceToken,
        workspaceEmail,
        workspacePersistent,
        workspaceCanSend: canSend,
        workspaceReconnectPath: reconnectPath,
        workspaceIssue,
        clearWorkspaceIssue: () => setWorkspaceIssue(null),
        reconnectWorkspace,
        disconnectWorkspace,
        refreshWorkspace: async () => {
          await hydrateWorkspace();
        },
        refreshUser: async () => {
          const next = await fetchCurrentUser();
          if (next) setUser(next);
          return next;
        },
        patchUserLocal: (patch: Partial<AppUser>) => {
          setUser((prev) => (prev ? { ...prev, ...patch } : prev));
        },
        signOut,
      }}
    >
      <Shell>{children}</Shell>
    </AuthContext.Provider>
  );
}
