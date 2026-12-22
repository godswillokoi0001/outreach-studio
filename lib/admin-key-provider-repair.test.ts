import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  getProviderMeta,
  inferNamedGatewayProvider,
  repairCustomAdminKeyRecord,
  resolveGatewayKeyInput,
  type AdminAiKeyRecord,
  type GatewayProviderId,
} from "./llm/types";

const AUTO = getProviderMeta("custom").defaultModels;

function customKey(label: string, baseUrl: string | null = null): AdminAiKeyRecord {
  const now = new Date().toISOString();
  return {
    id: "admkey_test", provider: "custom", label, encryptedKey: "x", maskedKey: "••••",
    accountId: null, baseUrl, enabled: true, models: AUTO,
    rpmLimit: 60, rpdLimit: 5000, healthStatus: "invalid",
    cooldownUntil: now, cooldownStep: 3, lastError: "model auto not found",
    lastCheckedAt: now, createdAt: now, updatedAt: now,
  };
}

test("named providers are inferred from label or base URL", () => {
  assert.equal(inferNamedGatewayProvider({ label: "SambaNova godswillokoi0003 2026-12-22" }), "sambanova");
  assert.equal(inferNamedGatewayProvider({ label: "Cohere trial key" }), "cohere");
  assert.equal(inferNamedGatewayProvider({ label: "Mistral Experiment" }), "mistral");
  assert.equal(inferNamedGatewayProvider({ label: "DeepInfra signup" }), "deepinfra");
  assert.equal(inferNamedGatewayProvider({ label: "key", baseUrl: "https://api.cohere.ai/compatibility/v1" }), "cohere");
  assert.equal(inferNamedGatewayProvider({ label: "My LiteLLM proxy", baseUrl: "https://proxy.example.com/v1" }), null);
});

test("Custom/auto keys relabel to named provider with its defaults", () => {
  const cases: [string, GatewayProviderId][] = [
    ["SambaNova godswillokoi0003", "sambanova"],
    ["Cohere godswillokoi0003", "cohere"],
    ["Mistral godswillokoi0003", "mistral"],
    ["DeepInfra godswillokoi0003", "deepinfra"],
  ];
  for (const [label, provider] of cases) {
    const repaired = repairCustomAdminKeyRecord(customKey(label));
    const meta = getProviderMeta(provider);
    assert.equal(repaired.provider, provider, label);
    assert.equal(repaired.baseUrl, meta.baseUrl, label);
    assert.deepEqual(repaired.models, meta.defaultModels, label);
    assert.equal(repaired.rpmLimit, meta.defaultRpmLimit, label);
    assert.equal(repaired.rpdLimit, meta.defaultRpdLimit, label);
    assert.equal(repaired.healthStatus, "healthy", label);
    assert.equal(repaired.lastError, null, label);
  }
  // Base URL alone is enough, even with a generic label.
  const byUrl = repairCustomAdminKeyRecord(customKey("Pool key", "https://api.mistral.ai/openai/v1"));
  assert.equal(byUrl.provider, "mistral");
});

test("deliberate custom endpoints are never rewritten", () => {
  const real = { ...customKey("Mistral via my proxy", "https://proxy.example.com/v1"),
    models: [{ id: "mistral-small-latest", displayName: "x", enabled: true,
      seats: ["balanced" as const], capabilities: { json: true, tools: false, vision: false, reasoning: false } }] };
  assert.equal(repairCustomAdminKeyRecord(real).provider, "custom");
  const unknown = customKey("LiteLLM home server", "https://proxy.example.com/v1");
  assert.equal(repairCustomAdminKeyRecord(unknown).provider, "custom");
});

test("already-named Mistral/auto repairs to Mistral defaults, preserving pause", () => {
  const mistral = {
    ...customKey("Mistral godswillokoi0003@gmail.com 2026-12-22"),
    provider: "mistral" as const,
    enabled: false,
    healthStatus: "billing_blocked" as const,
    lastError: "subscription needed",
  };
  const repaired = repairCustomAdminKeyRecord(mistral);
  const meta = getProviderMeta("mistral");
  assert.equal(repaired.provider, "mistral");
  assert.equal(repaired.baseUrl, meta.baseUrl);
  assert.deepEqual(repaired.models, meta.defaultModels);
  assert.deepEqual(repaired.models.map((m) => m.id), [
    "mistral-small-latest", "mistral-large-latest", "codestral-latest",
  ]);
  assert.equal(repaired.rpmLimit, meta.defaultRpmLimit);
  assert.equal(repaired.rpdLimit, meta.defaultRpdLimit);
  assert.equal(repaired.enabled, false);
  assert.equal(repaired.healthStatus, "billing_blocked");
  assert.equal(repaired.lastError, "subscription needed");
  // Idempotent once repaired.
  assert.equal(repairCustomAdminKeyRecord(repaired), repaired);
});

test("add-key resolution can never save named keys as Custom/auto", () => {
  const stale = resolveGatewayKeyInput({
    provider: "custom", label: "SambaNova godswillokoi0003",
    baseUrl: "", models: AUTO, rpmLimit: 60, rpdLimit: 5000,
  });
  assert.equal(stale.provider, "sambanova");
  assert.equal(stale.baseUrl, getProviderMeta("sambanova").baseUrl);
  assert.deepEqual(stale.models, getProviderMeta("sambanova").defaultModels);
  assert.equal(stale.rpdLimit, 60);

  const namedStaleDefaults = resolveGatewayKeyInput({
    provider: "cohere", label: "Cohere", baseUrl: "", models: AUTO,
    rpmLimit: 60, rpdLimit: 5000,
  });
  assert.equal(namedStaleDefaults.provider, "cohere");
  assert.equal(namedStaleDefaults.baseUrl, getProviderMeta("cohere").baseUrl);
  assert.deepEqual(namedStaleDefaults.models, getProviderMeta("cohere").defaultModels);
  assert.equal(namedStaleDefaults.rpdLimit, 33);

  const mistralAuto = resolveGatewayKeyInput({
    provider: "mistral", label: "Mistral godswillokoi0003",
    baseUrl: "", models: AUTO, rpmLimit: 60, rpdLimit: 5000,
  });
  assert.equal(mistralAuto.provider, "mistral");
  assert.equal(mistralAuto.baseUrl, getProviderMeta("mistral").baseUrl);
  assert.deepEqual(mistralAuto.models, getProviderMeta("mistral").defaultModels);

  const genuineCustom = resolveGatewayKeyInput({
    provider: "custom", label: "LiteLLM", baseUrl: "https://proxy.example.com/v1",
    models: AUTO, rpmLimit: 60, rpdLimit: 5000,
  });
  assert.equal(genuineCustom.provider, "custom");
  assert.equal(genuineCustom.baseUrl, "https://proxy.example.com/v1");
});

test("dialog, route, store and migration all carry the fix", () => {
  const admin = readFileSync(new URL("../components/admin/AdminProvidersTab.tsx", import.meta.url), "utf8");
  assert.match(admin, /applyProviderDefaults/);
  assert.match(admin, /onChange=\{\(e\) => applyProviderDefaults/);
  assert.match(admin, /inferNamedGatewayProvider\(\{ label: value \}\)/);
  assert.match(admin, /effectiveAddModels\(\)/);
  const route = readFileSync(new URL("../app/api/admin/gateway/route.ts", import.meta.url), "utf8");
  assert.match(route, /resolveGatewayKeyInput/);
  assert.match(route, /resolvedUpdate/);
  const store = readFileSync(new URL("./llm/store.ts", import.meta.url), "utf8");
  assert.match(store, /repairCustomAdminKeyRecord/);
  assert.match(store, /isAutoOnlyModels\(storedModels\)/);
  assert.match(store, /repairCustomAdminKeyRecord\(rec\)/);
  const migration = readFileSync(
    new URL("../supabase/migrations/20270213000000_relabel_custom_ai_keys.sql", import.meta.url), "utf8");
  for (const id of ["sambanova", "cohere", "mistral", "deepinfra"]) assert.match(migration, new RegExp(id));
  assert.match(migration, /provider = 'custom'/);
  const mistralMigration = readFileSync(
    new URL("../supabase/migrations/20270214000000_mistral_auto_models_defaults.sql", import.meta.url), "utf8");
  assert.match(mistralMigration, /provider = 'mistral'/);
  assert.match(mistralMigration, /mistral-small-latest/);
  assert.doesNotMatch(mistralMigration, /health_status\s*=/);
  assert.doesNotMatch(mistralMigration, /enabled\s*=/);
});
