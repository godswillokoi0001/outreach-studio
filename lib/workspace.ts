"use client";

import { getAccessToken } from "./auth";
import { clearWorkspaceToken, readWorkspaceToken, writeWorkspaceToken } from "./workspace-token";

export interface WorkspaceStatus {
  /** A server-side OAuth client is configured, so the connection can persist. */
  configured: boolean;
  /** The server holds a refresh token for this user. */
  connected: boolean;
  email: string | null;
  /** Granted OAuth scopes (server-verified). Connected alone never implies send access. */
  scopes: string[];
  missingScopes: string[];
  canSendGmail: boolean;
  canReadGmail: boolean;
  canUseSheets: boolean;
  scopeState: "verified" | "missing_scopes" | "unknown_legacy" | "not_connected" | "not_configured";
  needsReconnect: boolean;
  reconnectPath: string;
  reason: string | null;
  /** Legacy/optional aliases older responses may carry. */
  canSend?: boolean | null;
  gmailSend?: boolean | null;
  sendPermission?: boolean | null;
}

/** true = can send, false = connected without send permission, null = unknown. */
export function workspaceCanSend(status: WorkspaceStatus | null | undefined): boolean | null {
  if (!status) return null;
  if (status.scopeState === "verified" || status.scopeState === "missing_scopes") {
    return status.canSendGmail;
  }
  if (status.scopeState === "not_connected" || status.scopeState === "not_configured") {
    return false;
  }
  if (status.needsReconnect) return false;
  if (typeof status.canSend === "boolean") return status.canSend;
  if (typeof status.gmailSend === "boolean") return status.gmailSend;
  if (typeof status.sendPermission === "boolean") return status.sendPermission;
  if (status.missingScopes?.some((scope) => /gmail\.send|gmail\.compose|mail\.google\.com/.test(scope))) return false;
  if (status.scopes?.length) {
    return status.scopes.some((scope) => /gmail\.send|gmail\.compose|mail\.google\.com/.test(scope));
  }
  return null;
}

export const EMPTY_WORKSPACE_STATUS: WorkspaceStatus = {
  configured: false,
  connected: false,
  email: null,
  scopes: [],
  missingScopes: [],
  canSendGmail: false,
  canReadGmail: false,
  canUseSheets: false,
  scopeState: "not_configured",
  needsReconnect: false,
  reconnectPath: "/integrations",
  reason: null,
};

async function post<T>(path: string, method: "POST" | "DELETE" = "POST"): Promise<T> {
  const sessionToken = await getAccessToken();
  if (!sessionToken) throw new Error("Sign in with Google first.");
  const res = await fetch(path, {
    method,
    headers: { Authorization: `Bearer ${sessionToken}` },
    cache: "no-store",
    credentials: "same-origin",
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `Request failed (${res.status}).`);
  return data as T;
}

let inFlight: Promise<boolean> | null = null;

/**
 * Guarantees a usable Workspace token:
 *  1. reuse the in-memory token while it is valid;
 *  2. otherwise ask the server to exchange the stored refresh token;
 *  3. otherwise report that the user must connect once.
 */
export async function ensureWorkspaceToken(force = false): Promise<boolean> {
  if (!force && readWorkspaceToken()) return true;
  if (inFlight) return inFlight;

  inFlight = (async () => {
    try {
      const result = await post<
        WorkspaceStatus & { accessToken?: string; expiresIn?: number }
      >("/api/google/token");
      if (result.connected && result.accessToken) {
        writeWorkspaceToken(result.accessToken, result.expiresIn ?? 3600);
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      inFlight = null;
    }
  })();

  return inFlight;
}

/** Strict status read: failures throw instead of posing as "not connected". */
export async function fetchWorkspaceStatus(): Promise<WorkspaceStatus> {
  return post<WorkspaceStatus>("/api/google/status");
}

export async function workspaceStatus(): Promise<WorkspaceStatus> {
  try {
    return await fetchWorkspaceStatus();
  } catch {
    return { ...EMPTY_WORKSPACE_STATUS };
  }
}

/**
 * Full-page redirect into Google's consent screen through the app's own OAuth
 * client. Returns false when the server has no client configured.
 */
export async function startGoogleConnection(reconnectPath?: string | null): Promise<boolean> {
  // The backend may hand back its own reconnect URL (prompt=consent). Only
  // same-origin connect paths are followed; anything else falls through to
  // the normal POST flow.
  if (reconnectPath && /^\/api\/google\/connect(\?|$)/.test(reconnectPath)) {
    window.location.href = reconnectPath;
    return true;
  }
  const sessionToken = await getAccessToken();
  if (!sessionToken) throw new Error("Sign in with Google first.");
  const res = await fetch("/api/google/connect", {
    method: "POST",
    headers: { Authorization: `Bearer ${sessionToken}` },
    cache: "no-store",
    credentials: "same-origin",
  });
  const data = (await res.json().catch(() => ({}))) as {
    url?: string;
    configured?: boolean;
    error?: string;
  };
  if (!res.ok) {
    if (data.configured === false) return false;
    throw new Error(data.error ?? `Request failed (${res.status}).`);
  }
  if (!data.url) throw new Error("Google did not return a consent URL.");
  window.location.href = data.url;
  return true;
}

export async function disconnectWorkspace(): Promise<void> {
  clearWorkspaceToken();
  // Propagate server failures: the stored connection may still exist and
  // scheduled sends may still use it, so callers must not claim success.
  const result = await post<{ ok?: boolean; warning?: string }>("/api/google/status", "DELETE");
  if (result && result.ok === false) {
    throw new Error(
      result.warning ||
        "Disconnected in this browser, but removing the stored Google connection failed. Scheduled sends may still use it.",
    );
  }
}

export { clearWorkspaceToken, readWorkspaceToken, writeWorkspaceToken } from "./workspace-token";
