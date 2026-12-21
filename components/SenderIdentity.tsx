"use client";

/**
 * Connected-account + effective-sender display, shared by Integrations,
 * the sidebar and Settings so the sending identity is verifiable at a
 * glance everywhere. The Knowrevo sign-in account and the connected
 * Google (Gmail/Sheets) account may differ; this always names the
 * connected one and the address mail really leaves from.
 */

import Link from "next/link";
import { useEffect, useState } from "react";
import { Banner } from "@/components/ui";
import { authedPost, errorMessage } from "@/lib/client";
import {
  describeEffectiveSender,
  type SendAsAlias,
  type SenderAssessment,
} from "@/lib/gmail-sender";

export interface SenderIdentityInfo {
  connectedEmail: string;
  aliases: SendAsAlias[] | null;
  assessment: SenderAssessment;
  checkError?: string;
}

const CHANGED_EVENT = "os:sender-identity-changed";

/** One in-flight/cached sendAs read per workspace token, app-wide. */
let cache: { token: string; promise: Promise<SenderIdentityInfo> } | null = null;

function fetchSenderIdentity(token: string): Promise<SenderIdentityInfo> {
  if (cache?.token === token) return cache.promise;
  const promise = authedPost<SenderIdentityInfo>(
    "/api/workspace/gmail",
    { action: "sendAs" },
    { requireWorkspace: true, silent: true },
  );
  cache = { token, promise };
  // A failed read must not poison the cache for the whole session.
  promise.catch(() => {
    if (cache?.promise === promise) cache = null;
  });
  return promise;
}

/** Call after the sending address or Google connection changes. */
export function refreshSenderIdentity(): void {
  cache = null;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(CHANGED_EVENT));
  }
}

export function useSenderIdentity(workspaceToken: string | null): {
  info: SenderIdentityInfo | null;
  error: string | null;
} {
  const [state, setState] = useState<{
    token: string;
    info: SenderIdentityInfo | null;
    error: string | null;
  } | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    const onChanged = () => setRefreshTick((tick) => tick + 1);
    window.addEventListener(CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(CHANGED_EVENT, onChanged);
  }, []);

  useEffect(() => {
    if (!workspaceToken) return;
    let active = true;
    void (async () => {
      try {
        const info = await fetchSenderIdentity(workspaceToken);
        if (active) setState({ token: workspaceToken, info, error: null });
      } catch (err) {
        if (active) setState({ token: workspaceToken, info: null, error: errorMessage(err) });
      }
    })();
    return () => {
      active = false;
    };
  }, [workspaceToken, refreshTick]);

  if (!workspaceToken || state?.token !== workspaceToken) {
    return { info: null, error: null };
  }
  return { info: state.info, error: state.error };
}

/**
 * Connected Google account + effective sending address rows, with a
 * warning when the saved sending address is not the connected account or
 * a verified alias (sending is blocked until it is fixed).
 */
export function SenderIdentityDetails({
  info,
  error,
  connectedFallback,
  signInEmail,
}: {
  info: SenderIdentityInfo | null;
  error?: string | null;
  connectedFallback?: string | null;
  signInEmail?: string | null;
}) {
  const summary = info ? describeEffectiveSender(info.assessment, connectedFallback) : null;
  const connectedEmail = summary?.connectedEmail || connectedFallback || "";
  const differsFromSignIn =
    Boolean(connectedEmail && signInEmail) &&
    connectedEmail.toLowerCase() !== String(signInEmail).toLowerCase();

  return (
    <div className="stack" style={{ gap: 6 }}>
      <div style={{ fontSize: 13.5, lineHeight: 1.55 }}>
        <div>
          Connected Google account:{" "}
          <strong>{connectedEmail || "checking…"}</strong>
          {differsFromSignIn && (
            <span className="muted">
              {" "}(different from your Knowrevo sign-in, {signInEmail} — mail uses the connected account)
            </span>
          )}
        </div>
        <div>
          Effective sending address:{" "}
          {summary?.effectiveFrom ? (
            <>
              <strong>{summary.effectiveFrom}</strong>{" "}
              <span className="muted">({summary.effectiveKind})</span>
            </>
          ) : summary ? (
            <strong>sending blocked — sender not verified</strong>
          ) : (
            <span className="muted">checking…</span>
          )}
        </div>
      </div>
      {summary?.warning && (
        <Banner tone="warn">
          {summary.warning.replace(" Nothing was sent.", " Sending is blocked until this is fixed.")}{" "}
          <Link href="/settings#sender">Fix in Settings → Sender identity</Link>
        </Banner>
      )}
      {!info && error && (
        <Banner tone="warn">
          Could not verify the effective sending address ({error}). Sending stays blocked for any
          address other than the connected account until this check succeeds.
        </Banner>
      )}
    </div>
  );
}
