import type { GatewayProviderError } from "./providers";
import { resolveInputTokenCap } from "./budget";
import { persistAdminKeyHealth } from "./store";
import {
  getModelContextWindow,
  getProviderMeta,
  isDeprecatedModelId,
  isSlowMegaModel,
  isTinyModelId,
  normalizeModelId,
  type AdminAiKeyRecord,
  type AdminAiSettings,
  type GatewayModelConfig,
  type KeyHealthStatus,
  type RoutingStrategy,
  type TaskSeat,
} from "./types";

/**
 * Hard ceiling on real upstream attempts per request. A skip (benched model,
 * exhausted key) must never consume budget, and a request must never burn
 * dozens of hops: 6 attempts is enough to cross every healthy provider.
 */
export const MAX_AUTO_ATTEMPTS = 6;

/**
 * Burst rate limits (RPM/TPM) clear on their own within a minute. Benching a
 * key for hours because of one burst 429 is what produced the observed
 * "5h left" spiral while the key still read RPM 0/15.
 */
const TRANSIENT_COOLDOWN_MS = 60_000;
const MIN_TRANSIENT_COOLDOWN_MS = 45_000;
const MAX_TRANSIENT_COOLDOWN_MS = 120_000;
/** A stall/timeout on one model: retry it in two minutes, keep the key healthy. */
const TRANSIENT_PAIR_COOLDOWN_MS = 2 * 60_000;
/** Only explicit daily/monthly exhaustion or an empty balance earns this. */
const DAILY_EXHAUSTION_COOLDOWN_MS = 24 * 60 * 60_000;

const HEADROOM_STEER_THRESHOLD = 0.85; // Proactively steer away once key hits >= 85% of RPM or RPD

// Rolling in-memory RPM (timestamps within last 60s) & RPD (UTC YYYY-MM-DD counts) per key_id
const rpmEvents = new Map<string, number[]>();
const rpdCounters = new Map<string, { day: string; count: number }>();

// Per-(keyId:modelId) transient cooldowns + key-wide status synced from/to DB
const keyModelCooldowns = new Map<string, { untilMs: number; step: number; reason: string }>();
// Track Google keys whose free-tier rejected native googleSearch grounding
const googleGroundingBlockedKeys = new Map<string, number>();

export function markGoogleGroundingBlocked(keyId: string, ttlMs = 60 * 60_000): void {
  googleGroundingBlockedKeys.set(keyId, Date.now() + ttlMs);
}

export function isGoogleGroundingBlocked(keyId: string): boolean {
  const exp = googleGroundingBlockedKeys.get(keyId);
  if (!exp) return false;
  if (Date.now() > exp) {
    googleGroundingBlockedKeys.delete(keyId);
    return false;
  }
  return true;
}

function currentUtcDay(): string {
  return new Date().toISOString().slice(0, 10);
}

export function getKeyUsageStats(keyId: string): { rpmUsed: number; rpdUsed: number } {
  const now = Date.now();
  const minuteAgo = now - 60_000;
  const recent = (rpmEvents.get(keyId) ?? []).filter((ts) => ts > minuteAgo);
  rpmEvents.set(keyId, recent);

  const day = currentUtcDay();
  const rpd = rpdCounters.get(keyId);
  const rpdUsed = rpd && rpd.day === day ? rpd.count : 0;

  return { rpmUsed: recent.length, rpdUsed };
}

export function recordKeyUsageHit(keyId: string): void {
  const now = Date.now();
  const minuteAgo = now - 60_000;
  const recent = (rpmEvents.get(keyId) ?? []).filter((ts) => ts > minuteAgo);
  recent.push(now);
  rpmEvents.set(keyId, recent);

  const day = currentUtcDay();
  const prev = rpdCounters.get(keyId);
  if (prev && prev.day === day) {
    prev.count += 1;
  } else {
    rpdCounters.set(keyId, { day, count: 1 });
  }
}

export function evaluateKeyHeadroom(key: Pick<AdminAiKeyRecord, "id" | "rpmLimit" | "rpdLimit">): {
  allowed: boolean;
  lowHeadroom: boolean;
  utilization: number;
  rpmUsed: number;
  rpdUsed: number;
} {
  const { rpmUsed, rpdUsed } = getKeyUsageStats(key.id);
  const rpmLimit = Math.max(1, key.rpmLimit || 15);
  const rpdLimit = Math.max(1, key.rpdLimit || 1000);

  const rpmRatio = rpmUsed / rpmLimit;
  const rpdRatio = rpdUsed / rpdLimit;
  const utilization = Math.max(rpmRatio, rpdRatio);

  return {
    allowed: rpmRatio < 1 && rpdRatio < 1,
    lowHeadroom: utilization >= HEADROOM_STEER_THRESHOLD,
    utilization,
    rpmUsed,
    rpdUsed,
  };
}

export function clearRouterStateForTests(): void {
  rpmEvents.clear();
  rpdCounters.clear();
  keyModelCooldowns.clear();
  googleGroundingBlockedKeys.clear();
  latencyEwma.clear();
  outcomeEwma.clear();
  quarantinedModels.clear();
}

/**
 * Rolling latency per (key, model). A model that is healthy but consistently
 * slow must lose to a fast one, not keep winning on seat name alone.
 */
const latencyEwma = new Map<string, number>();
/**
 * Observed outcome EWMA per (key, model). Admin showed Google #1 at 18%
 * success while Cerebras sat at #8 with 100%: seat/tier scoring alone kept
 * retrying the failing provider first after each short cooldown. Outcomes
 * now move ranking — a repeatedly failing model sinks behind a proven one,
 * and recovers as successes land. In-memory per instance; health status in
 * DB remains the durable signal.
 */
const outcomeEwma = new Map<string, { ewma: number; samples: number }>();
export function recordCandidateOutcome(keyId: string, modelId: string, ok: boolean): void {
  const signature = `${keyId}:${modelId}`;
  const prev = outcomeEwma.get(signature);
  const value = ok ? 1 : 0;
  outcomeEwma.set(signature, {
    ewma: prev === undefined ? value : prev.ewma * 0.7 + value * 0.3,
    samples: (prev?.samples ?? 0) + 1,
  });
}
export function getCandidateOutcome(keyId: string, modelId: string): { ewma: number; samples: number } | null {
  return outcomeEwma.get(`${keyId}:${modelId}`) ?? null;
}

export function recordCandidateLatency(keyId: string, modelId: string, latencyMs: number): void {
  if (!Number.isFinite(latencyMs) || latencyMs <= 0) return;
  const signature = `${keyId}:${modelId}`;
  const previous = latencyEwma.get(signature);
  const next = previous === undefined ? latencyMs : previous * 0.7 + latencyMs * 0.3;
  latencyEwma.set(signature, Math.round(next));
}

export function getCandidateLatencyMs(keyId: string, modelId: string): number | null {
  return latencyEwma.get(`${keyId}:${modelId}`) ?? null;
}

export function clearAllInMemoryModelCooldowns(): void {
  keyModelCooldowns.clear();
  googleGroundingBlockedKeys.clear();
}

/** Clear only temporary per-model cooldowns for one key (manual reset). */
export function clearKeyModelCooldowns(keyId: string): number {
  const prefix = `${keyId}:`;
  let removed = 0;
  for (const signature of [...keyModelCooldowns.keys()]) {
    if (signature.startsWith(prefix)) {
      keyModelCooldowns.delete(signature);
      removed += 1;
    }
  }
  for (const signature of [...quarantinedModels]) {
    if (signature.startsWith(prefix)) {
      quarantinedModels.delete(signature);
      removed += 1;
    }
  }
  return removed;
}

function countActivePairCooldowns(keyId: string, now: number): number {
  const prefix = `${keyId}:`;
  let count = 0;
  for (const [signature, entry] of keyModelCooldowns.entries()) {
    if (signature.startsWith(prefix) && entry.untilMs > now) count += 1;
  }
  return count;
}

/**
 * Shortest remaining per-(key, model) cooldown, in milliseconds. The gateway
 * answers with one friendly "resets in ~Xs" message instead of firing a burst
 * of zero-millisecond failures while every key is briefly rate limited.
 */
export function getSoonestCooldownRemainingMs(
  keys?: Pick<AdminAiKeyRecord, "id" | "enabled">[],
  now = Date.now(),
): number | null {
  // A paused/disabled key must never dictate the wait shown to the user. When a
  // key pool is supplied, only enabled keys contribute to the countdown.
  const enabledIds = keys ? new Set(keys.filter((k) => k.enabled).map((k) => k.id)) : null;
  let soonest: number | null = null;
  for (const [signature, entry] of keyModelCooldowns.entries()) {
    if (enabledIds) {
      const keyId = signature.slice(0, signature.indexOf(":"));
      if (!enabledIds.has(keyId)) continue;
    }
    const left = entry.untilMs - now;
    if (left <= 0) continue;
    if (soonest === null || left < soonest) soonest = left;
  }
  return soonest;
}

/**
 * Concise, founder-readable state per provider: paused keys are reported as
 * paused, never as a cooldown countdown (the old "resets in ~116s" lie).
 */
export function describeProviderAvailability(
  keys: Pick<AdminAiKeyRecord, "id" | "provider" | "enabled" | "healthStatus" | "cooldownUntil">[],
  now = Date.now(),
): { provider: string; state: string }[] {
  const byProvider = new Map<string, typeof keys>();
  for (const key of keys) {
    const list = byProvider.get(key.provider) ?? [];
    list.push(key);
    byProvider.set(key.provider, list);
  }
  const rows: { provider: string; state: string }[] = [];
  for (const [provider, group] of byProvider.entries()) {
    if (group.every((k) => !k.enabled)) {
      rows.push({ provider, state: "paused" });
      continue;
    }
    const enabled = group.filter((k) => k.enabled);
    if (enabled.every((k) => k.healthStatus === "invalid")) {
      rows.push({ provider, state: "auth error" });
      continue;
    }
    if (enabled.every((k) => k.healthStatus === "billing_blocked")) {
      rows.push({ provider, state: "billing blocked" });
      continue;
    }
    if (enabled.every((k) => k.healthStatus === "quota_exhausted")) {
      rows.push({ provider, state: "quota exhausted" });
      continue;
    }
    if (enabled.every((k) => k.healthStatus === "billing_blocked" || k.healthStatus === "invalid")) {
      rows.push({ provider, state: "billing/auth blocked" });
      continue;
    }
    const cooldowns = enabled
      .map((k) => {
        const until =
          (k.healthStatus === "cooldown" || k.healthStatus === "rate_limited" || k.healthStatus === "quota_exhausted") && k.cooldownUntil
            ? Date.parse(k.cooldownUntil)
            : NaN;
        if (Number.isFinite(until) && until > now) return until - now;
        const prefix = `${k.id}:`;
        let soonest: number | null = null;
        for (const [sig, entry] of keyModelCooldowns.entries()) {
          if (!sig.startsWith(prefix) || entry.untilMs <= now) continue;
          const left = entry.untilMs - now;
          if (soonest === null || left < soonest) soonest = left;
        }
        return soonest;
      })
      .filter((ms): ms is number => ms !== null);
    if (cooldowns.length >= enabled.length) {
      // Never surface a seconds countdown: the user reads "Google: 116s" as a
      // global stall even while other providers are trying. A provider is
      // either ready or cooling down; the exact reset is in ai_execution_logs.
      rows.push({ provider, state: "cooling down" });
      continue;
    }
    rows.push({ provider, state: "ready" });
  }
  return rows;
}

/**
 * Half-open recovery: an expired cooldown must never keep a provider out of the
 * rotation until an admin manually resets it. Called before every ranking pass.
 */
export function recoverExpiredCooldowns(keys: AdminAiKeyRecord[], now = Date.now()): number {
  let recovered = 0;
  for (const [signature, entry] of keyModelCooldowns.entries()) {
    if (entry.untilMs <= now) {
      keyModelCooldowns.delete(signature);
      recovered += 1;
    }
  }
  for (const key of keys) {
    if (key.healthStatus === "quota_exhausted") {
      const until = key.cooldownUntil ? Date.parse(key.cooldownUntil) : NaN;
      if (!Number.isFinite(until) || until <= now) {
        key.healthStatus = "healthy";
        key.cooldownUntil = null;
        key.cooldownStep = 0;
        key.lastError = null;
        recovered += 1;
        void persistAdminKeyHealth(key.id, {
          healthStatus: "healthy",
          cooldownUntil: null,
          cooldownStep: 0,
          lastError: null,
        }).catch(() => {});
      }
      continue;
    }
    // Temporary cooldowns heal on their own. Billing blocks and invalid
    // credentials never clear automatically: they need a real fix or probe.
    if (key.healthStatus !== "cooldown" && key.healthStatus !== "rate_limited") continue;
    if (!key.cooldownUntil) {
      key.healthStatus = "healthy";
      key.cooldownStep = 0;
      recovered += 1;
      continue;
    }
    const until = Date.parse(key.cooldownUntil);
    // Cap stale transient key cooldowns: burst/model errors must not bench a
    // key for hours. Explicit daily quota is quota_exhausted (handled above),
    // billing/invalid never reach here. Shorten + persist so a new process
    // does not restart the long wait.
    if (Number.isFinite(until) && until > now + 15 * 60_000) {
      const cappedUntil = new Date(now + 2 * 60_000).toISOString();
      key.cooldownUntil = cappedUntil;
      recovered += 1;
      void persistAdminKeyHealth(key.id, {
        healthStatus: key.healthStatus,
        cooldownUntil: cappedUntil,
        cooldownStep: key.cooldownStep,
        lastError: key.lastError ?? null,
      }).catch(() => {});
      continue;
    }
    if (Number.isFinite(until) && until <= now) {
      key.healthStatus = "healthy";
      key.cooldownUntil = null;
      key.cooldownStep = 0;
      key.lastError = null;
      recovered += 1;
      void persistAdminKeyHealth(key.id, {
        healthStatus: "healthy",
        cooldownUntil: null,
        cooldownStep: 0,
        lastError: null,
      }).catch(() => {});
    }
  }
  return recovered;
}

/** Why a key cannot be used at all right now, or null when it can. */
export function keyBlockedReason(key: AdminAiKeyRecord, now = Date.now()): string | null {
  if (!key.enabled) return "key paused";
  if (key.healthStatus === "invalid") return "key failed auth";
  if (key.healthStatus === "billing_blocked") return "key billing blocked";
  if (key.healthStatus === "quota_exhausted") {
    const until = key.cooldownUntil ? Date.parse(key.cooldownUntil) : NaN;
    if (!Number.isFinite(until) || until > now) return "key quota exhausted";
  }
  if (key.healthStatus === "cooldown" || key.healthStatus === "rate_limited") {
    const until = key.cooldownUntil ? Date.parse(key.cooldownUntil) : NaN;
    if (Number.isFinite(until) && until > now) return "key cooling down";
  }
  return null;
}

export function isCandidateCoolingDown(key: AdminAiKeyRecord, modelId: string, now = Date.now()): boolean {
  if (keyBlockedReason(key, now)) return true;
  if (isCandidateQuarantined(key.id, modelId)) return true;

  const pair = keyModelCooldowns.get(`${key.id}:${modelId}`);
  if (pair && pair.untilMs > now) return true;

  return false;
}

export function recordCandidateSuccess(key: AdminAiKeyRecord, modelId: string): void {
  recordCandidateOutcome(key.id, modelId, true);
  keyModelCooldowns.delete(`${key.id}:${modelId}`);
  if (key.healthStatus !== "healthy" || key.cooldownStep > 0 || key.cooldownUntil) {
    key.healthStatus = "healthy";
    key.cooldownUntil = null;
    key.cooldownStep = 0;
    key.lastError = null;
    void persistAdminKeyHealth(key.id, {
      healthStatus: "healthy",
      cooldownUntil: null,
      cooldownStep: 0,
      lastError: null,
    }).catch(() => {});
  }
}

export function recordCandidateFailure(
  key: AdminAiKeyRecord,
  modelId: string,
  err: GatewayProviderError,
  now = Date.now(),
): { healthStatus: KeyHealthStatus; cooldownMs: number } {
  recordCandidateOutcome(key.id, modelId, false);
  const errSummary = `${err.status}: ${err.message}`.slice(0, 260);

  // 401/403 -> key itself is invalid/rejected -> bench until credentials change
  if (err.authFailed) {
    key.healthStatus = "invalid";
    key.lastError = errSummary;
    key.cooldownUntil = null;
    key.cooldownStep = 0;
    void persistAdminKeyHealth(key.id, {
      healthStatus: "invalid",
      cooldownUntil: null,
      cooldownStep: 0,
      lastError: errSummary,
    }).catch(() => {});
    return { healthStatus: "invalid", cooldownMs: 0 };
  }

  // 402 / explicit balance wording -> billing block. Retrying the key cannot
  // fix an unpaid account, so it is not benched on a timer and a cooldown
  // reset must not pretend the account is funded again.
  if (err.creditsExhausted) {
    key.healthStatus = "billing_blocked";
    key.lastError = errSummary;
    key.cooldownUntil = null;
    key.cooldownStep = 0;
    void persistAdminKeyHealth(key.id, {
      healthStatus: "billing_blocked",
      cooldownUntil: null,
      cooldownStep: 0,
      lastError: errSummary,
    }).catch(() => {});
    return { healthStatus: "billing_blocked", cooldownMs: 0 };
  }

  // Explicit daily/monthly quota exhaustion -> hold until the provider reset
  // window. It auto-recovers at that time; a manual reset does not clear it.
  if (err.dailyQuotaExhausted) {
    const cooldownMs = DAILY_EXHAUSTION_COOLDOWN_MS;
    const untilIso = new Date(now + cooldownMs).toISOString();
    keyModelCooldowns.set(`${key.id}:${modelId}`, {
      untilMs: now + cooldownMs,
      step: 1,
      reason: errSummary,
    });
    key.healthStatus = "quota_exhausted";
    key.cooldownUntil = untilIso;
    key.cooldownStep = (key.cooldownStep ?? 0) + 1;
    key.lastError = errSummary;
    void persistAdminKeyHealth(key.id, {
      healthStatus: "quota_exhausted",
      cooldownUntil: untilIso,
      cooldownStep: key.cooldownStep,
      lastError: errSummary,
    }).catch(() => {});
    return { healthStatus: "quota_exhausted", cooldownMs };
  }

  // HTTP 400 / 413 / 422 / missing / unsupported request shapes (context overflow, tools refused):
  // strictly per-(key, model) temporary skip — NEVER bench the entire API key in DB!
  if (err.modelNotFound || err.modelUnsupported || err.status === 400 || err.status === 413 || err.status === 422) {
    const ms = err.modelNotFound ? 5 * 60_000 : 10 * 60_000;
    keyModelCooldowns.set(`${key.id}:${modelId}`, {
      untilMs: now + ms,
      step: 1,
      reason: errSummary,
    });
    return { healthStatus: "healthy", cooldownMs: 0 };
  }

  // Timeout (504) or upstream 5xx (502/503): cool down ONLY this specific (key, model) pair for 2m.
  // Never bench the provider's other healthy models, and never class a timeout as a bad key.
  if (!err.rateLimited && !err.creditsExhausted && !err.dailyQuotaExhausted) {
    const ms = TRANSIENT_PAIR_COOLDOWN_MS;
    keyModelCooldowns.set(`${key.id}:${modelId}`, {
      untilMs: now + ms,
      step: 1,
      reason: errSummary,
    });
    // Three or more distinct models failing transiently is a degraded key:
    // still usable, but ranked behind fully healthy peers.
    if (countActivePairCooldowns(key.id, now) >= 3 && key.healthStatus === "healthy") {
      key.healthStatus = "degraded";
      key.lastError = errSummary;
      void persistAdminKeyHealth(key.id, {
        healthStatus: "degraded",
        cooldownUntil: key.cooldownUntil ?? null,
        cooldownStep: (key.cooldownStep ?? 0) + 1,
        lastError: errSummary,
      }).catch(() => {});
    }
    return { healthStatus: key.healthStatus, cooldownMs: ms };
  }

  // A plain burst 429 (RPM/TPM, with no explicit daily or balance signal)
  // clears within a minute: cool ONLY this (key, model) pair briefly and keep
  // the key healthy. It must never write a multi-hour key-level cooldown.
  if (!err.creditsExhausted && !err.dailyQuotaExhausted) {
    const hint = err.retryAfterMs && err.retryAfterMs > 0 ? err.retryAfterMs : TRANSIENT_COOLDOWN_MS;
    const cooldownMs = Math.min(MAX_TRANSIENT_COOLDOWN_MS, Math.max(MIN_TRANSIENT_COOLDOWN_MS, hint));
    keyModelCooldowns.set(`${key.id}:${modelId}`, {
      untilMs: now + cooldownMs,
      step: 0,
      reason: errSummary,
    });
    return { healthStatus: key.healthStatus, cooldownMs };
  }

  return { healthStatus: key.healthStatus, cooldownMs: 0 };
}

// ---------------------------------------------------------------------------
// Candidate Pool Ranking (Headroom + Task Seat + Strategy)
// ---------------------------------------------------------------------------

export interface RankedPoolCandidate {
  key: AdminAiKeyRecord;
  model: GatewayModelConfig;
  lowHeadroom: boolean;
  utilization: number;
  score: number;
}

/**
 * Catalog endpoints list media and specialist models next to chat models. They
 * are saved as "enabled" but reject tools/multi-turn chat, so routing an agent
 * request to them wastes a failover hop (and used to abort the whole pool).
 * `allam-2-7b` (Arabic-only), Whisper/TTS audio models and Guard safety
 * classifiers are also non-chat and must never take a compose/chat seat.
 */
const NON_CHAT_MODEL_PATTERN =
  /(?:^|[-/])(?:image|imagen|nano-banana|tts|playai-tts|transcribe|whisper|embedding|robotics|computer-use|deep-research|antigravity|allam|guard|safeguard)(?:[-/]|$)/i;

export function isChatCapableModelId(modelId: string): boolean {
  return !NON_CHAT_MODEL_PATTERN.test(modelId.trim());
}

/**
 * Models that must never take an automatic seat, even if a catalog sync marked
 * them enabled. These are specialist, scientific, calibration or gigantic
 * preview checkpoints: they answer slowly, ignore chat tooling, or dump raw
 * JSON. Auto routing is a general-purpose chat router, not a model zoo.
 */
const BANNED_AUTO_MODEL_RE =
  /(?:^|[-/_.])(?:1t|550b|480b|405b|397b|235b|ising|calibration|cosmos|nemoguard|reward|embed|embedding|rerank|parse|ocr|bolt-e4b|deep-research)(?:[-/_.]|$)/i;

export function isBannedAutoModelId(modelId: string): boolean {
  return BANNED_AUTO_MODEL_RE.test(modelId.trim());
}

/**
 * Curated general-purpose models per provider, ranked by real-world speed and
 * reliability on the free tiers this app runs on.
 *
 * Tier 1 answers in a couple of seconds and is always tried first for chat,
 * compose, rewrite, discovery and strategy. Tier 2 are verified general
 * instruct fallbacks. Anything not listed here (or banned above) is never
 * auto-routed, so a catalog refresh can never smuggle a 1T physics model into
 * the user's chat again. Operators can still pin any model manually.
 */
const CURATED_AUTO_TIERS: Record<string, { tier1: RegExp[]; tier2: RegExp[] }> = {
  google: {
    tier1: [
      /^gemini-3(?:\.\d+)?-flash-lite(?:-|$)/i,
      /^gemini-3(?:\.\d+)?-flash(?:-|$)/i,
      /^gemini-2\.5-flash-lite(?:-|$)/i,
      /^gemini-flash-lite-latest$/i,
    ],
    tier2: [/^gemini-3\.\d+-pro(?:-|$)/i, /^gemma-3-27b-it$/i, /^gemini-2\.5-flash-lite(?:-|$)/i],
  },
  cerebras: {
    tier1: [/^gpt-oss-120b$/i, /^qwen-3(?:\.\d+)?-\d+b$/i, /^llama-3\.3-70b$/i],
    tier2: [/^llama3?\.1-8b$/i, /^qwen-3-235b-a22b-instruct$/i],
  },
  groq: {
    tier1: [
      // Llama 4 Scout has a 30K TPM allowance on Groq's free tier — an order of
      // magnitude above gpt-oss (6,000-8,000 TPM). Ranking it first stops a
      // 3k-token rewrite from eating a 413/TPM rejection before failover.
      /^(?:meta-llama\/)?llama-4-scout[\w.-]*$/i,
      /^(?:openai\/)?gpt-oss-120b$/i,
      /^(?:openai\/)?gpt-oss-20b$/i,
      /^(?:qwen\/)?qwen3?(?:\.\d+)?-\d+b$/i,
    ],
    // Only reachable when the key's own /models endpoint still lists them.
    tier2: [/^llama-4[\w.-]*$/i, /^llama-3\.3-70b[\w.-]*$/i, /^llama-3\.1-8b-instant$/i],
  },
  nvidia: {
    tier1: [],
    tier2: [
      /^meta\/llama-3\.3-70b-instruct$/i,
      /^meta\/llama-3\.1-70b-instruct$/i,
      /^qwen\/qwen2\.5-72b-instruct$/i,
      /^nvidia\/llama-3\.3-nemotron-super-49b-v1$/i,
      /^mistralai\/mistral-small[^/]*$/i,
      /^deepseek-ai\/deepseek-(?:v3\.2|chat|r1)$/i,
      /^z-ai\/glm4?\.?7$/i,
      // Vision fallbacks: usable when Google Gemini Flash is paused.
      /^meta\/llama-3\.2-(?:90b|11b)-vision-instruct$/i,
      /^microsoft\/phi-3\.5-vision-instruct$/i,
    ],
  },
  cloudflare: {
    tier1: [],
    tier2: [
      /^@cf\/meta\/llama-3\.3-70b-instruct-fp8-fast$/i,
      /^@cf\/zai-org\/glm-4\.7-flash$/i,
      /^@cf\/meta\/llama-3\.2-(?:11b|90b)-vision-instruct$/i,
    ],
  },
  zai: {
    tier1: [/^glm-4(?:\.5)?-flash$/i],
    tier2: [/^glm-4\.7-flash$/i],
  },
  openrouter: {
    tier1: [],
    tier2: [
      /^meta-llama\/llama-3\.3-70b-instruct(?::free)?$/i,
      /^deepseek\/deepseek-chat-v3[^:]*:free$/i,
      /^qwen\/qwen-?2\.5-72b-instruct(?::free)?$/i,
      /^google\/gemma-3-27b-it(?::free)?$/i,
      /^google\/gemini-2\.5-flash(?:-|$)/i,
      /^meta-llama\/llama-3\.2-(?:11b|90b)-vision-instruct(?::free)?$/i,
    ],
  },
  sambanova: { tier1: [/^gpt-oss-120b$/i,/^gpt-oss-20b$/i], tier2: [/^gemma-4-31b-it$/i,/^meta-llama-3\.3-70b-instruct$/i,/^deepseek-v3\.[12]$/i] },
  mistral: { tier1: [/^mistral-small-latest$/i], tier2: [/^mistral-large-latest$/i,/^codestral-latest$/i,/^mistral-medium-latest$/i] },
  cohere: { tier1: [], tier2: [/^command-a-03-2025$/i,/^command-r-plus-08-2024$/i,/^command-r7b-12-2024$/i,/^command-a-plus-05-2026$/i] },
  huggingface: { tier1: [], tier2: [/^(?:openai\/)?gpt-oss-120b$/i,/^meta-llama\/llama-3\.3-70b-instruct$/i,/^qwen\/qwen3-32b$/i] },
  together: { tier1: [], tier2: [/^meta-llama\/llama-3\.3-70b-instruct-turbo$/i,/^openai\/gpt-oss-120b$/i,/^qwen\/qwen2\.5-72b-instruct-turbo$/i] },
  fireworks: { tier1: [], tier2: [/^accounts\/fireworks\/models\/llama-v3p3-70b-instruct$/i,/^accounts\/fireworks\/models\/gpt-oss-120b$/i,/^accounts\/fireworks\/models\/qwen3-32b$/i] },
  deepinfra: { tier1: [], tier2: [/^meta-llama\/llama-3\.3-70b-instruct-turbo$/i,/^openai\/gpt-oss-120b$/i,/^qwen\/qwen3-32b$/i] },
  anthropic: {
    tier1: [/^claude-haiku-4-5(?:-|$)/i],
    tier2: [/^claude-sonnet-4-5(?:-|$)/i, /^claude-haiku-3-5(?:-|$)/i],
  },
  openai: {
    tier1: [/^gpt-4o-mini$/i, /^gpt-4\.1-mini$/i],
    tier2: [/^gpt-4o$/i, /^gpt-4\.1$/i],
  },
};

/**
 * Upgrade a saved catalog entry to the live model id it was replaced by. A key
 * saved before the 2.5 -> 3.x migration keeps working instead of routing to a
 * dead id forever.
 */
export function normalizeCandidateModel(
  provider: string,
  model: GatewayModelConfig,
): GatewayModelConfig {
  const id = normalizeModelId(provider, model.id);
  return id === model.id ? model : { ...model, id };
}

/** 1 = ultra-fast primary, 2 = verified general fallback, null = never auto. */
export function autoModelTier(provider: string, modelId: string): 1 | 2 | null {
  const id = modelId.trim();
  if (!id || isBannedAutoModelId(id)) return null;
  // Retired Google/Groq ids must never be auto-routed: they answer 404.
  if (isDeprecatedModelId(id)) return null;
  if (provider === "custom") return 2;
  const tiers = CURATED_AUTO_TIERS[provider];
  if (!tiers) return null;
  if (tiers.tier1.some((re) => re.test(id))) return 1;
  if (tiers.tier2.some((re) => re.test(id))) return 2;
  return null;
}

/**
 * Models quarantined for the life of this process after an upstream 404/410
 * or a "no longer available" style error. Keyed by `keyId:modelId` so one
 * dead catalog entry never bans another healthy key.
 */
const quarantinedModels = new Set<string>();

export function quarantineCandidateModel(keyId: string, modelId: string): void {
  quarantinedModels.add(`${keyId}:${modelId}`);
}

export function isCandidateQuarantined(keyId: string, modelId: string): boolean {
  return quarantinedModels.has(`${keyId}:${modelId}`);
}

export function clearQuarantinedModelsForTests(): void {
  quarantinedModels.clear();
}


/**
 * Providers whose endpoint rejects the OpenAI tool-calling payload we send.
 * They stay in the pool for plain text/JSON work but must never be chosen for
 * tool-using agent turns (Cloudflare Workers AI answers "invalid extraction
 * request" for that shape).
 */
const TOOL_UNSAFE_PROVIDERS = new Set(["cloudflare"]);

const FAST_PROVIDERS = new Set(["groq", "cerebras", "cloudflare", "google", "zai", "sambanova", "mistral", "fireworks"]);
const SMART_PROVIDERS = new Set(["google", "nvidia", "anthropic", "openai", "openrouter", "zai", "sambanova", "mistral", "cohere", "together", "deepinfra"]);
const FAST_RESPONSIVE_MODEL_RE =
  /(flash\b|gpt-oss-(?:20b|120b)|qwen3?|llama-3\.3-70b|llama-3\.1-8b|llama3\.1-8b|gpt-4o|claude-haiku|claude-sonnet|glm-4(?:\.5)?-flash|deepseek-chat|deepseek-v3|qwen-?2\.5-72b|mistral-small|command-r7b|gemma-4-31b)/i;

/** "5.2k" / "800" for human-readable skip reasons. */
function kTokens(n: number): string {
  return n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n);
}

/**
 * Candidate ranking with three ordered strictness levels:
 *  - Pass 1 (default): curated allowlist, capability and free-tier cap checks.
 *  - `widen`: seat/allowlist widening. A ready key is never dropped because its
 *    saved model sits outside the curated allowlist or targets another seat.
 *  - `ignoreInputCap`: capability downgrade. Soft per-model ITPM caps no longer
 *    disqualify a ready provider (the context window is still enforced), so the
 *    request is attempted with prompt-enforced JSON instead of aborting.
 *
 * `onSkip` is the honesty channel: every dropped provider/model reports why, so
 * the failure message can never say "ready" without a reason.
 */
export function rankPoolCandidates(input: {
  keys: AdminAiKeyRecord[];
  settings: AdminAiSettings;
  taskType: TaskSeat;
  requiresTools?: boolean;
  requiresVision?: boolean;
  requiresGrounding?: boolean;
  estimatedTokens?: number;
  feature?: string;
  now?: number;
  /** Include chat-capable models outside the curated allowlist. */
  widen?: boolean;
  /** Ignore soft free-tier input caps (context window still applies). */
  ignoreInputCap?: boolean;
  /** Records the first reason each provider/model was dropped. */
  onSkip?: (info: { provider: string; keyId: string; modelId: string; reason: string }) => void;
}): RankedPoolCandidate[] {
  const now = input.now ?? Date.now();
  // Self-healing rotation: expired cooldowns are cleared before selection.
  recoverExpiredCooldowns(input.keys, now);
  const candidates: RankedPoolCandidate[] = [];
  const isStructuredWorkflow =
    Boolean(input.requiresTools) ||
    input.feature === "operator_chat" ||
    Boolean(input.feature?.startsWith("growth_")) ||
    input.feature === "research" ||
    input.feature === "research_chat" ||
    input.feature === "qualify" ||
    Boolean(input.feature?.startsWith("compose"));
  const isGrowthOrOperator =
    Boolean(input.requiresTools) ||
    input.feature === "operator_chat" ||
    Boolean(input.feature?.startsWith("growth_")) ||
    Boolean(input.feature?.startsWith("compose")) ||
    input.feature === "research" ||
    input.feature === "research_chat" ||
    input.feature === "qualify";

  const skip = (key: AdminAiKeyRecord, modelId: string, reason: string) => {
    input.onSkip?.({ provider: key.provider, keyId: key.id, modelId, reason });
  };

  for (const key of input.keys) {
    const blocked = keyBlockedReason(key, now);
    if (blocked) {
      skip(key, "", blocked);
      continue;
    }
    // Hard-exclude Cloudflare from tool-calling, operator_chat, Growth Advisor, research, and qualify.
    // Widening lifts this: the request then runs as plain text / prompt-enforced JSON.
    if (
      !input.widen &&
      (input.requiresTools || isGrowthOrOperator) &&
      TOOL_UNSAFE_PROVIDERS.has(key.provider)
    ) {
      skip(key, "", "provider rejects tool-calling payloads");
      continue;
    }
    const headroom = evaluateKeyHeadroom(key);
    if (!headroom.allowed) {
      skip(key, "", `key at rate limit (${Math.round(headroom.utilization * 100)}% used)`);
      continue;
    }

    const routableModels =
      key.enabled &&
      (key.provider === "nvidia" || key.provider === "openrouter") &&
      key.models.length > 0 &&
      !key.models.some((model) => model.enabled)
        ? getProviderMeta(key.provider).defaultModels
        : key.models;
    for (const rawModel of routableModels) {
      if (!rawModel.enabled) {
        skip(key, rawModel.id, "model disabled");
        continue;
      }
      // Retired ids are upgraded to their live replacement before ranking, so
      // a key saved before the 2.5 -> 3.x migration keeps serving.
      const model = normalizeCandidateModel(key.provider, rawModel);
      if (/nemotron-3-ultra-550b|550b/i.test(model.id)) {
        skip(key, model.id, "550B preview model excluded");
        continue;
      }
      // Specialised/audio/safety models are never valid chat candidates in any seat.
      if (!isChatCapableModelId(model.id)) {
        skip(key, model.id, "not a chat model");
        continue;
      }
      // Strict curated allowlist: auto routing never touches an unvetted
      // catalog entry (specialist, scientific, 1T/400B+ preview, calibration).
      // Widening keeps it as a tier-2 fallback instead of dropping the provider.
      const curatedTier = autoModelTier(key.provider, model.id);
      if (curatedTier === null && !input.widen) {
        skip(key, model.id, "model outside the curated chat allowlist");
        continue;
      }
      const tier: 1 | 2 = curatedTier ?? 2;
      const slowMega = isSlowMegaModel(model.id);
      if (
        slowMega &&
        (input.taskType === "fast" ||
          input.taskType === "balanced" ||
          Boolean(input.requiresTools) ||
          Boolean(input.feature?.startsWith("compose")) ||
          input.feature === "research" ||
          input.feature === "operator_chat")
      ) {
        skip(key, model.id, "slow preview model excluded from interactive seats");
        continue;
      }
      if (input.requiresTools && !model.capabilities.tools) {
        skip(key, model.id, "no native tool support");
        continue;
      }
      // Hard-exclude tiny <= 8B models from tool-calling, operator_chat, research, and Growth Advisor smart/balanced seats
      if (
        !input.widen &&
        (input.requiresTools || (isStructuredWorkflow && input.taskType !== "fast")) &&
        isTinyModelId(model.id)
      ) {
        skip(key, model.id, "tiny model excluded for this seat");
        continue;
      }
      if (input.requiresVision && !model.capabilities.vision) {
        skip(key, model.id, "no vision support");
        continue;
      }
      if (isCandidateCoolingDown(key, model.id, now)) {
        skip(key, model.id, "cooling down");
        continue;
      }

      // Pre-flight context window safety check (never send oversized requests to Cloudflare/small-context models)
      if (input.estimatedTokens && input.estimatedTokens > 0) {
        const ctxWindow = model.contextWindow ?? getModelContextWindow(key.provider, model.id);
        if (input.estimatedTokens > ctxWindow * 0.85) {
          skip(key, model.id, `prompt ${kTokens(input.estimatedTokens)} > ${kTokens(Math.floor(ctxWindow * 0.85))} context`);
          continue;
        }
        // Free-tier Input-Tokens-Per-Minute caps (Groq Qwen/GPT-OSS, CF): skip
        // the model before the call instead of eating a 413 and a cooldown.
        // `ignoreInputCap` trades that caution for "never drop a ready key".
        const inputCap = resolveInputTokenCap(key.provider, model.id, model.maxInputTokens);
        if (!input.ignoreInputCap && inputCap && input.estimatedTokens > inputCap) {
          skip(key, model.id, `prompt ${kTokens(input.estimatedTokens)} > ${kTokens(inputCap)} input cap`);
          continue;
        }
      }

      let score = 0;

      // 1. Headroom steering: healthy headroom strictly outranks keys >= 85% cap
      score += headroom.lowHeadroom ? -200 : 120 - Math.round(headroom.utilization * 40);
      // Repeated transient failures degrade priority until a success clears it.
      if (key.healthStatus === "degraded") score -= 80;
      if (key.healthStatus === "rate_limited") score -= 60;

      // 2. Tiered curated ranking: fast Tier-1 models always outrank generic
      // Tier-2 fallbacks, and Cloudflare stays a last-resort text fallback.
      score += tier === 1 ? 420 : 90;
      if (key.provider === "cloudflare") score -= 260;

      // 2b. Strongly demote slow 400B-550B+ preview models & thinking queues on interactive/compose paths
      if (slowMega) {
        score -= isGrowthOrOperator ? 600 : input.taskType === "smart" ? 180 : 320;
      } else if (FAST_RESPONSIVE_MODEL_RE.test(model.id)) {
        score += input.taskType === "fast" ? 85 : 75;
      }

      // 2c. Free-tier TPM protection. Groq's 8K input-tokens-per-minute budget
      // cannot carry Growth Advisor / Research / Compose payloads, so large
      // requests prefer Google + Cerebras and only fall to Groq for failover.
      // Short snappy turns (< 2K estimated tokens) prefer Groq's low latency.
      const heavyPayload = (input.estimatedTokens ?? 0) > 2_000;
      if (key.provider === "groq") score += heavyPayload ? -140 : 60;
      if (heavyPayload && ["google", "cerebras", "sambanova", "mistral", "cohere"].includes(key.provider)) {
        score += 110;
      }
      if (key.provider === "groq" || key.provider === "google") {
        if (
          !model.capabilities.reasoning &&
          /(flash\b|gpt-oss-(?:20b|120b)|qwen3?|llama-3\.3-70b|llama-3\.1-8b)/i.test(model.id)
        ) {
          score += 50;
        }
      }
      if (model.capabilities.reasoning && (input.taskType === "fast" || Boolean(input.feature?.startsWith("compose")))) {
        score -= 80;
      }

      // 3. Native Google Search grounding priority only when key has not rejected free-tier grounding
      if (input.requiresGrounding) {
        if (key.provider === "google" && model.capabilities.grounding && !isGoogleGroundingBlocked(key.id)) {
          score += 500;
        }
      }

      // 3b. Observed latency: a genuinely fast healthy model outranks a slow one.
      const observedLatency = latencyEwma.get(`${key.id}:${model.id}`);
      if (observedLatency) {
        const divisor = input.taskType === "fast" ? 60 : 150;
        score -= Math.min(90, Math.round(observedLatency / divisor));
      }

      // 3c. Observed outcomes: proven success outranks repeated failure.
      const outcome = outcomeEwma.get(`${key.id}:${model.id}`);
      if (outcome && outcome.samples >= 3) {
        score += Math.round((outcome.ewma - 0.5) * 360);
      }

      // 4. Task-seat alignment (smart / balanced / fast)
      if (model.seats.includes(input.taskType)) {
        score += 90;
        if (model.seats[0] === input.taskType) score += 25;
      }

      // 5. Strategy weights
      const strat: RoutingStrategy = input.settings.strategy;
      if (strat === "smartest") {
        if (model.seats.includes("smart")) score += 60;
        if (model.capabilities.reasoning && !slowMega) score += 25;
        if (SMART_PROVIDERS.has(key.provider)) score += 15;
      } else if (strat === "fastest") {
        if (model.seats.includes("fast")) score += 60;
        if (FAST_PROVIDERS.has(key.provider)) score += 45;
      } else if (strat === "reliable") {
        score += Math.max(0, 60 - key.cooldownStep * 25);
        if (!model.capabilities.reasoning) score += 10; // non-thinking models have lower empty-stream rate
      } else {
        // balanced
        score += Math.max(0, 35 - key.cooldownStep * 15);
        if (model.seats.includes(input.taskType)) score += 20;
        if (FAST_PROVIDERS.has(key.provider)) score += 20;
      }

      // 5. Explicit Admin fallbackChain boost when defined
      const chainIdx = input.settings.fallbackChain.findIndex(
        (c) => c.provider === key.provider && c.model === model.id,
      );
      if (chainIdx >= 0) {
        score += Math.max(10, 75 - chainIdx * 8);
      }

      candidates.push({
        key,
        model,
        lowHeadroom: headroom.lowHeadroom,
        utilization: headroom.utilization,
        score,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}
