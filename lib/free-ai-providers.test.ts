import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { getProvider, guessProviderId } from "./ai/registry";
import { aiProviderDisplayName } from "./ai-provider-notice";
import { dispatchProviderCall, fetchProviderCatalogModels } from "./llm/providers";
import { autoModelTier, rankPoolCandidates } from "./llm/router";
import {
  getProviderMeta,
  guessGatewayProvider,
  normalizeGatewayProviderId,
  PROVIDER_CATALOG,
  type AdminAiKeyRecord,
  type GatewayProviderId,
} from "./llm/types";

const NEW_PROVIDERS: GatewayProviderId[] = [
  "sambanova", "mistral", "cohere", "huggingface", "together", "fireworks", "deepinfra",
];

test("new free/trial providers are first-class admin catalog entries", () => {
  for (const id of NEW_PROVIDERS) {
    const meta = getProviderMeta(id);
    assert.equal(meta.id, id);
    assert.equal(meta.style, "openai_compat");
    assert.match(meta.baseUrl, /^https:\/\//);
    assert.match(meta.docsUrl, /^https:\/\//, `${id} needs a get-key link`);
    assert.ok(meta.defaultModels.length >= 3, `${id} needs default models`);
    assert.equal(meta.requiresCard, false, `${id} must not require a card to start`);
    assert.ok(meta.freeTierNote, `${id} needs an honest free/trial badge`);
    assert.ok(PROVIDER_CATALOG.some((p) => p.id === id));
    assert.notEqual(aiProviderDisplayName(id), id, `${id} needs a display label`);
    for (const model of meta.defaultModels) {
      assert.notEqual(autoModelTier(id, model.id), null, `${id}/${model.id} must auto-route`);
    }
  }
  assert.equal(getProviderMeta("cohere").defaultRpdLimit, 33, "preserve Cohere 1,000/month trial");
  assert.equal(normalizeGatewayProviderId("mistral").provider, "mistral");
  assert.equal(normalizeGatewayProviderId("together").provider, "together");
  assert.equal(normalizeGatewayProviderId("fireworks").provider, "fireworks");
  assert.equal(normalizeGatewayProviderId("hf").provider, "huggingface");
  assert.equal(guessGatewayProvider("hf_test"), "huggingface");
  assert.equal(guessGatewayProvider("fw_test"), "fireworks");
  assert.equal(getProvider("sambanova")?.defaultModel, "gpt-oss-120b");
  assert.equal(getProvider("cohere")?.baseUrl, "https://api.cohere.ai/compatibility/v1");
  assert.equal(guessProviderId("hf_test"), "huggingface");
  const admin = readFileSync(new URL("../components/admin/AdminProvidersTab.tsx", import.meta.url), "utf8");
  assert.match(admin, /missingLlmProviders\.map/);
  assert.match(admin, /meta\.freeTierNote/);
  assert.match(admin, /selectedProviderMeta\.docsUrl/);
});

function keyFor(provider: GatewayProviderId): AdminAiKeyRecord {
  const meta = getProviderMeta(provider);
  const now = new Date().toISOString();
  return {
    id: `adm_${provider}`, provider, label: meta.label, encryptedKey: "x", maskedKey: "••••",
    accountId: null, baseUrl: null, enabled: true, models: meta.defaultModels,
    rpmLimit: meta.defaultRpmLimit, rpdLimit: meta.defaultRpdLimit, healthStatus: "healthy",
    cooldownUntil: null, cooldownStep: 0, lastError: null, lastCheckedAt: now, createdAt: now, updatedAt: now,
  };
}

test("new providers rank in the gateway pool for failover", () => {
  const ranked = rankPoolCandidates({
    keys: NEW_PROVIDERS.map(keyFor),
    settings: { id: "default", masterMode: "auto", strategy: "balanced", fallbackChain: [], updatedAt: new Date().toISOString() },
    taskType: "balanced", estimatedTokens: 3000, feature: "compose",
  });
  assert.deepEqual(new Set(ranked.map((r) => r.key.provider)), new Set(NEW_PROVIDERS));
});

test("dispatch uses each provider OpenAI-compatible chat endpoint", async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  try {
    for (const provider of NEW_PROVIDERS) {
      const meta = getProviderMeta(provider);
      const out = await dispatchProviderCall({
        cfg: { provider, model: meta.defaultModels[0].id, apiKey: "test-key" },
        messages: [{ role: "user", content: "ping" }], responseFormat: "text",
      });
      assert.equal(out.text, "OK");
      assert.equal(urls.at(-1), `${meta.baseUrl}/chat/completions`);
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("model discovery handles Together bare arrays and DeepInfra models host", async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    urls.push(String(url));
    const body = String(url).includes("together")
      ? [{ id: "meta-llama/Llama-3.3-70B-Instruct-Turbo" }]
      : { data: [{ id: "openai/gpt-oss-120b" }] };
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    assert.equal((await fetchProviderCatalogModels({ provider: "together", apiKey: "k" }))[0].id,
      "meta-llama/Llama-3.3-70B-Instruct-Turbo");
    assert.equal((await fetchProviderCatalogModels({ provider: "deepinfra", apiKey: "k" }))[0].id,
      "openai/gpt-oss-120b");
    assert.deepEqual(urls, [
      "https://api.together.xyz/v1/models",
      "https://api.deepinfra.com/v1/models",
    ]);
  } finally { globalThis.fetch = originalFetch; }
});
