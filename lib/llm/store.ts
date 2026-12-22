import { decryptSecret, encryptSecret, maskSecret } from "../key-vault";
import { supabaseServer } from "../supabase-server";
import {
  ALL_SEARCH_PROVIDER_IDS,
  getProviderMeta,
  getSearchProviderMeta,
  isSearchProviderId,
  normalizeSearchProviderId,
  isAutoOnlyModels,
  normalizeGatewayProviderId,
  repairCustomAdminKeyRecord,
  type AdminAiKeyPublic,
  type AdminAiKeyRecord,
  type AdminAiSettings,
  type AdminSearchKeyPublic,
  type AiExecutionLogRecord,
  type GatewayModelConfig,
  type GatewayProviderId,
  type KeyHealthStatus,
  type RoutingStrategy,
  type SearchProviderId,
  type UserAiKeyPublic,
  type UserAiKeyRecord,
  type UserAiSettings,
} from "./types";

const PLATFORM_LLM_OWNER = "__platform_llm__";
const DOC_ADMIN_SETTINGS = "system_llm_admin_settings";
const DOC_ADMIN_KEYS = "system_llm_admin_keys";
const DOC_EXEC_LOGS = "system_llm_exec_logs";
const DOC_ADMIN_DELETED_KEYS = "system_llm_admin_deleted_keys";
const DOC_ADMIN_KEYS_INITIALIZED = "system_llm_admin_keys_initialized";

const BOOTSTRAP_KEY_ID_PREFIXES = ["admkey_env_", "admkey_legacy_"];
const deletedAdminKeyIdsMemory = new Set<string>();

const CACHE_TTL_MS = 15_000;

export interface DecryptedAdminSearchKey extends AdminSearchKeyPublic {
  apiKey: string;
}

let adminSettingsCache: { value: AdminAiSettings; exp: number } | null = null;
let adminKeysCache: { value: AdminAiKeyRecord[]; exp: number } | null = null;
let adminSearchKeysCache: { value: DecryptedAdminSearchKey[]; exp: number } | null = null;
const userSettingsCache = new Map<string, { value: UserAiSettings; exp: number }>();
const userKeysCache = new Map<string, { value: UserAiKeyRecord[]; exp: number }>();

/**
 * Owners whose legacy BYOK document is currently being migrated. Without this
 * guard the migration called saveUserAiSettings(), which called
 * getUserAiSettings() again, which restarted the migration forever and made
 * every AI request hang until the platform killed it at 60 seconds.
 */
const legacyMigrationInFlight = new Set<string>();

function describeUnknownError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === "string" && rec.message) return rec.message;
    try {
      return JSON.stringify(err);
    } catch {
      return "Unknown error";
    }
  }
  return String(err);
}

export function invalidateAdminAiCaches(): void {
  adminSettingsCache = null;
  adminKeysCache = null;
  adminSearchKeysCache = null;
}

export function invalidateUserAiCaches(ownerId: string): void {
  userSettingsCache.delete(ownerId);
  userKeysCache.delete(ownerId);
}

/** Deterministic cache seeding for isolated unit/integration tests without remote DB I/O. */
export function seedGatewayCachesForTests(input: {
  adminSettings?: AdminAiSettings;
  adminKeys?: AdminAiKeyRecord[];
  searchKeys?: DecryptedAdminSearchKey[];
  userSettings?: Record<string, UserAiSettings>;
  userKeys?: Record<string, UserAiKeyRecord[]>;
}): void {
  const exp = Date.now() + 60_000;
  if (input.adminSettings) adminSettingsCache = { value: input.adminSettings, exp };
  if (input.adminKeys) adminKeysCache = { value: input.adminKeys, exp };
  if (input.searchKeys) adminSearchKeysCache = { value: input.searchKeys, exp };
  if (input.userSettings) {
    for (const [ownerId, val] of Object.entries(input.userSettings)) {
      userSettingsCache.set(ownerId, { value: val, exp });
    }
  }
  if (input.userKeys) {
    for (const [ownerId, val] of Object.entries(input.userKeys)) {
      userKeysCache.set(ownerId, { value: val, exp });
    }
  }
}

export function resetGatewayCachesForTests(): void {
  adminSettingsCache = null;
  adminKeysCache = null;
  adminSearchKeysCache = null;
  userSettingsCache.clear();
  userKeysCache.clear();
}

// ---------------------------------------------------------------------------
// Knowledge Fallback Helpers (used cleanly if SQL migration is pending)
// ---------------------------------------------------------------------------

async function readKnowledgeDoc<T>(ownerId: string, id: string): Promise<T | null> {
  if (!supabaseServer) return null;
  const { data } = await supabaseServer
    .from("knowledge")
    .select("content")
    .eq("id", id)
    .eq("owner_id", ownerId)
    .maybeSingle();
  const raw = (data as { content?: string } | null)?.content;
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function writeKnowledgeDoc(
  ownerId: string,
  id: string,
  category: string,
  title: string,
  payload: unknown,
): Promise<void> {
  if (!supabaseServer) return;
  await supabaseServer.from("knowledge").upsert(
    {
      id,
      owner_id: ownerId,
      category,
      title,
      content: JSON.stringify(payload),
      sort: 999,
      is_master: false,
      updated_at: new Date().toISOString(),
    } as never,
    { onConflict: "id" },
  );
}

// ---------------------------------------------------------------------------
// Admin AI Settings
// ---------------------------------------------------------------------------

const DEFAULT_ADMIN_SETTINGS: AdminAiSettings = {
  id: "default",
  masterMode: "auto",
  strategy: "balanced",
  fallbackChain: [],
  updatedAt: new Date().toISOString(),
};

export async function getAdminAiSettings(): Promise<AdminAiSettings> {
  if (adminSettingsCache && Date.now() < adminSettingsCache.exp) {
    return adminSettingsCache.value;
  }
  if (!supabaseServer) return { ...DEFAULT_ADMIN_SETTINGS };

  const { data, error } = await supabaseServer
    .from("admin_ai_settings")
    .select("*")
    .eq("id", "default")
    .maybeSingle();

  let resolved: AdminAiSettings | null = null;
  if (!error && data) {
    const r = data as Record<string, unknown>;
    resolved = {
      id: "default",
      masterMode: r.master_mode === "manual" ? "manual" : "auto",
      strategy: (["balanced", "smartest", "fastest", "reliable"].includes(String(r.strategy))
        ? String(r.strategy)
        : "balanced") as RoutingStrategy,
      fallbackChain: Array.isArray(r.fallback_chain_json)
        ? (r.fallback_chain_json as { provider: GatewayProviderId; model: string }[])
        : [],
      updatedAt: String(r.updated_at ?? new Date().toISOString()),
    };
  } else {
    resolved = await readKnowledgeDoc<AdminAiSettings>(PLATFORM_LLM_OWNER, DOC_ADMIN_SETTINGS);
  }

  const finalVal = resolved ?? { ...DEFAULT_ADMIN_SETTINGS };
  adminSettingsCache = { value: finalVal, exp: Date.now() + CACHE_TTL_MS };
  return finalVal;
}

export async function saveAdminAiSettings(
  next: Partial<Pick<AdminAiSettings, "masterMode" | "strategy" | "fallbackChain">>,
): Promise<AdminAiSettings> {
  const current = await getAdminAiSettings();
  const merged: AdminAiSettings = {
    id: "default",
    masterMode: next.masterMode ?? current.masterMode,
    strategy: next.strategy ?? current.strategy,
    fallbackChain: next.fallbackChain ?? current.fallbackChain,
    updatedAt: new Date().toISOString(),
  };

  if (supabaseServer) {
    const { error } = await supabaseServer.from("admin_ai_settings").upsert(
      {
        id: "default",
        master_mode: merged.masterMode,
        strategy: merged.strategy,
        fallback_chain_json: merged.fallbackChain,
        updated_at: merged.updatedAt,
      } as never,
      { onConflict: "id" },
    );
    if (error) {
      await writeKnowledgeDoc(
        PLATFORM_LLM_OWNER,
        DOC_ADMIN_SETTINGS,
        "system_llm_gateway",
        "Admin AI Gateway Settings",
        merged,
      );
    }
  }
  invalidateAdminAiCaches();
  return merged;
}

// ---------------------------------------------------------------------------
// Admin AI Pooled Keys (with Legacy & Env Auto-Bootstrap)
// ---------------------------------------------------------------------------

function mapSqlAdminKeyRow(r: Record<string, unknown>): AdminAiKeyRecord {
  const { provider, impliedBaseUrl } = normalizeGatewayProviderId(r.provider);
  const meta = getProviderMeta(provider);
  const models = Array.isArray(r.models_json) && r.models_json.length > 0
    ? (r.models_json as GatewayModelConfig[])
    : meta.defaultModels;

  return repairCustomAdminKeyRecord({
    id: String(r.id ?? ""),
    provider,
    label: String(r.label ?? meta.label),
    encryptedKey: String(r.encrypted_key ?? ""),
    maskedKey: String(r.masked_key ?? ""),
    accountId: r.account_id ? String(r.account_id) : null,
    baseUrl: r.base_url ? String(r.base_url) : impliedBaseUrl ?? null,
    enabled: r.enabled !== false,
    models,
    rpmLimit: Number(r.rpm_limit ?? meta.defaultRpmLimit),
    rpdLimit: Number(r.rpd_limit ?? meta.defaultRpdLimit),
    healthStatus: (({
      healthy: "healthy",
      degraded: "degraded",
      rate_limited: "rate_limited",
      cooldown: "cooldown",
      cooling_down: "cooldown",
      quota_exhausted: "quota_exhausted",
      exhausted: "quota_exhausted",
      billing_blocked: "billing_blocked",
      invalid: "invalid",
    } as Record<string, KeyHealthStatus>)[String(r.health_status)] ?? "healthy") as KeyHealthStatus,
    cooldownUntil: r.cooldown_until ? String(r.cooldown_until) : null,
    cooldownStep: Number(r.cooldown_step ?? 0),
    lastError: r.last_error ? String(r.last_error) : null,
    lastCheckedAt: r.last_checked_at ? String(r.last_checked_at) : null,
    createdAt: String(r.created_at ?? new Date().toISOString()),
    updatedAt: String(r.updated_at ?? new Date().toISOString()),
  });
}

async function readDeletedAdminKeyIds(): Promise<Set<string>> {
  const stored = await readKnowledgeDoc<{ ids?: string[] } | string[]>(
    PLATFORM_LLM_OWNER,
    DOC_ADMIN_DELETED_KEYS,
  );
  const ids = Array.isArray(stored) ? stored : Array.isArray(stored?.ids) ? stored.ids : [];
  const result = new Set(deletedAdminKeyIdsMemory);
  for (const x of ids) {
    if (typeof x === "string" && x) result.add(x);
  }
  return result;
}

async function isAdminKeysInitialized(): Promise<boolean> {
  const doc = await readKnowledgeDoc<{ initialized?: boolean }>(
    PLATFORM_LLM_OWNER,
    DOC_ADMIN_KEYS_INITIALIZED,
  );
  return Boolean(doc?.initialized);
}

async function markAdminKeysInitialized(): Promise<void> {
  await writeKnowledgeDoc(
    PLATFORM_LLM_OWNER,
    DOC_ADMIN_KEYS_INITIALIZED,
    "system_llm_gateway",
    "Admin AI Gateway Pool Initialized",
    { initialized: true },
  );
}

async function rememberDeletedAdminKeyId(id: string): Promise<void> {
  const ids = await readDeletedAdminKeyIds();
  ids.add(id);
  await writeKnowledgeDoc(
    PLATFORM_LLM_OWNER,
    DOC_ADMIN_DELETED_KEYS,
    "system_llm_gateway",
    "Deleted Admin Gateway Keys",
    { ids: [...ids] },
  );
}

async function readLegacyPlatformKeys(): Promise<AdminAiKeyRecord[]> {
  if (!supabaseServer) return [];
  const legacy = await readKnowledgeDoc<{
    providers?: {
      id?: string;
      label?: string;
      enabled?: boolean;
      encryptedKey?: string;
      maskedKey?: string;
      baseUrl?: string;
      models?: { id: string; displayName?: string; enabled?: boolean }[];
    }[];
  }>("__platform__", "system_platform_policy");

  const out: AdminAiKeyRecord[] = [];
  const now = new Date().toISOString();
  for (const p of legacy?.providers ?? []) {
    if (!p?.encryptedKey) continue;
    const { provider, impliedBaseUrl } = normalizeGatewayProviderId(p.id);
    const meta = getProviderMeta(provider);
    const mappedModels: GatewayModelConfig[] =
      Array.isArray(p.models) && p.models.length > 0
        ? p.models.map((m) => ({
            id: m.id,
            displayName: m.displayName || m.id,
            enabled: m.enabled !== false,
            seats: ["smart", "balanced", "fast"],
            capabilities: { json: true, tools: true, vision: provider === "google", reasoning: false, grounding: provider === "google" },
          }))
        : meta.defaultModels;

    out.push({
      id: `admkey_legacy_${p.id}`,
      provider,
      label: p.label || `${meta.label} (Migrated)`,
      encryptedKey: p.encryptedKey,
      maskedKey: p.maskedKey || "••••",
      baseUrl: p.baseUrl || impliedBaseUrl || meta.baseUrl || null,
      enabled: p.enabled !== false,
      models: mappedModels,
      rpmLimit: meta.defaultRpmLimit,
      rpdLimit: meta.defaultRpdLimit,
      healthStatus: "healthy",
      cooldownUntil: null,
      cooldownStep: 0,
      lastError: null,
      lastCheckedAt: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  // Env bootstrap if still no keys present
  if (out.length === 0 && process.env.GEMINI_API_KEY?.trim()) {
    const rawKey = process.env.GEMINI_API_KEY.trim();
    const meta = getProviderMeta("google");
    out.push({
      id: "admkey_env_google",
      provider: "google",
      label: "Google AI Studio (Host Env)",
      encryptedKey: encryptSecret(rawKey),
      maskedKey: maskSecret(rawKey),
      baseUrl: meta.baseUrl,
      enabled: true,
      models: meta.defaultModels,
      rpmLimit: meta.defaultRpmLimit,
      rpdLimit: meta.defaultRpdLimit,
      healthStatus: "healthy",
      cooldownUntil: null,
      cooldownStep: 0,
      lastError: null,
      lastCheckedAt: null,
      createdAt: now,
      updatedAt: now,
    });
  }
  return out;
}

export async function listAdminAiKeys(): Promise<AdminAiKeyRecord[]> {
  if (adminKeysCache && Date.now() < adminKeysCache.exp) {
    return adminKeysCache.value;
  }
  if (!supabaseServer) {
    const rawKey = process.env.GEMINI_API_KEY?.trim();
    if (!rawKey) return [];
    const meta = getProviderMeta("google");
    const now = new Date().toISOString();
    return [
      {
        id: "admkey_env_google",
        provider: "google",
        label: "Google AI Studio (Host Env)",
        encryptedKey: encryptSecret(rawKey),
        maskedKey: maskSecret(rawKey),
        baseUrl: meta.baseUrl,
        enabled: true,
        models: meta.defaultModels,
        rpmLimit: meta.defaultRpmLimit,
        rpdLimit: meta.defaultRpdLimit,
        healthStatus: "healthy",
        cooldownUntil: null,
        cooldownStep: 0,
        lastError: null,
        lastCheckedAt: null,
        createdAt: now,
        updatedAt: now,
      },
    ];
  }

  const { data, error } = await supabaseServer
    .from("admin_ai_keys")
    .select("*")
    .order("created_at", { ascending: true });

  let list: AdminAiKeyRecord[] = [];
  if (!error && Array.isArray(data)) {
    list = data
      .filter((row) => !isSearchProviderId((row as Record<string, unknown>).provider))
      .map((row) => mapSqlAdminKeyRow(row as Record<string, unknown>));
  } else {
    const rawDoc = (await readKnowledgeDoc<AdminAiKeyRecord[]>(PLATFORM_LLM_OWNER, DOC_ADMIN_KEYS)) ?? [];
    list = rawDoc
      .filter((row) => !isSearchProviderId((row as unknown as { provider?: string }).provider))
      .map((row) => repairCustomAdminKeyRecord(row));
  }

  // Persist Custom/auto -> named-provider repairs (including an already
  // named provider such as Mistral still carrying auto models) so stored
  // rows match what the gateway routes on. Idempotent once repaired.
  if (!error && Array.isArray(data)) {
    const storedById = new Map(
      data.map((row) => [String((row as Record<string, unknown>).id ?? ""), row as Record<string, unknown>]),
    );
    for (const rec of list) {
      const stored = storedById.get(rec.id);
      if (!stored) continue;
      const storedModels = Array.isArray(stored.models_json)
        ? (stored.models_json as GatewayModelConfig[])
        : null;
      const repaired =
        stored.provider !== rec.provider ||
        (isAutoOnlyModels(storedModels) && !isAutoOnlyModels(rec.models)) ||
        JSON.stringify(storedModels ?? []) !== JSON.stringify(rec.models) ||
        String(stored.health_status ?? "") !== rec.healthStatus ||
        (stored.cooldown_until ?? null) !== (rec.cooldownUntil ?? null) ||
        Number(stored.cooldown_step ?? 0) !== rec.cooldownStep ||
        (stored.base_url ?? null) !== (rec.baseUrl ?? null) ||
        Number(stored.rpm_limit) !== rec.rpmLimit ||
        Number(stored.rpd_limit) !== rec.rpdLimit;
      if (repaired) await upsertAdminAiKeyRaw(rec, true);
    }
  }

  // Deleting an auto-generated key must stick even if an older deployment or a
  // concurrent request re-inserted it from the legacy/env bootstrap.
  if (list.some((k) => BOOTSTRAP_KEY_ID_PREFIXES.some((p) => k.id.startsWith(p)))) {
    const deletedIds = await readDeletedAdminKeyIds();
    if (deletedIds.size > 0) {
      const resurrected = list.filter((k) => deletedIds.has(k.id));
      list = list.filter((k) => !deletedIds.has(k.id));
      if (resurrected.length > 0 && !error) {
        await supabaseServer
          .from("admin_ai_keys")
          .delete()
          .in("id", resurrected.map((k) => k.id));
      }
    }
  }

  if (list.length === 0) {
    const deletedIds = await readDeletedAdminKeyIds();
    // One-time bootstrap only: once the pool has been initialized, an empty
    // pool means the admin removed every key, so nothing is re-imported.
    if (!(await isAdminKeysInitialized())) {
      list = (await readLegacyPlatformKeys()).filter((k) => !deletedIds.has(k.id));
      for (const k of list) {
        await upsertAdminAiKeyRaw(k, !error);
      }
      await markAdminKeysInitialized();
    }
  }

  adminKeysCache = { value: list, exp: Date.now() + CACHE_TTL_MS };
  return list;
}

async function upsertAdminAiKeyRaw(rec: AdminAiKeyRecord, useSql?: boolean): Promise<void> {
  if (!supabaseServer) return;
  if (useSql !== false) {
    const { error } = await supabaseServer.from("admin_ai_keys").upsert(
      {
        id: rec.id,
        provider: rec.provider,
        label: rec.label,
        encrypted_key: rec.encryptedKey,
        masked_key: rec.maskedKey,
        account_id: rec.accountId ?? null,
        base_url: rec.baseUrl ?? null,
        enabled: rec.enabled,
        models_json: rec.models,
        rpm_limit: rec.rpmLimit,
        rpd_limit: rec.rpdLimit,
        health_status: rec.healthStatus,
        cooldown_until: rec.cooldownUntil ?? null,
        cooldown_step: rec.cooldownStep,
        last_error: rec.lastError ?? null,
        last_checked_at: rec.lastCheckedAt ?? null,
        created_at: rec.createdAt,
        updated_at: rec.updatedAt,
      } as never,
      { onConflict: "id" },
    );
    if (!error) return;
  }

  const existing = (await readKnowledgeDoc<AdminAiKeyRecord[]>(PLATFORM_LLM_OWNER, DOC_ADMIN_KEYS)) ?? [];
  const next = existing.some((x) => x.id === rec.id)
    ? existing.map((x) => (x.id === rec.id ? rec : x))
    : [...existing, rec];
  await writeKnowledgeDoc(
    PLATFORM_LLM_OWNER,
    DOC_ADMIN_KEYS,
    "system_llm_gateway",
    "Admin AI Gateway Pooled Keys",
    next,
  );
}

export async function saveAdminAiKey(rec: AdminAiKeyRecord): Promise<AdminAiKeyRecord> {
  // Server-side guard: a named provider can never be saved with auto models.
  const next = { ...repairCustomAdminKeyRecord(rec), updatedAt: new Date().toISOString() };
  await upsertAdminAiKeyRaw(next);
  invalidateAdminAiCaches();
  return next;
}

/**
 * Permanently disable one model on one pooled key after the provider said it
 * was retired (404/410). Written to admin_ai_keys so a dead catalog entry is
 * never routed to again, even after a process restart.
 */
export async function quarantineAdminKeyModel(keyId: string, modelId: string): Promise<void> {
  const keys = await listAdminAiKeys();
  const key = keys.find((k) => k.id === keyId);
  if (!key) return;
  if (!key.models.some((m) => m.id === modelId && m.enabled)) return;
  const nextModels = key.models.map((m) =>
    m.id === modelId ? { ...m, enabled: false } : m,
  );
  await saveAdminAiKey({
    ...key,
    models: nextModels,
    lastError: `Model "${modelId}" was retired by ${key.provider} and has been disabled automatically.`.slice(
      0,
      260,
    ),
  });
}

export async function deleteAdminAiKey(id: string): Promise<void> {
  deletedAdminKeyIdsMemory.add(id);
  await markAdminKeysInitialized();
  await rememberDeletedAdminKeyId(id);

  const existing = (await readKnowledgeDoc<AdminAiKeyRecord[]>(PLATFORM_LLM_OWNER, DOC_ADMIN_KEYS)) ?? [];
  if (existing.some((x) => x.id === id)) {
    await writeKnowledgeDoc(
      PLATFORM_LLM_OWNER,
      DOC_ADMIN_KEYS,
      "system_llm_gateway",
      "Admin AI Gateway Pooled Keys",
      existing.filter((x) => x.id !== id),
    );
  }

  invalidateAdminAiCaches();
  if (!supabaseServer) return;

  const { error } = await supabaseServer.from("admin_ai_keys").delete().eq("id", id);
  if (error) {
    throw new Error(`Pooled key could not be deleted: ${error.message}`);
  }

  // Never report success when the row survived the delete.
  const { data: still } = await supabaseServer
    .from("admin_ai_keys")
    .select("id")
    .eq("id", id)
    .maybeSingle();
  if (still) {
    throw new Error("Pooled key could not be deleted. Please try again.");
  }
}

export async function persistAdminKeyHealth(
  id: string,
  patch: {
    healthStatus: KeyHealthStatus;
    cooldownUntil: string | null;
    cooldownStep: number;
    lastError: string | null;
  },
): Promise<void> {
  if (!supabaseServer) return;
  const nowIso = new Date().toISOString();
  const { error } = await supabaseServer
    .from("admin_ai_keys")
    .update({
      health_status: patch.healthStatus,
      cooldown_until: patch.cooldownUntil,
      cooldown_step: patch.cooldownStep,
      last_error: patch.lastError ? patch.lastError.slice(0, 300) : null,
      last_checked_at: nowIso,
      updated_at: nowIso,
    } as never)
    .eq("id", id);

  if (error) {
    const existing = (await readKnowledgeDoc<AdminAiKeyRecord[]>(PLATFORM_LLM_OWNER, DOC_ADMIN_KEYS)) ?? [];
    const next = existing.map((k) =>
      k.id === id
        ? {
            ...k,
            healthStatus: patch.healthStatus,
            cooldownUntil: patch.cooldownUntil,
            cooldownStep: patch.cooldownStep,
            lastError: patch.lastError ? patch.lastError.slice(0, 300) : null,
            lastCheckedAt: nowIso,
            updatedAt: nowIso,
          }
        : k,
    );
    await writeKnowledgeDoc(
      PLATFORM_LLM_OWNER,
      DOC_ADMIN_KEYS,
      "system_llm_gateway",
      "Admin AI Gateway Pooled Keys",
      next,
    );
  }

  // Update in-memory cache immediately instead of discarding healthy entries unnecessarily
  if (adminKeysCache) {
    adminKeysCache = {
      ...adminKeysCache,
      value: adminKeysCache.value.map((k) =>
        k.id === id
          ? {
              ...k,
              healthStatus: patch.healthStatus,
              cooldownUntil: patch.cooldownUntil,
              cooldownStep: patch.cooldownStep,
              lastError: patch.lastError,
              lastCheckedAt: nowIso,
              updatedAt: nowIso,
            }
          : k,
      ),
    };
  }
}

export function toAdminAiKeyPublic(rec: AdminAiKeyRecord): AdminAiKeyPublic {
  const { encryptedKey, ...rest } = rec;
  return { ...rest, hasKey: Boolean(encryptedKey) };
}

// ---------------------------------------------------------------------------
// Admin Web Search Provider Keys (Tavily / Brave / Serper)
// ---------------------------------------------------------------------------

function readEnvSearchKeys(): DecryptedAdminSearchKey[] {
  const now = new Date().toISOString();
  const defs: { provider: SearchProviderId; envVar: string }[] = [
    { provider: "exa", envVar: "EXA_API_KEY" },
    { provider: "tavily", envVar: "TAVILY_API_KEY" },
    { provider: "firecrawl", envVar: "FIRECRAWL_API_KEY" },
    { provider: "serper", envVar: "SERPER_API_KEY" },
    { provider: "brave", envVar: "BRAVE_SEARCH_API_KEY" },
    { provider: "jina", envVar: "JINA_API_KEY" },
    { provider: "pagespeed", envVar: "PAGESPEED_API_KEY" },
    { provider: "bytemine", envVar: "BYTEMINE_API_KEY" },
    { provider: "apollo", envVar: "APOLLO_API_KEY" },
    { provider: "hunter", envVar: "HUNTER_API_KEY" },
    { provider: "cufinder", envVar: "CUFINDER_API_KEY" },
    { provider: "snov", envVar: "SNOV_CREDENTIALS" },
    { provider: "tomba", envVar: "TOMBA_CREDENTIALS" },
    { provider: "getprospect", envVar: "GETPROSPECT_API_KEY" },
    { provider: "cloudflare_browser", envVar: "CLOUDFLARE_BROWSER_CREDENTIALS" },
    { provider: "screenshotone", envVar: "SCREENSHOTONE_API_KEY" },
  ];
  const out: DecryptedAdminSearchKey[] = [];
  for (const d of defs) {
    const val = process.env[d.envVar]?.trim();
    if (!val) continue;
    const meta = getSearchProviderMeta(d.provider);
    out.push({
      id: `srch_env_${d.provider}`,
      provider: d.provider,
      label: `${meta.label} (Host Env)`,
      apiKey: val,
      maskedKey: maskSecret(val),
      enabled: true,
      healthStatus: "healthy",
      lastError: null,
      lastCheckedAt: null,
      createdAt: now,
      updatedAt: now,
    });
  }
  return out;
}

/**
 * Combines DB-backed and host-env search keys. A DB row always owns its
 * provider — including a paused (`enabled: false`) row — so an env var can
 * never resurrect a key the founder deliberately paused.
 */
export function mergeSearchKeySources(
  dbKeys: DecryptedAdminSearchKey[],
  envKeys: DecryptedAdminSearchKey[],
  knownProviders?: Iterable<string>,
): DecryptedAdminSearchKey[] {
  const configuredProviders = new Set(knownProviders ?? dbKeys.map((k) => k.provider));
  const out = dbKeys.filter((k) => k.enabled);
  for (const envKey of envKeys) {
    if (!configuredProviders.has(envKey.provider) && envKey.enabled) out.push(envKey);
  }
  return out;
}

/**
 * Search/audit keys live in `admin_ai_keys`, but a failed SQL write falls back
 * to a knowledge document. Reading only one source made a saved key invisible
 * ("Not Configured" right after saving), so both sources are merged by id.
 */
async function mergeSearchKeyRows(sqlRows: Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
  const docRows = (
    (await readKnowledgeDoc<Record<string, unknown>[]>(PLATFORM_LLM_OWNER, DOC_ADMIN_KEYS)) ?? []
  ).filter((r) => Boolean(normalizeSearchProviderId(r?.provider)));
  if (sqlRows.length === 0) return docRows;
  const seen = new Set(sqlRows.map((r) => String(r.id ?? "")));
  return [...sqlRows, ...docRows.filter((r) => !seen.has(String(r.id ?? "")))];
}

export async function listAdminSearchKeys(): Promise<DecryptedAdminSearchKey[]> {
  if (adminSearchKeysCache && Date.now() < adminSearchKeysCache.exp) {
    return adminSearchKeysCache.value.filter((k) => k.enabled);
  }

  const out: DecryptedAdminSearchKey[] = [];
  // Every provider that owns a DB row (paused or active) blocks env fallback.
  const configuredProviders = new Set<string>();
  if (supabaseServer) {
    const { data, error } = await supabaseServer
      .from("admin_ai_keys")
      .select("*")
      .in("provider", ALL_SEARCH_PROVIDER_IDS)
      .order("created_at", { ascending: true });

    const rows = await mergeSearchKeyRows(
      !error && Array.isArray(data) ? (data as Record<string, unknown>[]) : [],
    );

    for (const r of rows) {
      const provider = normalizeSearchProviderId(r.provider);
      if (!provider) continue;
      configuredProviders.add(provider);
      if (r.enabled === false) continue;
      const enc = String(r.encrypted_key ?? r.encryptedKey ?? "");
      if (!enc) continue;
      try {
        const apiKey = decryptSecret(enc);
        if (!apiKey) continue;
        const meta = getSearchProviderMeta(provider);
        out.push({
          id: String(r.id ?? ""),
          provider,
          label: String(r.label ?? meta.label),
          apiKey,
          maskedKey: String(r.masked_key ?? r.maskedKey ?? maskSecret(apiKey)),
          enabled: r.enabled !== false,
          healthStatus: (String(r.health_status ?? "healthy") as KeyHealthStatus),
          lastError: r.last_error ? String(r.last_error) : null,
          lastCheckedAt: r.last_checked_at ? String(r.last_checked_at) : null,
          createdAt: String(r.created_at ?? new Date().toISOString()),
          updatedAt: String(r.updated_at ?? new Date().toISOString()),
        });
      } catch {
        /* skip unreadable secret */
      }
    }
  }

  const merged = mergeSearchKeySources(out, readEnvSearchKeys(), configuredProviders);

  adminSearchKeysCache = { value: merged, exp: Date.now() + CACHE_TTL_MS };
  return merged.filter((k) => k.enabled);
}

export async function listAdminSearchKeysPublic(): Promise<AdminSearchKeyPublic[]> {
  const list: AdminSearchKeyPublic[] = [];
  if (supabaseServer) {
    const { data, error } = await supabaseServer
      .from("admin_ai_keys")
      .select("*")
      .in("provider", ALL_SEARCH_PROVIDER_IDS)
      .order("created_at", { ascending: true });

    const rows = await mergeSearchKeyRows(
      !error && Array.isArray(data) ? (data as Record<string, unknown>[]) : [],
    );

    for (const r of rows) {
      const provider = normalizeSearchProviderId(r.provider);
      if (!provider) continue;
      const meta = getSearchProviderMeta(provider);
      list.push({
        id: String(r.id ?? ""),
        provider,
        label: String(r.label ?? meta.label),
        maskedKey: String(r.masked_key ?? r.maskedKey ?? "••••"),
        enabled: r.enabled !== false,
        healthStatus: (String(r.health_status ?? "healthy") as KeyHealthStatus),
        lastError: r.last_error ? String(r.last_error) : null,
        lastCheckedAt: r.last_checked_at ? String(r.last_checked_at) : null,
        createdAt: String(r.created_at ?? new Date().toISOString()),
        updatedAt: String(r.updated_at ?? new Date().toISOString()),
      });
    }
  }
  for (const envKey of readEnvSearchKeys()) {
    if (!list.some((k) => k.provider === envKey.provider)) {
      const { apiKey, ...pub } = envKey;
      void apiKey;
      list.push(pub);
    }
  }
  return list;
}

export async function saveAdminSearchKey(input: {
  id: string;
  provider: SearchProviderId;
  label: string;
  encryptedKey: string;
  maskedKey: string;
  enabled?: boolean;
}): Promise<void> {
  if (!supabaseServer) return;
  const now = new Date().toISOString();
  // Store the canonical id so the runtime lookup and the admin card agree
  // (a legacy "google_pagespeed" row used to read as Not Configured forever).
  const provider = normalizeSearchProviderId(input.provider) ?? input.provider;
  const { error } = await supabaseServer.from("admin_ai_keys").upsert(
    {
      id: input.id,
      provider,
      label: input.label,
      encrypted_key: input.encryptedKey,
      masked_key: input.maskedKey,
      enabled: input.enabled ?? true,
      models_json: [],
      rpm_limit: 30,
      rpd_limit: 1000,
      health_status: "healthy",
      cooldown_until: null,
      cooldown_step: 0,
      last_error: null,
      last_checked_at: now,
      created_at: now,
      updated_at: now,
    } as never,
    { onConflict: "id" },
  );
  if (error) {
    const existing = (await readKnowledgeDoc<Record<string, unknown>[]>(PLATFORM_LLM_OWNER, DOC_ADMIN_KEYS)) ?? [];
    const next = [
      ...existing.filter((x) => x.id !== input.id),
      {
        id: input.id,
        provider,
        label: input.label,
        encrypted_key: input.encryptedKey,
        masked_key: input.maskedKey,
        enabled: input.enabled ?? true,
        health_status: "healthy",
        created_at: now,
        updated_at: now,
      },
    ];
    await writeKnowledgeDoc(PLATFORM_LLM_OWNER, DOC_ADMIN_KEYS, "system_llm_gateway", "Admin AI Gateway Pooled Keys", next);
  }
  invalidateAdminAiCaches();
}

/** Edit a search/enrichment/audit key: relabel, rotate the secret, or re-enable. */
export async function updateAdminSearchKey(input: {
  id: string;
  label?: string;
  encryptedKey?: string;
  maskedKey?: string;
  enabled?: boolean;
}): Promise<void> {
  if (!supabaseServer) return;
  const now = new Date().toISOString();
  const patch: Record<string, unknown> = { updated_at: now };
  if (input.label?.trim()) patch.label = input.label.trim();
  if (input.encryptedKey) patch.encrypted_key = input.encryptedKey;
  if (input.maskedKey) patch.masked_key = input.maskedKey;
  if (input.maskedKey) {
    // A rotated secret invalidates the previous error/health signal.
    patch.health_status = "healthy";
    patch.last_error = null;
    patch.last_checked_at = now;
  }
  if (typeof input.enabled === "boolean") patch.enabled = input.enabled;
  const { error } = await supabaseServer
    .from("admin_ai_keys")
    .update(patch as never)
    .eq("id", input.id);
  if (error) {
    const existing = (await readKnowledgeDoc<Record<string, unknown>[]>(PLATFORM_LLM_OWNER, DOC_ADMIN_KEYS)) ?? [];
    const next = existing.map((row) =>
      row.id === input.id
        ? {
            ...row,
            ...(input.label?.trim() ? { label: input.label.trim() } : {}),
            ...(input.encryptedKey ? { encrypted_key: input.encryptedKey } : {}),
            ...(input.maskedKey ? { masked_key: input.maskedKey, health_status: "healthy", last_error: null } : {}),
            ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
            updated_at: now,
          }
        : row,
    );
    await writeKnowledgeDoc(PLATFORM_LLM_OWNER, DOC_ADMIN_KEYS, "system_llm_gateway", "Admin AI Gateway Pooled Keys", next);
  }
  invalidateAdminAiCaches();
}

export async function toggleAdminSearchKey(id: string, enabled: boolean): Promise<void> {
  if (!supabaseServer) return;
  const now = new Date().toISOString();
  await supabaseServer
    .from("admin_ai_keys")
    .update({ enabled, updated_at: now } as never)
    .eq("id", id);
  invalidateAdminAiCaches();
}

// ---------------------------------------------------------------------------
// User AI Settings & BYOK Keys (Strict Tenant Isolation)
// ---------------------------------------------------------------------------

function mapSqlUserKeyRow(r: Record<string, unknown>): UserAiKeyRecord {
  const { provider, impliedBaseUrl } = normalizeGatewayProviderId(r.provider);
  const meta = getProviderMeta(provider);
  const models = Array.isArray(r.models_json) && r.models_json.length > 0
    ? (r.models_json as GatewayModelConfig[])
    : meta.defaultModels;

  return {
    id: String(r.id ?? ""),
    ownerId: String(r.owner_id ?? ""),
    provider,
    label: String(r.label ?? meta.label),
    encryptedKey: String(r.encrypted_key ?? ""),
    maskedKey: String(r.masked_key ?? ""),
    accountId: r.account_id ? String(r.account_id) : null,
    baseUrl: r.base_url ? String(r.base_url) : impliedBaseUrl ?? null,
    models,
    lastVerifiedAt: r.last_verified_at ? String(r.last_verified_at) : null,
    lastError: r.last_error ? String(r.last_error) : null,
    createdAt: String(r.created_at ?? new Date().toISOString()),
    updatedAt: String(r.updated_at ?? new Date().toISOString()),
  };
}

export async function getUserAiSettings(ownerId: string): Promise<UserAiSettings> {
  const cached = userSettingsCache.get(ownerId);
  if (cached && Date.now() < cached.exp) return cached.value;

  const fallbackDefault: UserAiSettings = {
    ownerId,
    mode: "system_auto",
    activeKeyId: null,
    activeProvider: null,
    activeModel: null,
    fallbackToSystemAuto: false,
    updatedAt: new Date().toISOString(),
  };

  if (!supabaseServer) return fallbackDefault;

  const { data, error } = await supabaseServer
    .from("user_ai_settings")
    .select("*")
    .eq("owner_id", ownerId)
    .maybeSingle();

  let resolved: UserAiSettings | null = null;
  if (!error && data) {
    const r = data as Record<string, unknown>;
    resolved = {
      ownerId,
      mode: r.mode === "byok" ? "byok" : "system_auto",
      activeKeyId: r.active_key_id ? String(r.active_key_id) : null,
      activeProvider: r.active_provider
        ? normalizeGatewayProviderId(r.active_provider).provider
        : null,
      activeModel: r.active_model ? String(r.active_model) : null,
      fallbackToSystemAuto: Boolean(r.fallback_to_system_auto),
      updatedAt: String(r.updated_at ?? new Date().toISOString()),
    };
  } else {
    resolved = await readKnowledgeDoc<UserAiSettings>(
      ownerId,
      `system_llm_user_settings_${ownerId}`,
    );
  }

  // Migrate legacy system_user_byok_${ownerId} once, if present and no new setting yet.
  if (!resolved && !legacyMigrationInFlight.has(ownerId)) {
    legacyMigrationInFlight.add(ownerId);
    // Seed the cache BEFORE migrating: saveUserAiSettings() below re-enters
    // getUserAiSettings(), and it must not start the migration again.
    userSettingsCache.set(ownerId, { value: fallbackDefault, exp: Date.now() + CACHE_TTL_MS });
    try {
      const legacy = await readKnowledgeDoc<{
        mode?: string;
        allowFallbackOnError?: boolean;
        activePersonalProviderId?: string;
        providers?: {
          id: string;
          provider: string;
          label: string;
          encryptedKey: string;
          maskedKey: string;
          baseUrl?: string;
          model: string;
          models?: { id: string; label: string }[];
        }[];
      }>(ownerId, `system_user_byok_${ownerId}`);

      if (legacy && legacy.providers && legacy.providers.length > 0) {
        const now = new Date().toISOString();
        for (const lp of legacy.providers) {
          const { provider, impliedBaseUrl } = normalizeGatewayProviderId(lp.provider);
          const meta = getProviderMeta(provider);
          await saveUserAiKey(ownerId, {
            id: lp.id,
            ownerId,
            provider,
            label: lp.label || meta.label,
            encryptedKey: lp.encryptedKey,
            maskedKey: lp.maskedKey,
            baseUrl: lp.baseUrl || impliedBaseUrl || meta.baseUrl || null,
            models:
              lp.models?.map((m) => ({
                id: m.id,
                displayName: m.label || m.id,
                enabled: true,
                seats: ["smart", "balanced", "fast"],
                capabilities: { json: true, tools: true, vision: false, reasoning: false },
              })) ?? meta.defaultModels,
            lastVerifiedAt: now,
            lastError: null,
            createdAt: now,
            updatedAt: now,
          });
        }
        const chosen =
          legacy.providers.find((x) => x.id === legacy.activePersonalProviderId) ?? legacy.providers[0];
        if (legacy.mode === "personal" && chosen) {
          resolved = await saveUserAiSettings(ownerId, {
            mode: "byok",
            activeKeyId: chosen.id,
            activeProvider: normalizeGatewayProviderId(chosen.provider).provider,
            activeModel: chosen.model,
            fallbackToSystemAuto: Boolean(legacy.allowFallbackOnError),
          });
        }
      }
    } catch (err) {
      // A failed migration must never block the account from using AI.
      console.error(
        `[llm/store] legacy BYOK migration failed for ${ownerId}: ${describeUnknownError(err)}`,
      );
    } finally {
      legacyMigrationInFlight.delete(ownerId);
    }
  }

  const finalVal = resolved ?? fallbackDefault;
  userSettingsCache.set(ownerId, { value: finalVal, exp: Date.now() + CACHE_TTL_MS });
  return finalVal;
}

export async function saveUserAiSettings(
  ownerId: string,
  patch: Partial<Omit<UserAiSettings, "ownerId" | "updatedAt">>,
): Promise<UserAiSettings> {
  const current = await getUserAiSettings(ownerId);
  const merged: UserAiSettings = {
    ownerId,
    mode: patch.mode ?? current.mode,
    activeKeyId: patch.activeKeyId !== undefined ? patch.activeKeyId : current.activeKeyId,
    activeProvider:
      patch.activeProvider !== undefined
        ? patch.activeProvider
          ? normalizeGatewayProviderId(patch.activeProvider).provider
          : null
        : current.activeProvider,
    activeModel: patch.activeModel !== undefined ? patch.activeModel : current.activeModel,
    fallbackToSystemAuto:
      patch.fallbackToSystemAuto !== undefined
        ? Boolean(patch.fallbackToSystemAuto)
        : current.fallbackToSystemAuto,
    updatedAt: new Date().toISOString(),
  };

  if (supabaseServer) {
    const { error } = await supabaseServer.from("user_ai_settings").upsert(
      {
        owner_id: ownerId,
        mode: merged.mode,
        active_key_id: merged.activeKeyId ?? null,
        active_provider: merged.activeProvider ?? null,
        active_model: merged.activeModel ?? null,
        fallback_to_system_auto: merged.fallbackToSystemAuto,
        updated_at: merged.updatedAt,
      } as never,
      { onConflict: "owner_id" },
    );
    if (error) {
      await writeKnowledgeDoc(
        ownerId,
        `system_llm_user_settings_${ownerId}`,
        "system_llm_user",
        "User AI Gateway Settings",
        merged,
      );
    }
  }

  invalidateUserAiCaches(ownerId);
  return merged;
}

export async function listUserAiKeys(ownerId: string): Promise<UserAiKeyRecord[]> {
  const cached = userKeysCache.get(ownerId);
  if (cached && Date.now() < cached.exp) return cached.value;
  if (!supabaseServer) return [];

  const { data, error } = await supabaseServer
    .from("user_ai_keys")
    .select("*")
    .eq("owner_id", ownerId)
    .order("created_at", { ascending: true });

  let list: UserAiKeyRecord[] = [];
  if (!error && Array.isArray(data)) {
    list = data.map((r) => mapSqlUserKeyRow(r as Record<string, unknown>));
  } else {
    list =
      (await readKnowledgeDoc<UserAiKeyRecord[]>(ownerId, `system_llm_user_keys_${ownerId}`)) ?? [];
  }

  userKeysCache.set(ownerId, { value: list, exp: Date.now() + CACHE_TTL_MS });
  return list;
}

export async function saveUserAiKey(ownerId: string, rec: UserAiKeyRecord): Promise<UserAiKeyRecord> {
  const safe: UserAiKeyRecord = { ...rec, ownerId, updatedAt: new Date().toISOString() };
  let wroteSql = false;
  if (supabaseServer) {
    const { error } = await supabaseServer.from("user_ai_keys").upsert(
      {
        id: safe.id,
        owner_id: ownerId,
        provider: safe.provider,
        label: safe.label,
        encrypted_key: safe.encryptedKey,
        masked_key: safe.maskedKey,
        account_id: safe.accountId ?? null,
        base_url: safe.baseUrl ?? null,
        models_json: safe.models,
        last_verified_at: safe.lastVerifiedAt ?? null,
        last_error: safe.lastError ?? null,
        created_at: safe.createdAt,
        updated_at: safe.updatedAt,
      } as never,
      { onConflict: "id" },
    );
    wroteSql = !error;
  }
  if (!wroteSql) {
    const existing =
      (await readKnowledgeDoc<UserAiKeyRecord[]>(ownerId, `system_llm_user_keys_${ownerId}`)) ?? [];
    const next = existing.some((x) => x.id === safe.id)
      ? existing.map((x) => (x.id === safe.id ? safe : x))
      : [...existing, safe];
    await writeKnowledgeDoc(
      ownerId,
      `system_llm_user_keys_${ownerId}`,
      "system_llm_user",
      "User Encrypted AI Keys",
      next,
    );
  }
  invalidateUserAiCaches(ownerId);
  return safe;
}

export async function deleteUserAiKey(ownerId: string, keyId: string): Promise<void> {
  let deletedSql = false;
  if (supabaseServer) {
    const { error } = await supabaseServer
      .from("user_ai_keys")
      .delete()
      .eq("id", keyId)
      .eq("owner_id", ownerId);
    deletedSql = !error;
  }
  if (!deletedSql) {
    const existing =
      (await readKnowledgeDoc<UserAiKeyRecord[]>(ownerId, `system_llm_user_keys_${ownerId}`)) ?? [];
    await writeKnowledgeDoc(
      ownerId,
      `system_llm_user_keys_${ownerId}`,
      "system_llm_user",
      "User Encrypted AI Keys",
      existing.filter((x) => x.id !== keyId),
    );
  }
  invalidateUserAiCaches(ownerId);
}

export function toUserAiKeyPublic(rec: UserAiKeyRecord): UserAiKeyPublic {
  const { encryptedKey, ...rest } = rec;
  void encryptedKey;
  return rest;
}

export function decryptStoredGatewayKey(encrypted: string): string {
  return decryptSecret(encrypted);
}

export function encryptGatewayKey(plaintext: string): { encryptedKey: string; maskedKey: string } {
  return {
    encryptedKey: encryptSecret(plaintext),
    maskedKey: maskSecret(plaintext),
  };
}

// ---------------------------------------------------------------------------
// Execution Receipt Logs (200-500 rolling window for DB hygiene)
// ---------------------------------------------------------------------------

export async function appendAiExecutionLog(
  entry: Omit<AiExecutionLogRecord, "id" | "createdAt">,
): Promise<void> {
  // Receipt logging is a side effect: it must never fail a working AI call.
  try {
    await appendAiExecutionLogUnsafe(entry);
  } catch (err) {
    if (process.env.NODE_ENV !== "test") {
      console.warn(`[llm/store] execution log skipped: ${describeUnknownError(err)}`);
    }
  }
}

async function appendAiExecutionLogUnsafe(
  entry: Omit<AiExecutionLogRecord, "id" | "createdAt">,
): Promise<void> {
  if (!supabaseServer) return;
  const id = `exec_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const nowIso = new Date().toISOString();

  const row: AiExecutionLogRecord = {
    id,
    ...entry,
    createdAt: nowIso,
  };

  const baseRow = {
    id: row.id,
    owner_id: row.ownerId,
    task_type: row.taskType,
    feature: row.feature,
    requested_mode: row.requestedMode,
    requested_model: row.requestedModel ?? null,
    actual_provider: row.actualProvider ?? null,
    actual_key_id: row.actualKeyId ?? null,
    actual_model: row.actualModel ?? null,
    fallback_hops: row.fallbackHops,
    fallback_used: row.fallbackUsed,
    grounded: row.grounded,
    latency_ms: row.latencyMs,
    status: row.status,
    error_summary: row.errorSummary ? row.errorSummary.slice(0, 400) : null,
    created_at: nowIso,
  };
  const diagnosticRow = {
    ...baseRow,
    error_class: row.errorClass ?? null,
    retry_count: Math.max(0, Math.round(row.retryCount ?? 0)),
    job_id: row.jobId ?? null,
    fallback_succeeded: Boolean(row.fallbackSucceeded),
  };

  let { error } = await supabaseServer.from("ai_execution_logs").insert(diagnosticRow as never);
  // The diagnostics migration may not be applied yet. Never drop the receipt:
  // retry with the original columns when the new ones do not exist.
  if (error && /error_class|retry_count|job_id|fallback_succeeded|schema cache|column/i.test(error.message ?? "")) {
    ({ error } = await supabaseServer.from("ai_execution_logs").insert(baseRow as never));
  }

  if (!error) {
    // Periodic lightweight trim to protect storage (keep latest 400 rows)
    if (Math.random() < 0.08) {
      const { data: oldRows } = await supabaseServer
        .from("ai_execution_logs")
        .select("id")
        .order("created_at", { ascending: false })
        .range(400, 600);
      const idsToDrop = (oldRows ?? []).map((x) => String((x as { id?: string }).id ?? "")).filter(Boolean);
      if (idsToDrop.length > 0) {
        await supabaseServer.from("ai_execution_logs").delete().in("id", idsToDrop);
      }
    }
    return;
  }

  const existing = (await readKnowledgeDoc<AiExecutionLogRecord[]>(PLATFORM_LLM_OWNER, DOC_EXEC_LOGS)) ?? [];
  const next = [row, ...existing].slice(0, 250);
  await writeKnowledgeDoc(
    PLATFORM_LLM_OWNER,
    DOC_EXEC_LOGS,
    "system_llm_gateway",
    "AI Execution Receipt Log",
    next,
  );
}

export async function listAiExecutionLogs(options?: {
  ownerId?: string;
  limit?: number;
  actualKeyId?: string;
  actualProvider?: string;
  status?: "success" | "failed";
}): Promise<AiExecutionLogRecord[]> {
  try {
    return await listAiExecutionLogsUnsafe(options);
  } catch (err) {
    if (process.env.NODE_ENV !== "test") {
      console.warn(`[llm/store] execution log read skipped: ${describeUnknownError(err)}`);
    }
    return [];
  }
}

async function listAiExecutionLogsUnsafe(options?: {
  ownerId?: string;
  limit?: number;
  actualKeyId?: string;
  actualProvider?: string;
  status?: "success" | "failed";
}): Promise<AiExecutionLogRecord[]> {
  if (!supabaseServer) return [];
  const limit = Math.min(500, Math.max(10, options?.limit ?? 50));

  let q = supabaseServer
    .from("ai_execution_logs")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (options?.ownerId) {
    q = q.eq("owner_id", options.ownerId);
  }
  if (options?.actualKeyId) {
    q = q.eq("actual_key_id", options.actualKeyId);
  }
  if (options?.actualProvider) {
    q = q.eq("actual_provider", options.actualProvider);
  }
  if (options?.status) {
    q = q.eq("status", options.status);
  }

  const { data, error } = await q;
  if (!error && Array.isArray(data)) {
    return data.map((row) => {
      const r = row as Record<string, unknown>;
      return {
        id: String(r.id ?? ""),
        ownerId: String(r.owner_id ?? ""),
        taskType: (String(r.task_type ?? "balanced") as AiExecutionLogRecord["taskType"]),
        feature: String(r.feature ?? ""),
        requestedMode: r.requested_mode === "byok" ? "byok" : "system_auto",
        requestedModel: r.requested_model ? String(r.requested_model) : null,
        actualProvider: r.actual_provider ? String(r.actual_provider) : null,
        actualKeyId: r.actual_key_id ? String(r.actual_key_id) : null,
        actualModel: r.actual_model ? String(r.actual_model) : null,
        fallbackHops: Number(r.fallback_hops ?? 0),
        fallbackUsed: Boolean(r.fallback_used),
        grounded: Boolean(r.grounded),
        latencyMs: Number(r.latency_ms ?? 0),
        status: r.status === "failed" ? "failed" : "success",
        errorSummary: r.error_summary ? String(r.error_summary) : null,
        errorClass: r.error_class
          ? (String(r.error_class) as AiExecutionLogRecord["errorClass"])
          : null,
        retryCount: Number(r.retry_count ?? 0),
        jobId: r.job_id ? String(r.job_id) : null,
        fallbackSucceeded: Boolean(r.fallback_succeeded),
        createdAt: String(r.created_at ?? ""),
      };
    });
  }

  const existing = (await readKnowledgeDoc<AiExecutionLogRecord[]>(PLATFORM_LLM_OWNER, DOC_EXEC_LOGS)) ?? [];
  const filtered = existing.filter((x) => {
    if (options?.ownerId && x.ownerId !== options.ownerId) return false;
    if (options?.actualKeyId && x.actualKeyId !== options.actualKeyId) return false;
    if (options?.actualProvider && x.actualProvider !== options.actualProvider) return false;
    if (options?.status && x.status !== options.status) return false;
    return true;
  });
  return filtered.slice(0, limit);
}
