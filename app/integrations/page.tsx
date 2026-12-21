"use client";

import { useEffect, useMemo, useState } from "react";
import { WorkspaceHeader } from "@/components/ui/WorkspaceHeader";
import { useSearchParams } from "next/navigation";
import {
  CheckCircle2,
  Database,
  FileSpreadsheet,
  KeyRound,
  Mail,
  Plug,
  ShieldCheck,
  Unplug,
} from "lucide-react";
import Link from "next/link";
import { useAuth } from "@/components/AuthProvider";
import { useToast } from "@/components/Feedback";
import { Badge, Banner, Card } from "@/components/ui";
import { getAccessToken } from "@/lib/auth";
import { getProviderMeta, type UserAiKeyPublic, type UserAiSettings } from "@/lib/llm/types";
import { authedPost, errorMessage } from "@/lib/client";
import { EMPTY_WORKSPACE_STATUS, workspaceCanSend, workspaceStatus, type WorkspaceStatus } from "@/lib/workspace";
import { SenderIdentityDetails, useSenderIdentity } from "@/components/SenderIdentity";

export default function IntegrationsPage() {
  const params = useSearchParams();
  const { user, workspaceToken, workspaceEmail, workspaceCanSend: authCanSend, reconnectWorkspace, disconnectWorkspace } = useAuth();
  const senderIdentity = useSenderIdentity(workspaceToken);
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ tone: "ok" | "bad" | "info"; text: string } | null>(null);
  const [status, setStatus] = useState<WorkspaceStatus | null>(null);
  const [aiGatewayState, setAiGatewayState] = useState<{ settings: UserAiSettings; keys: UserAiKeyPublic[] } | null>(null);
  // Until the AI settings load finishes, the card must not claim a mode.
  const [aiChecked, setAiChecked] = useState(false);

  // Read the OAuth result from the URL on render instead of mirroring it into
  // state from an effect.
  const redirectNote = useMemo<{ tone: "ok" | "bad"; text: string } | null>(() => {
    if (params.get("google") === "connected") {
      return { tone: "ok", text: "Google connected. Check below that Gmail can send before scheduling anything." };
    }
    if (params.get("google") === "error") {
      return { tone: "bad", text: params.get("reason") || "Google connection failed." };
    }
    return null;
  }, [params]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const token = await getAccessToken();
        if (token) {
          const res = await fetch("/api/account/ai-provider", {
            headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
            cache: "no-store",
          });
          if (res.ok && active) {
            const text = await res.text();
            try {
              const payload = (text ? JSON.parse(text) : null) as {
                settings: UserAiSettings;
                keys: UserAiKeyPublic[];
              } | null;
              if (payload) setAiGatewayState(payload);
            } catch {
              /* ignore non-JSON fallback */
            }
          }
        }
      } catch {
        if (active) setAiGatewayState(null);
      } finally {
        if (active) setAiChecked(true);
      }
    })();
    workspaceStatus().then(
      (next) => {
        if (active) setStatus(next);
      },
      () => {
        if (active) setStatus({ ...EMPTY_WORKSPACE_STATUS });
      },
    );
    return () => {
      active = false;
    };
  }, [user.uid, workspaceToken]);

  const loadStatus = async () => {
    setStatus(await workspaceStatus());
  };

  const testGemini = async () => {
    setBusy("test");
    setNote(null);
    try {
      const result = await authedPost<{
        model: string;
        ms: number;
        reply: string;
        provider?: string;
        providerLabel?: string;
      }>("/api/ai/test", {});
      const label = result.providerLabel || getProviderMeta(result.provider ?? "google").label;
      setNote({
        tone: "ok",
        text: `${label} is live: ${result.model} replied "${result.reply}" in ${result.ms} ms.`,
      });
    } catch (err) {
      setNote({ tone: "bad", text: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  };

  const connectGoogle = async () => {
    setBusy("workspace");
    setNote(null);
    try {
      // Force a fresh consent when already connected: a scope-short grant
      // keeps its token, so only re-consenting can add send permission.
      const ok = await reconnectWorkspace(Boolean(workspaceToken || status?.connected));
      if (ok) {
        await loadStatus();
        setNote({ tone: "ok", text: "Google access verified. Gmail and Google Sheets are ready." });
      }
    } catch (err) {
      setNote({ tone: "bad", text: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async () => {
    setBusy("disconnect");
    setNote(null);
    try {
      await disconnectWorkspace();
      await loadStatus();
      setNote({ tone: "ok", text: "Google disconnected. Stored access has been removed from this browser." });
      toast.success("Google disconnected", "Gmail and Sheets access was removed. Connect again any time.");
    } catch (err) {
      setNote({ tone: "bad", text: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  };

  const persistent = Boolean(status?.configured && status.connected);
  const connected = Boolean(workspaceToken || status?.connected);
  const canSend = workspaceCanSend(status) ?? authCanSend;

  return (
    <main className="page">
      <WorkspaceHeader
        eyebrow="Setup"
        title="Integrations"
        summary="What is connected, what each connection can do, and how to fix it when something breaks."
      />

      <div className="stack">
        {(note || redirectNote) && (
          <Banner tone={(note ?? redirectNote)!.tone}>{(note ?? redirectNote)!.text}</Banner>
        )}

        <Card
          title="Workspace data"
          sub="Campaigns, leads, research, drafts, replies and your knowledge base."
          actions={<Badge tone="ok">Connected</Badge>}
        >
          <div className="row" style={{ gap: 12, alignItems: "center" }}>
            <Database size={18} style={{ color: "var(--accent)", flex: "0 0 auto" }} aria-hidden="true" />
            <div style={{ minWidth: 0 }}>
              <div className="strong">{user.displayName || user.email}</div>
              <div className="tiny muted">
                {user.email} · signed in with Google. Only you can read or change your workspace.
              </div>
            </div>
          </div>
        </Card>

        <Card
          title="Google — Gmail and Sheets"
          sub="Send approved email from your own inbox, read replies, and import or update spreadsheets."
          actions={
            status === null && !workspaceToken ? (
              <Badge tone="info">Checking…</Badge>
            ) : !connected ? (
              <Badge tone="warn">Not connected</Badge>
            ) : canSend === false ? (
              <Badge tone="bad">Connected · Gmail cannot send</Badge>
            ) : canSend === true ? (
              <Badge tone="ok">{persistent ? "Connected · can send" : "Connected for now · can send"}</Badge>
            ) : (
              <Badge tone="warn">Connected · send permission not verified</Badge>
            )
          }
        >
          <div style={{ marginBottom: 14 }}>
            {connected ? (
              <SenderIdentityDetails
                info={senderIdentity.info}
                error={senderIdentity.error}
                connectedFallback={status?.email || workspaceEmail}
                signInEmail={user.email}
              />
            ) : (
              <p style={{ fontSize: 13.5, margin: 0, lineHeight: 1.55 }}>
                No Google account is connected, so there is no sending address yet. Connect the
                mailbox you want mail to leave from.
              </p>
            )}
          </div>

          <div style={{ marginBottom: 14 }}>
            {[
              {
                icon: Mail,
                name: "Gmail",
                body: "Send approved emails; sync replies and bounces.",
                badge: !connected ? (
                  <Badge tone="warn">Not connected</Badge>
                ) : canSend === false ? (
                  <Badge tone="bad">Cannot send</Badge>
                ) : canSend === true ? (
                  <Badge tone="ok">Can send</Badge>
                ) : (
                  <Badge tone="warn">Send permission not verified</Badge>
                ),
              },
              {
                icon: FileSpreadsheet,
                name: "Google Sheets",
                body: "Import prospects from spreadsheets; write campaign statuses back.",
                badge: connected ? (
                  <Badge tone="ok">Connected</Badge>
                ) : (
                  <Badge tone="warn">Not connected</Badge>
                ),
              },
            ].map((service, index) => {
              const Icon = service.icon;
              return (
                <div
                  key={service.name}
                  className="row"
                  style={{
                    gap: 12,
                    alignItems: "center",
                    padding: "12px 0",
                    borderTop: index === 0 ? "none" : "1px solid var(--line-soft)",
                  }}
                >
                  <Icon size={17} style={{ color: "var(--accent)", flex: "0 0 auto" }} aria-hidden="true" />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="strong" style={{ fontSize: 13.5 }}>{service.name}</div>
                    <div className="tiny muted">{service.body}</div>
                  </div>
                  {service.badge}
                </div>
              );
            })}
          </div>

          {connected && canSend === false && (
            <div style={{ marginBottom: 12 }}>
              <Banner tone="bad">
                <strong>Gmail cannot send with this connection.</strong> It was granted without send
                permission, so approved emails will not go out. Reconnect and approve sending on
                Google&apos;s consent screen.
              </Banner>
            </div>
          )}
          {connected && canSend === null && (
            <div style={{ marginBottom: 12 }}>
              <Banner tone="warn">
                Google is connected, but send permission has not been verified. If sending fails,
                reconnect here and approve sending on Google&apos;s consent screen.
              </Banner>
            </div>
          )}

          <p className="tiny muted" style={{ marginBottom: 12, lineHeight: 1.55 }}>
            The effective sending address is the connected account above, unless the sending
            address in <Link href="/settings#sender">Settings → Sender identity</Link> is a
            verified Gmail “Send mail as” alias on it. To send from a different mailbox,
            reconnect here while signed in as that account.
          </p>

          <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
            <button
              className={!connected || canSend === false ? "btn btn-primary btn-sm" : "btn btn-sm"}
              onClick={() => void connectGoogle()}
              disabled={busy !== null}
              type="button"
            >
              <Plug size={13} />
              <span>
                {busy === "workspace"
                  ? "Opening Google…"
                  : canSend === false
                    ? "Reconnect Gmail"
                    : connected
                      ? "Reconnect or switch account"
                      : "Connect Google"}
              </span>
            </button>
            {connected && (
              <button className="btn btn-sm btn-danger" onClick={() => void disconnect()} disabled={busy !== null} type="button">
                <Unplug size={13} />
                <span>{busy === "disconnect" ? "Removing…" : "Disconnect"}</span>
              </button>
            )}
            <span className="tiny">
              {persistent
                ? "Stays connected across reloads. Access is stored encrypted."
                : connected
                  ? "Connected for this session only — you may be asked to reconnect after a reload."
                  : "Connect once to send approved email and sync replies."}
            </span>
          </div>

          {status && !status.configured && (
            <p className="tiny muted" style={{ marginTop: 12 }}>
              Google may occasionally ask you to reconnect. Your data is not affected.
            </p>
          )}
        </Card>

        <Card
          title="AI engine"
          sub="Research, lead scoring, email writing, reply sorting, the operator and growth analysis."
          actions={
            !aiChecked ? (
              <Badge tone="info">Checking…</Badge>
            ) : aiGatewayState?.settings.mode === "byok" && aiGatewayState.settings.activeProvider ? (
              <Badge tone="ok">
                Your own key · {getProviderMeta(aiGatewayState.settings.activeProvider).label}
              </Badge>
            ) : (
              <Badge tone="ok">Built-in AI</Badge>
            )
          }
        >
          <div className="row" style={{ gap: 10, marginBottom: 12 }}>
            <span style={{ fontSize: 13 }}>
              {!aiChecked
                ? "Checking which AI is active…"
                : aiGatewayState?.settings.mode === "byok" && aiGatewayState.settings.activeProvider
                  ? `Your own key is active: every AI call uses ${getProviderMeta(aiGatewayState.settings.activeProvider).label} · ${aiGatewayState.settings.activeModel || "default model"}.`
                  : "Built-in AI is active and picks a working provider automatically. You can switch to your own key in Settings."}
            </span>
          </div>
          <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
            <button className="btn btn-primary btn-sm" onClick={() => void testGemini()} disabled={busy !== null} type="button">
              <KeyRound size={13} />
              <span>{busy === "test" ? "Testing AI…" : "Test connection"}</span>
            </button>
            <Link className="btn btn-sm" href="/settings#ai-engine">
              Manage keys and models
            </Link>
            <span className="tiny">
              Keys are stored encrypted in your private account record and sent only to the provider you pick.
            </span>
          </div>
        </Card>

        <Card title="How your data is protected">
          <ul className="stack" style={{ listStyle: "none", padding: 0, margin: 0, gap: 8, fontSize: 13 }}>
            <li className="row" style={{ gap: 8 }}>
              <ShieldCheck size={15} style={{ color: "var(--accent)" }} />
              <span>Every AI and Google action checks your signed-in session first.</span>
            </li>
            <li className="row" style={{ gap: 8 }}>
              <CheckCircle2 size={15} style={{ color: "var(--accent)" }} />
              <span>Nothing is emailed until you approve that specific message.</span>
            </li>
            <li className="row" style={{ gap: 8 }}>
              <CheckCircle2 size={15} style={{ color: "var(--accent)" }} />
              <span>Opt-outs and bounces are suppressed automatically and stop all future contact.</span>
            </li>
          </ul>
        </Card>
      </div>
    </main>
  );
}
