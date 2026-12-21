"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  TestTube2,
  Trash2,
  Zap,
} from "lucide-react";
import { getAccessToken } from "@/lib/auth";
import { authedPost, describeError, errorMessage } from "@/lib/client";
import {
  getProviderMeta,
  type AiExecutionLogRecord,
  type GatewayModelConfig,
  type GatewayProviderId,
  type GatewayReceipt,
  type ProviderCatalogMeta,
  type UserAiKeyPublic,
  type UserAiSettings,
} from "@/lib/llm/types";
import { Badge, Banner, Card, Field } from "./ui";
import { useConfirm, useToast } from "./Feedback";

interface UserGatewayStatePayload {
  settings: UserAiSettings;
  keys: UserAiKeyPublic[];
  catalog: ProviderCatalogMeta[];
  recentLogs: AiExecutionLogRecord[];
}

interface VerifiedModelResult {
  provider: GatewayProviderId;
  providerLabel: string;
  models: { id: string; label: string; isFreeTier?: boolean }[];
  recommendedModel: string;
  probe: { model: string; ms: number };
  warning?: string;
}

export function AiProviderSettingsCard() {
  const confirmDialog = useConfirm();
  const toast = useToast();

  const [state, setState] = useState<UserGatewayStatePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Add personal key form
  const [provider, setProvider] = useState<GatewayProviderId | "auto">("auto");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [accountIdInput, setAccountIdInput] = useState("");
  const [baseUrlInput, setBaseUrlInput] = useState("");
  const [freeTierOnly, setFreeTierOnly] = useState(true);
  const [testedModels, setTestedModels] = useState<GatewayModelConfig[]>([]);
  const [detectedProvider, setDetectedProvider] = useState<GatewayProviderId | null>(null);
  const [selectedModelInput, setSelectedModelInput] = useState("");
  const [customModelInput, setCustomModelInput] = useState("");
  const [verifyBanner, setVerifyBanner] = useState<string | null>(null);
  const [refreshErrorByKey, setRefreshErrorByKey] = useState<Record<string, string>>({});
  const [customKeyModelByKey, setCustomKeyModelByKey] = useState<Record<string, string>>({});

  // Live Proof Receipt from "Test model"
  const [activeProof, setActiveProof] = useState<{
    providerLabel: string;
    receipt: GatewayReceipt;
    reply: string;
  } | null>(null);

  const loadState = useCallback(async () => {
    setError(null);
    try {
      const token = await getAccessToken();
      if (!token) throw new Error("Sign in again to load AI engine settings.");
      const res = await fetch("/api/account/ai-provider", {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
      // A platform crash returns HTML, so never assume the body is JSON.
      const raw = await res.text();
      let json: (UserGatewayStatePayload & { error?: unknown }) | null = null;
      try {
        json = raw ? (JSON.parse(raw) as UserGatewayStatePayload & { error?: unknown }) : null;
      } catch {
        json = null;
      }
      if (!res.ok || !json || typeof json !== "object") {
        throw new Error(
          describeError(json?.error) ??
            `Failed to load AI provider settings (HTTP ${res.status}). Reload and try again.`,
        );
      }
      setState(json);
    } catch (err) {
      setError(
        err instanceof DOMException && err.name === "TimeoutError"
          ? "Loading AI settings timed out. Reload to try again."
          : errorMessage(err),
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => void loadState(), 0);
    return () => window.clearTimeout(t);
  }, [loadState]);

  const postAction = async (
    payload: Record<string, unknown>,
    busyKey: string,
    successTitle?: string,
  ): Promise<UserGatewayStatePayload | null> => {
    setBusy(busyKey);
    setError(null);
    try {
      const res = await authedPost<UserGatewayStatePayload>("/api/account/ai-provider", payload);
      setState(res);
      setActiveProof(null);
      if (typeof payload.keyId === "string") {
        setRefreshErrorByKey((prev) => {
          const next = { ...prev };
          delete next[payload.keyId as string];
          return next;
        });
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("os:ai-provider-updated"));
      }
      if (successTitle) toast.success(successTitle);
      return res;
    } catch (err) {
      const msg = errorMessage(err);
      if (payload.action === "refresh_models" && typeof payload.keyId === "string") {
        setRefreshErrorByKey((prev) => ({ ...prev, [payload.keyId as string]: msg }));
      } else {
        setError(msg);
      }
      toast.error("Update failed", msg);
      return null;
    } finally {
      setBusy(null);
    }
  };

  const handleRefreshKeyModels = async (keyId: string, label: string) => {
    const res = await postAction(
      { action: "refresh_models", keyId, freeTierOnly },
      `refresh_${keyId}`,
    );
    if (res) {
      const refreshedKey = res.keys.find((item) => item.id === keyId);
      const count = refreshedKey?.models.length ?? 0;
      toast.success(`Loaded ${count} model${count === 1 ? "" : "s"} from ${label}`);
    }
  };

  const handleVerifyAndLoadModels = async () => {
    if (!apiKeyInput.trim()) return;
    setBusy("verify_key");
    setError(null);
    setVerifyBanner(null);
    try {
      const res = await authedPost<VerifiedModelResult>("/api/ai/provider", {
        provider: provider === "auto" ? undefined : provider,
        apiKey: apiKeyInput.trim(),
        accountId: accountIdInput.trim() || undefined,
        baseUrl: baseUrlInput.trim() || undefined,
        freeTierOnly,
      });

      const meta = getProviderMeta(res.provider);
      const mappedModels: GatewayModelConfig[] =
        res.models.length > 0
          ? res.models.map((m) => ({
              id: m.id,
              displayName: m.label || m.id,
              enabled: true,
              seats: ["smart", "balanced", "fast"],
              capabilities: { json: true, tools: true, vision: false, reasoning: true },
              isFreeTier: m.isFreeTier,
            }))
          : meta.defaultModels;

      setDetectedProvider(res.provider);
      setProvider(res.provider);
      setTestedModels(mappedModels);
      setSelectedModelInput(res.recommendedModel || mappedModels[0]?.id || "");
      setVerifyBanner(
        `Key verified: ${res.providerLabel}, ${mappedModels.length} models available. Pick a model, then save the key.${res.warning ? ` Note: ${res.warning}` : ""}`,
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const handleSavePersonalKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!apiKeyInput.trim()) return;
    const chosenProvider = provider === "auto" ? detectedProvider || "google" : provider;
    const meta = getProviderMeta(chosenProvider);
    const chosenModel = customModelInput.trim() || selectedModelInput || testedModels[0]?.id || meta.defaultModels[0]?.id;

    const updated = await postAction(
      {
        action: "save_key",
        provider: chosenProvider,
        apiKey: apiKeyInput.trim(),
        accountId: accountIdInput.trim() || undefined,
        baseUrl: baseUrlInput.trim() || undefined,
        model: chosenModel,
        models: testedModels.length > 0 ? testedModels : meta.defaultModels,
      },
      "save_key",
      "Key saved and active",
    );

    if (updated) {
      setApiKeyInput("");
      setAccountIdInput("");
      setBaseUrlInput("");
      setCustomModelInput("");
      setTestedModels([]);
      setVerifyBanner(null);
    }
  };

  const handleDeletePersonalKey = async (id: string, label: string) => {
    const ok = await confirmDialog({
      title: `Delete your ${label} key?`,
      message: "The saved key is permanently deleted. If no other key remains, your account goes back to the built-in AI.",
      confirmLabel: "Delete key",
      tone: "bad",
    });
    if (!ok) return;

    setBusy(`delete:${id}`);
    try {
      const token = await getAccessToken();
      const res = await fetch(`/api/account/ai-provider?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      });
      const raw = await res.text();
      let json: (UserGatewayStatePayload & { error?: unknown }) | null = null;
      try {
        json = raw ? (JSON.parse(raw) as UserGatewayStatePayload & { error?: unknown }) : null;
      } catch {
        json = null;
      }
      if (!res.ok || !json || typeof json !== "object") {
        throw new Error(
          describeError(json?.error) ?? `Could not delete API key (HTTP ${res.status}).`,
        );
      }
      setState(json);
      setActiveProof(null);
      toast.success("Key deleted");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const handleTestActiveModel = async () => {
    setBusy("test_active");
    setError(null);
    setActiveProof(null);
    try {
      const res = await authedPost<{
        verified: boolean;
        providerLabel: string;
        receipt: GatewayReceipt;
        reply: string;
      }>("/api/account/ai-provider", { action: "test_active" });
      if (!res.verified) {
        setError(`${res.providerLabel} did not verify. Check the key/model and test again.`);
        toast.error("Model check failed", `${res.providerLabel} did not verify.`);
        return;
      }
      setActiveProof({
        providerLabel: res.providerLabel,
        receipt: res.receipt,
        reply: res.reply,
      });
      toast.success("Model check passed", `${res.providerLabel} · ${res.receipt.actualModel} (${res.receipt.latencyMs}ms)`);
      void loadState();
    } catch (err) {
      const msg = errorMessage(err);
      setError(msg);
      toast.error("Model check failed", msg);
    } finally {
      setBusy(null);
    }
  };

  if (error && !state) {
    // Never present the default "Built-in AI" mode when the real settings
    // failed to load — the account may be on its own key.
    return (
      <Card title="AI engine" sub="Your AI provider and model." actions={<Badge tone="bad">Couldn&apos;t check</Badge>}>
        <Banner tone="bad">
          <div className="row" style={{ justifyContent: "space-between", width: "100%", gap: 10, flexWrap: "wrap" }}>
            <span>AI settings could not be loaded: {error}</span>
            <button type="button" className="btn btn-sm" onClick={() => { setLoading(true); void loadState(); }}>
              Retry
            </button>
          </div>
        </Banner>
      </Card>
    );
  }

  if (loading) {
    return (
      <Card title="AI engine" sub="Loading…">
        <div className="row tiny muted" style={{ gap: 8 }}>
          <Loader2 size={14} className="spin" /> Loading AI engine settings…
        </div>
      </Card>
    );
  }

  const settings = state?.settings;
  const mode = settings?.mode ?? "system_auto";
  const keys = state?.keys ?? [];
  const catalog = state?.catalog ?? [];
  const activeKey = keys.find((k) => k.id === settings?.activeKeyId) ?? keys[0] ?? null;
  const activeProviderMeta =
    provider !== "auto" ? getProviderMeta(provider) : getProviderMeta("google");
  const modelChoices =
    testedModels.length > 0
      ? testedModels
      : provider !== "auto"
        ? activeProviderMeta.defaultModels
        : [];

  return (
    <Card
      title="AI engine"
      sub="Use the built-in AI, or connect your own provider key. Your key is stored encrypted and sent only to that provider."
      actions={
        <Badge tone={mode === "byok" && activeKey ? "ok" : "info"}>
          {mode === "byok" && activeKey
            ? `Your key · ${getProviderMeta(activeKey.provider).label} · ${settings?.activeModel || activeKey.models[0]?.id}`
            : "Built-in AI"}
        </Badge>
      }
    >
      <div className="stack" style={{ gap: 16 }}>
        {error && <Banner tone="bad">{error}</Banner>}

        {/* Strict 2-Option Mode Switcher */}
        <div className="grid grid-2" style={{ gap: 10 }}>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() =>
              void postAction(
                { action: "set_mode", mode: "system_auto" },
                "mode_auto",
                "Built-in AI is active",
              )
            }
            aria-pressed={mode === "system_auto"}
            style={{
              textAlign: "left",
              padding: 14,
              borderRadius: "var(--radius)",
              border: `1px solid ${mode === "system_auto" ? "var(--accent)" : "var(--line)"}`,
              background: mode === "system_auto" ? "var(--accent-soft)" : "var(--surface)",
              cursor: "pointer",
              color: "var(--ink)",
              font: "inherit",
            }}
          >
            <div className="row" style={{ gap: 8, marginBottom: 4 }}>
              <Zap size={15} style={{ color: "var(--accent)" }} aria-hidden="true" />
              <span className="strong" style={{ fontSize: 13.5 }}>Built-in AI</span>
              {mode === "system_auto" && <Badge tone="ok">Active</Badge>}
            </div>
            <div className="tiny muted">
              No setup. Picks a working provider automatically and switches if one is busy or unavailable.
            </div>
          </button>

          <button
            type="button"
            disabled={busy !== null || keys.length === 0}
            onClick={() =>
              void postAction(
                { action: "set_mode", mode: "byok" },
                "mode_byok",
                "Your own key is active",
              )
            }
            aria-pressed={mode === "byok"}
            style={{
              textAlign: "left",
              padding: 14,
              borderRadius: "var(--radius)",
              border: `1px solid ${mode === "byok" ? "var(--accent)" : "var(--line)"}`,
              background: mode === "byok" ? "var(--accent-soft)" : "var(--surface)",
              cursor: keys.length === 0 ? "not-allowed" : "pointer",
              opacity: keys.length === 0 ? 0.65 : 1,
              color: "var(--ink)",
              font: "inherit",
            }}
          >
            <div className="row" style={{ gap: 8, marginBottom: 4 }}>
              <KeyRound size={15} />
              <span className="strong" style={{ fontSize: 13.5 }}>Your own key</span>
              {mode === "byok" && <Badge tone="ok">Active</Badge>}
            </div>
            <div className="tiny muted">
              {keys.length > 0
                ? "Every AI call uses only the key and model you choose below. Nothing switches silently."
                : "Add a key below to use your own provider."}
            </div>
          </button>
        </div>

        {/* Mandatory "Test Active Model" Live Verification Proof */}
        <div
          style={{
            padding: 14,
            borderRadius: "var(--radius)",
            border: "1px solid var(--line)",
            background: "var(--surface-2)",
          }}
        >
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <div>
              <div className="strong" style={{ fontSize: 13.5 }}>Test the active model</div>
              <div className="tiny muted">
                Sends one real request and shows which provider and model answered.
              </div>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy !== null}
              onClick={() => void handleTestActiveModel()}
            >
              {busy === "test_active" ? <Loader2 size={13} className="spin" /> : <TestTube2 size={13} />}
              Test Active Model
            </button>
          </div>

          {activeProof && (
            <div style={{ marginTop: 10 }}>
              <Banner tone="ok">
                <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                  <CheckCircle2 size={14} />
                  <strong>
                    Answered by {activeProof.providerLabel} · {activeProof.receipt.actualModel} in {activeProof.receipt.latencyMs}ms
                  </strong>
                  <span className="tiny">
                    Reply: &ldquo;{activeProof.reply}&rdquo;
                    {activeProof.receipt.fallbackHops > 0
                      ? ` · switched provider ${activeProof.receipt.fallbackHops} time${activeProof.receipt.fallbackHops === 1 ? "" : "s"}`
                      : ""}
                  </span>
                </div>
              </Banner>
            </div>
          )}
        </div>

        {/* Saved Personal Keys & Exact Model Selector */}
        {keys.length > 0 && (
          <div className="stack" style={{ gap: 10 }}>
            <div className="strong" style={{ fontSize: 13.5 }}>Your saved keys</div>
            {keys.map((k) => {
              const meta = getProviderMeta(k.provider);
              const isSelected = mode === "byok" && activeKey?.id === k.id;
              const currentModelForKey =
                isSelected && settings?.activeModel
                  ? settings.activeModel
                  : k.models[0]?.id || meta.defaultModels[0]?.id || "";
              const availableModels = k.models.length > 0 ? k.models : meta.defaultModels;

              return (
                <div
                  key={k.id}
                  style={{
                    padding: 14,
                    borderRadius: "var(--radius)",
                    border: `1px solid ${isSelected ? "var(--accent)" : "var(--line)"}`,
                    background: isSelected ? "var(--accent-soft)" : "var(--surface)",
                  }}
                >
                  <div className="row" style={{ justifyContent: "space-between", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
                    <div>
                      <div className="row" style={{ gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                        <span className="strong">{k.label || meta.label}</span>
                        <Badge>{meta.label}</Badge>
                        <Badge>{k.maskedKey}</Badge>
                        {isSelected && <Badge tone="ok">Active</Badge>}
                      </div>
                      {k.lastError && (
                        <div className="tiny" style={{ color: "var(--bad)", marginTop: 3 }}>
                          Last error: {k.lastError}
                        </div>
                      )}
                    </div>

                    <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                      <select
                        className="select"
                        aria-label={`Model for ${meta.label}`}
                        value={currentModelForKey}
                        disabled={busy !== null}
                        onChange={(e) =>
                          void postAction(
                            {
                              action: "select_key_and_model",
                              keyId: k.id,
                              model: e.target.value,
                            },
                            `select_${k.id}`,
                            `Active model switched to ${e.target.value}`,
                          )
                        }
                      >
                        {!availableModels.some((m) => m.id === currentModelForKey) && currentModelForKey && (
                          <option value={currentModelForKey}>{currentModelForKey}</option>
                        )}
                        {availableModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.displayName || m.id}
                          </option>
                        ))}
                      </select>

                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy !== null}
                        onClick={() => void handleRefreshKeyModels(k.id, k.label || meta.label)}
                        title={`Load live models from ${meta.label}`}
                      >
                        {busy === `refresh_${k.id}` ? (
                          <Loader2 size={13} className="spin" />
                        ) : (
                          <RefreshCw size={13} />
                        )}
                        <span>{busy === `refresh_${k.id}` ? "Loading…" : "Refresh models"}</span>
                      </button>

                      {!isSelected && (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy !== null}
                          onClick={() =>
                            void postAction(
                              {
                                action: "select_key_and_model",
                                keyId: k.id,
                                model: currentModelForKey,
                              },
                              `activate_${k.id}`,
                              `Activated ${meta.label} / ${currentModelForKey}`,
                            )
                          }
                        >
                          Use this key
                        </button>
                      )}

                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        disabled={busy !== null}
                        onClick={() => void handleDeletePersonalKey(k.id, meta.label)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                        Delete
                      </button>
                    </div>
                  </div>

                  {/* Quick custom model override & live provider error/retry */}
                  <div className="row" style={{ gap: 8, marginTop: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <input
                      className="input"
                      style={{ maxWidth: 260 }}
                      placeholder="Or type a model ID…"
                      aria-label={`Custom model ID for ${meta.label}`}
                      value={customKeyModelByKey[k.id] ?? ""}
                      onChange={(e) =>
                        setCustomKeyModelByKey((prev) => ({ ...prev, [k.id]: e.target.value }))
                      }
                    />
                    {(customKeyModelByKey[k.id] ?? "").trim() && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy !== null}
                        onClick={() => {
                          const typed = (customKeyModelByKey[k.id] ?? "").trim();
                          if (!typed) return;
                          void postAction(
                            { action: "select_key_and_model", keyId: k.id, model: typed },
                            `custom_${k.id}`,
                            `Active model switched to ${typed}`,
                          ).then((ok) => {
                            if (ok) {
                              setCustomKeyModelByKey((prev) => ({ ...prev, [k.id]: "" }));
                            }
                          });
                        }}
                      >
                        Use model ID
                      </button>
                    )}
                    <span className="tiny muted">
                      {availableModels.length} model{availableModels.length === 1 ? "" : "s"} available
                    </span>
                  </div>

                  {refreshErrorByKey[k.id] && (
                    <div
                      className="row"
                      style={{
                        marginTop: 8,
                        padding: "8px 12px",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--bad-soft)",
                        color: "var(--bad)",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <span className="tiny">{refreshErrorByKey[k.id]}</span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy !== null}
                        onClick={() => void handleRefreshKeyModels(k.id, k.label || meta.label)}
                      >
                        Retry
                      </button>
                    </div>
                  )}
                </div>
              );
            })}

            {/* Explicit Fallback Warning Checkbox (OFF by default) */}
            <div
              style={{
                padding: 14,
                borderRadius: "var(--radius)",
                border: "1px solid var(--line)",
                background: "var(--surface-2)",
              }}
            >
              <label className="row" style={{ gap: 10, cursor: "pointer", alignItems: "flex-start" }}>
                <input
                  type="checkbox"
                  checked={Boolean(settings?.fallbackToSystemAuto)}
                  disabled={busy !== null}
                  onChange={(e) =>
                    void postAction(
                      { action: "set_fallback", fallbackToSystemAuto: e.target.checked },
                      "toggle_fallback",
                      e.target.checked
                        ? "Fallback to built-in AI is on"
                        : "Only your key will be used",
                    )
                  }
                  style={{ marginTop: 3 }}
                />
                <div>
                  <div className="strong" style={{ fontSize: 13 }}>
                    Fall back to the built-in AI if my key fails or hits its limit
                  </div>
                  <div className="tiny muted row" style={{ gap: 4, marginTop: 2 }}>
                    <AlertTriangle size={12} />
                    <span>
                      Off by default, so your chosen model never switches silently.
                    </span>
                  </div>
                </div>
              </label>
            </div>
          </div>
        )}

        {/* Add / Connect New Personal Key Form */}
        <form
          onSubmit={(e) => void handleSavePersonalKey(e)}
          className="stack"
          style={{
            gap: 12,
            padding: 16,
            borderRadius: "var(--radius)",
            border: "1px solid var(--line)",
            background: "var(--surface-2)",
          }}
        >
          <div className="row" style={{ gap: 6, alignItems: "center" }}>
            <KeyRound size={14} />
            <span className="strong" style={{ fontSize: 13.5 }}>Add a key</span>
          </div>

          <div className="grid grid-2" style={{ gap: 10 }}>
            <Field label="Provider">
              <select
                className="select"
                value={provider}
                onChange={(e) => {
                  const val = e.target.value as GatewayProviderId | "auto";
                  setProvider(val);
                  setDetectedProvider(val === "auto" ? null : val);
                  setTestedModels([]);
                  setVerifyBanner(null);
                  if (val !== "auto") {
                    const meta = getProviderMeta(val);
                    setBaseUrlInput(meta.baseUrl || "");
                    setSelectedModelInput(meta.defaultModels[0]?.id || "");
                  } else {
                    setBaseUrlInput("");
                    setSelectedModelInput("");
                  }
                }}
              >
                <option value="auto">Auto-detect from key prefix</option>
                {catalog.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </Field>

            <Field label="API key" hint="Stored encrypted. It is never shown again after you save it.">
              <input
                className="input"
                type="password"
                autoComplete="off"
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
                placeholder="Paste your API key"
              />
            </Field>
          </div>

          {provider === "cloudflare" && (
            <Field label="Cloudflare account ID" hint="Required by Cloudflare Workers AI.">
              <input
                className="input"
                type="text"
                value={accountIdInput}
                onChange={(e) => setAccountIdInput(e.target.value)}
                placeholder="32-character Cloudflare Account ID"
              />
            </Field>
          )}

          {(provider === "custom" || provider === "zai") && (
            <Field label="API base URL" hint="A public https:// address.">
              <input
                className="input"
                type="url"
                value={baseUrlInput}
                onChange={(e) => setBaseUrlInput(e.target.value)}
                placeholder="https://api.example.com/v1"
              />
            </Field>
          )}

          {provider === "openrouter" && (
            <label className="row tiny" style={{ gap: 8, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={freeTierOnly}
                onChange={(e) => setFreeTierOnly(e.target.checked)}
              />
              <span>Show free OpenRouter models only</span>
            </label>
          )}

          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!apiKeyInput.trim() || busy !== null}
              onClick={() => void handleVerifyAndLoadModels()}
            >
              {busy === "verify_key" ? <Loader2 size={12} className="spin" /> : <Cpu size={12} />}
              Verify and load models
            </button>

            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={!apiKeyInput.trim() || busy !== null}
            >
              {busy === "save_key" ? <Loader2 size={12} className="spin" /> : <ShieldCheck size={12} />}
              Save key and use it
            </button>
          </div>

          {verifyBanner && <Banner tone="ok">{verifyBanner}</Banner>}

          {(modelChoices.length > 0 || customModelInput) && (
            <div className="grid grid-2" style={{ gap: 10 }}>
              <Field label="Model">
                <select
                  className="select"
                  value={selectedModelInput}
                  onChange={(e) => setSelectedModelInput(e.target.value)}
                >
                  {modelChoices.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName || m.id}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Or a model ID (optional)">
                <input
                  className="input"
                  type="text"
                  value={customModelInput}
                  onChange={(e) => setCustomModelInput(e.target.value)}
                  placeholder="Overrides the list if filled"
                />
              </Field>
            </div>
          )}
        </form>

        {/* Recent User Execution Receipts */}
        {state && state.recentLogs.length > 0 && (
          <div className="stack" style={{ gap: 6 }}>
            <div className="strong" style={{ fontSize: 13.5 }}>Recent AI activity</div>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Feature</th>
                    <th>Type</th>
                    <th>Provider and model</th>
                    <th>Switches</th>
                    <th>Time</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {state.recentLogs.slice(0, 6).map((log) => (
                    <tr key={log.id}>
                      <td>{log.feature}</td>
                      <td>{log.taskType}</td>
                      <td>
                        <strong>{log.actualProvider || "—"}</strong> {log.actualModel || ""}
                      </td>
                      <td>{log.fallbackHops}</td>
                      <td>{log.latencyMs}ms</td>
                      <td>
                        <Badge tone={log.status === "success" ? "ok" : "bad"}>{log.status}</Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}
