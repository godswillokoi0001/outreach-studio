import type { FunctionDeclaration, Schema } from "@google/genai";
import type { AgentContent, AgentFunctionCall } from "../agent-meta";
import { maskSecret, validateApiKeyInput } from "../key-vault";
import {
  dispatchProviderCall,
  fetchProviderCatalogModels,
  GatewayProviderError,
  parseJsonWithRescue,
  type AdapterMessage,
} from "./providers";
import {
  isGoogleGroundingBlocked,
  markGoogleGroundingBlocked,
  MAX_AUTO_ATTEMPTS,
  quarantineCandidateModel,
  rankPoolCandidates,
  recordCandidateFailure,
  recordCandidateLatency,
  recordCandidateSuccess,
  recordKeyUsageHit,
  recoverExpiredCooldowns,
  getSoonestCooldownRemainingMs,
  describeProviderAvailability,
  keyBlockedReason,
} from "./router";
import {
  estimateRequestInputTokens,
  getBudgetProfile,
  resolveInputTokenCap,
  shouldDisableThinking,
} from "./budget";
import { WebSearchService } from "../search/webSearch";
import {
  appendAiExecutionLog,
  decryptStoredGatewayKey,
  getAdminAiSettings,
  getUserAiSettings,
  listAdminAiKeys,
  listUserAiKeys,
  quarantineAdminKeyModel,
} from "./store";
import {
  classifyAiFailure,
  dominantPoolErrorClass,
  isNonRetryableAiErrorClass,
  poolFailureRetryable,
  type AiErrorClass,
} from "./error-class";
import {
  GEMINI_CURRENT_MODELS,
  getProviderMeta,
  normalizeGatewayProviderId,
  normalizeModelId,
  type GatewayModelConfig,
  type GatewayProviderId,
  type GatewayReceipt,
  type TaskSeat,
} from "./types";

const MAX_TRANSIENT_COOLDOWN_MS = 120_000;
/** A burst cooldown this short is worth waiting out silently. */
/**
 * Interleave candidates provider-by-provider (A,B,C,A,B,C) so a burst on one
 * provider cannot consume every attempt while healthy peers sit untried.
 */
function diversifyProviders<T extends { key: { provider: string } }>(candidates: T[]): T[] {
  const byProvider = new Map<string, T[]>();
  for (const candidate of candidates) {
    const list = byProvider.get(candidate.key.provider) ?? [];
    list.push(candidate);
    byProvider.set(candidate.key.provider, list);
  }
  const ordered: T[] = [];
  let added = true;
  while (added) {
    added = false;
    for (const list of byProvider.values()) {
      const next = list.shift();
      if (next) {
        ordered.push(next);
        added = true;
      }
    }
  }
  return ordered;
}

/**
 * Hard ceiling per provider attempt: a stalled socket aborts, then we hop.
 * NVIDIA NIM serves some instruct models well past 10s, so it gets the full
 * 20s window instead of being timed out while its answer is still coming.
 */
const MAX_HOP_TIMEOUT_MS = 20_000;
const NVIDIA_HOP_TIMEOUT_MS = 20_000;

/** Upstream wording for a model that no longer exists. */
const RETIRED_MODEL_RE =
  /no longer available|deprecated|shut down|decommissioned|has been retired|model (?:was |has been )?retired/i;

/**
 * Never hand a raw upstream error to a chat bubble. The full technical detail
 * is already written to ai_execution_logs for Admin; the user gets one calm,
 * actionable line.
 */
export function sanitizeGatewayErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (/402|billing|payment required|insufficient.*(?:credit|balance|funds)|no resource package|top.?up/i.test(raw)) {
    return "The AI provider rejected this key for billing. An administrator needs to check the provider account.";
  }
  if (/rate limit|quota|too many requests|429/i.test(raw)) {
    return "The AI service is briefly rate limited. Please try again in a moment.";
  }
  if (/timed out|timeout|504/i.test(raw)) {
    return "The AI service is taking longer than usual. Please try again in a moment.";
  }
  if (/no longer available|deprecated|not found|decommissioned|404/i.test(raw)) {
    return "A configured AI model was retired and has been replaced automatically. Please try again.";
  }
  if (/api key|unauthor|forbidden|401|403/i.test(raw)) {
    return "The AI provider rejected this request. An administrator needs to check the platform key.";
  }
  return "The AI service could not complete this request. Please try again in a moment.";
}

export interface GatewayHop {
  keyId: string;
  provider: string;
  model: string;
  status: number;
  reason: string;
  /** Taxonomy class for this hop; drives the pool error's retryable verdict. */
  errorClass?: AiErrorClass;
}

const PROVIDER_LABELS: Record<string, string> = {
  google: "Google",
  cerebras: "Cerebras",
  groq: "Groq",
  nvidia: "NVIDIA",
  cloudflare: "Cloudflare",
  openrouter: "OpenRouter",
  zhipu: "Z.ai",
  openai: "OpenAI",
  sambanova: "SambaNova",
  mistral: "Mistral",
  cohere: "Cohere",
  huggingface: "Hugging Face",
  together: "Together AI",
  fireworks: "Fireworks AI",
  deepinfra: "DeepInfra",
  anthropic: "Anthropic",
};

/**
 * Turn the per-hop record of a failed request into one actionable sentence.
 * "The AI service could not complete this request" tells the user nothing; the
 * actual cause (all keys rate limited / structured JSON rejected / timeouts)
 * does, and it never leaks raw provider payloads.
 */
export function summarizeProviderStates(
  keys: Parameters<typeof describeProviderAvailability>[0],
  hops: GatewayHop[] = [],
  /** Why a "ready" provider was still filtered out of the candidate pool. */
  skips?: Map<string, string>,
): string {
  const rows = describeProviderAvailability(keys);
  return rows
    .map((row) => {
      const label = PROVIDER_LABELS[row.provider] ?? row.provider;
      if (row.state === "ready") {
        // Never say "ready" with no explanation when it was dropped anyway.
        const skip = skips?.get(row.provider);
        if (skip) return `${label}: skipped (${skip})`;
        // Hops exist but this ready provider was never attempted: say so
        // instead of implying the gateway ignored a healthy provider.
        const attempted = hops.some((h) => h.provider === row.provider);
        if (hops.length > 0 && !attempted) return `${label}: not tried (time budget)`;
        return `${label}: ready`;
      }
      if (
        row.state === "paused" ||
        row.state === "auth error" ||
        row.state === "billing blocked" ||
        row.state === "quota exhausted" ||
        row.state === "billing/auth blocked"
      ) {
        return `${label}: ${row.state}`;
      }
      const hop = hops.find((h) => h.provider === row.provider);
      if (hop) {
        if (hop.status === 429) return `${label}: 429`;
        if (hop.status === 413) return `${label}: 413`;
        if (hop.status === 504 || hop.status === 408) return `${label}: timeout`;
        if (hop.status === 401 || hop.status === 403) return `${label}: auth`;
        if (hop.status > 0) return `${label}: ${hop.status}`;
      }
      return `${label}: cooling down`;
    })
    .join(" · ");
}

export function summarizeGatewayFailure(
  hops: GatewayHop[],
  opts: {
    keyCount?: number;
    soonestCooldownMs?: number | null;
    providerStates?: string;
  } = {},
): string {
  const hopClasses = hops.map((h) => h.errorClass).filter((c): c is AiErrorClass => Boolean(c));
  if (hopClasses.length > 0 && hopClasses.length === hops.length && !poolFailureRetryable(hopClasses)) {
    // Every attempted provider hit a billing/auth wall. "Click Retry" would
    // be a lie: nothing changes until a human fixes billing or the key.
    return dominantPoolErrorClass(hopClasses) === "billing_restricted"
      ? "AI provider billing is blocked on every configured key. An administrator needs to check the provider account before this can run again."
      : "Every configured AI key failed authentication. An administrator needs to replace the invalid key before this can run again.";
  }
  if (opts.providerStates) {
    return `${opts.providerStates} — click Retry.`;
  }
  if (hops.length === 0) return "The AI service could not complete this request. Please try again in a moment.";
  const providers = Array.from(new Set(hops.map((h) => PROVIDER_LABELS[h.provider] ?? h.provider)));
  const across = providers.join(" & ");
  const isRate = (h: GatewayHop) => h.status === 429 || /rate limit|quota|too many requests/i.test(h.reason);
  const isJson = (h: GatewayHop) =>
    /json|parse|structured|empty (?:subject|body|completion|rewrite|response)/i.test(h.reason);
  const isTimeout = (h: GatewayHop) =>
    h.status === 504 || h.status === 408 || /timed out|timeout|aborted|abort/i.test(h.reason);
  const rate = hops.filter(isRate);
  const json = hops.filter(isJson);
  const timeout = hops.filter(isTimeout);
  const keys = opts.keyCount ?? new Set(hops.map((h) => h.keyId)).size;

  if (rate.length === hops.length) {
    return `All ${Math.max(1, keys)} active AI keys hit rate limits — click Retry.`;
  }
  if (json.length === hops.length) {
    return `Structured JSON failed across ${across} — click Retry.`;
  }
  if (timeout.length === hops.length) {
    return `${across} timed out on ${hops.length} attempt${hops.length === 1 ? "" : "s"} — click Retry.`;
  }
  if (rate.length + timeout.length === hops.length) {
    return `${hops.length} AI attempts across ${across} were rate limited or timed out — click Retry.`;
  }
  return `Tried ${hops.length} AI attempt${hops.length === 1 ? "" : "s"} across ${across}; none returned a usable answer — click Retry.`;
}

export class LLMGatewayError extends Error {
  status: number;
  code: string;
  receipt?: GatewayReceipt;
  canFallbackToSystemAuto?: boolean;
  /** True when the client may safely refresh automatically instead of failing. */
  retryable?: boolean;
  /** Soonest automatic recovery window, so the client can back off honestly. */
  retryAfterMs?: number | null;
  /** Per-provider state line ("Groq: cooling down · NVIDIA: ready ..."). */
  providerSummary?: string;
  /** Taxonomy class so outer retry layers never re-derive it from wording. */
  errorClass?: AiErrorClass;

  constructor(
    message: string,
    opts: {
      status?: number;
      code?: string;
      receipt?: GatewayReceipt;
      canFallbackToSystemAuto?: boolean;
      retryable?: boolean;
      retryAfterMs?: number | null;
      providerSummary?: string;
      errorClass?: AiErrorClass;
    } = {},
  ) {
    super(message);
    this.name = "LLMGatewayError";
    this.status = opts.status ?? 500;
    this.code = opts.code ?? "LLM_GATEWAY_ERROR";
    this.receipt = opts.receipt;
    this.canFallbackToSystemAuto = opts.canFallbackToSystemAuto;
    this.retryable = opts.retryable;
    this.retryAfterMs = opts.retryAfterMs ?? null;
    this.providerSummary = opts.providerSummary;
    this.errorClass = opts.errorClass;
  }
}

export interface GatewayRequest {
  ownerId: string;
  taskType: TaskSeat;
  feature?: string;
  systemPrompt?: string;
  messages: AdapterMessage[];
  temperature?: number;
  maxTokens?: number;
  responseFormat?: "text" | "json";
  schema?: Schema;
  tools?: FunctionDeclaration[];
  agentContents?: AgentContent[];
  useGrounding?: boolean;
  searchQuery?: string;
  requiresVision?: boolean;
  /**
   * Providers that already failed this operation on an outer retry attempt.
   * They are skipped when a healthy alternative exists, so attempt 2 is a real
   * provider rotation instead of the same dead endpoint again.
   */
  avoidProviders?: string[];
  /** Durable job that owns this call (research job, rewrite job, ...). */
  jobId?: string | null;
}

export interface GatewayTextResult {
  text: string;
  receipt: GatewayReceipt;
}

export interface GatewayJsonResult<T> {
  data: T;
  receipt: GatewayReceipt;
}

export interface GatewayGroundedJsonResult<T> {
  data: T;
  groundingUrls: { uri: string; title: string }[];
  receipt: GatewayReceipt;
}

export interface GatewayAgentTurnResult {
  text: string;
  functionCalls: AgentFunctionCall[];
  modelContent: AgentContent;
  modelUsed: string;
  receipt: GatewayReceipt;
}

async function runPooledAutoFailover<T>(input: {
  req: GatewayRequest;
  startedAt: number;
  requestedMode: "system_auto" | "byok";
  requestedModel: string | null;
  fallbackUsedFromByok: boolean;
  initialHops: number;
  parseResult: (raw: Awaited<ReturnType<typeof dispatchProviderCall>>) => T;
}): Promise<{ parsed: T; raw: Awaited<ReturnType<typeof dispatchProviderCall>>; receipt: GatewayReceipt }> {
  const [adminSettings, storedAdminKeys] = await Promise.all([
    getAdminAiSettings(),
    listAdminAiKeys(),
  ]);
  // Strict paused-key exclusion at the very first query step: a disabled key
  // must never rank, never be retried, and never contribute to a cooldown wait
  // or a provider-state summary (that is what produced the "116s" stall).
  // Half-open recovery before every request: an expired cooldown must never
  // keep a healthy provider out of the rotation until an admin resets it.
  recoverExpiredCooldowns(storedAdminKeys);
  const adminKeys = storedAdminKeys.filter((key) => key.enabled);

  // Input-only estimate: context checks and the free-tier ITPM pre-flight both
  // care about what we send, not the output budget we ask for.
  const estimatedTokens = estimateRequestInputTokens(input.req);
  const budget = getBudgetProfile(input.req.feature);
  const disableThinking = shouldDisableThinking(input.req.feature, input.req.taskType);

  const wantsTools = Boolean(input.req.tools && input.req.tools.length > 0);
  const baseRankInput = {
    keys: adminKeys,
    settings: adminSettings,
    taskType: input.req.taskType,
    requiresVision: input.req.requiresVision,
    requiresGrounding: input.req.useGrounding,
    estimatedTokens,
    feature: input.req.feature,
  };
  // Honest diagnostics: every provider/model dropped before an attempt records
  // why, so a "ready" provider can never be silently filtered out.
  const skipReasons = new Map<string, string>();
  const recordSkip = (info: { provider: string; modelId: string; reason: string }) => {
    if (skipReasons.has(info.provider)) return;
    skipReasons.set(info.provider, info.modelId ? `${info.modelId} — ${info.reason}` : info.reason);
  };
  const rankWith = (extra: { requiresTools?: boolean; widen?: boolean; ignoreInputCap?: boolean }) =>
    rankPoolCandidates({ ...baseRankInput, onSkip: recordSkip, ...extra });

  // Pass 1 — strict: ideal seat + native capabilities + curated allowlist.
  let ranked = rankWith({ requiresTools: wantsTools });
  // Strict tool seats must not dead-end: relax the tool requirement to the
  // highest-capacity healthy general model instead of returning
  // "No tool-capable AI model …" while healthy Google keys sit idle.
  let toolsRelaxed = false;
  if (ranked.length === 0 && wantsTools) {
    ranked = rankWith({ requiresTools: false });
    toolsRelaxed = ranked.length > 0;
  }
  // Pass 2 — seat/allowlist widening: a ready key's saved chat model is admitted
  // even when it is not in the curated allowlist.
  if (ranked.length === 0) {
    ranked = rankWith({ requiresTools: false, widen: true });
    // Widened candidates were ranked without the tool flag: never send tools.
    if (ranked.length > 0) toolsRelaxed = true;
  }
  // Pass 3 — capability downgrade: free-tier ITPM caps and tool payloads no
  // longer disqualify a ready provider; JSON is enforced by prompt + repair.
  let inputCapRelaxed = false;
  if (ranked.length === 0) {
    ranked = rankWith({ requiresTools: false, widen: true, ignoreInputCap: true });
    inputCapRelaxed = ranked.length > 0;
    if (ranked.length > 0) toolsRelaxed = true;
  }

  // No cooldown is slept through inside the request: the caller owns waiting.
  // When every provider is cooling down the structured error below carries
  // `retryable` + `retryAfterMs`, and the outer 8-attempt runner waits.

  if (ranked.length === 0) {
    // Never claim one paused key's cooldown is the pool's state: report the
    // exact provider mix that made this request impossible.
    const providerStates =
      adminKeys.length > 0 ? summarizeProviderStates(adminKeys, [], skipReasons) : "";
    const enabledKeys = adminKeys.filter((k) => k.enabled);
    const soonestMs = enabledKeys.length > 0 ? getSoonestCooldownRemainingMs(adminKeys) : null;
    const shortWait =
      enabledKeys.length > 0 &&
      soonestMs !== null &&
      soonestMs <= MAX_TRANSIENT_COOLDOWN_MS &&
      describeProviderAvailability(adminKeys).every(
        (row) => row.state === "paused" || row.state === "auth error" || row.state === "cooling down",
      );
    // Why the pool is empty decides retryability. A billing/auth wall, paused
    // keys or a capability filter will reject the identical retry too; only
    // a real cooldown clearing soon is worth an automatic retry.
    const allBillingOrAuth =
      enabledKeys.length > 0 &&
      enabledKeys.every((k) => k.healthStatus === "billing_blocked" || k.healthStatus === "invalid");
    const anyBilling = enabledKeys.some((k) => k.healthStatus === "billing_blocked");
    const transientWait =
      soonestMs !== null &&
      soonestMs <= MAX_TRANSIENT_COOLDOWN_MS &&
      enabledKeys.some(
        (k) =>
          k.healthStatus === "cooldown" ||
          k.healthStatus === "rate_limited" ||
          k.healthStatus === "quota_exhausted",
      );
    const poolErrorClass: AiErrorClass =
      adminKeys.length === 0
        ? "provider_unavailable"
        : allBillingOrAuth
          ? anyBilling
            ? "billing_restricted"
            : "invalid_credentials"
          : transientWait || shortWait
            ? "rate_limited"
            : "provider_unavailable";
    const poolRetryable = !allBillingOrAuth && (transientWait || shortWait);
    const errMsg =
      adminKeys.length === 0
        ? "No platform AI provider keys are configured yet. Ask an administrator to add free-tier or paid keys in Admin \u2192 AI Engine, or add your own key in Settings."
        : allBillingOrAuth
          ? anyBilling
            ? `AI provider billing is blocked on every enabled key (${providerStates}). An administrator needs to check the provider account before this can run again.`
            : `Every enabled AI key failed authentication (${providerStates}). An administrator needs to replace the invalid key before this can run again.`
          : shortWait || transientWait
            ? `All enabled AI providers are cooling down (${providerStates}) \u2014 click Retry in a moment.`
            : `No enabled AI provider could take this request (${providerStates}). Enable another provider, unpause a key, or try a smaller request.`;

    const failReceipt: GatewayReceipt = {
      ownerId: input.req.ownerId,
      taskType: input.req.taskType,
      feature: input.req.feature || input.req.taskType,
      requestedMode: input.requestedMode,
      requestedModel: input.requestedModel,
      actualProvider: "google",
      actualKeyId: "none",
      actualModel: "none",
      fallbackHops: input.initialHops,
      fallbackUsed: input.fallbackUsedFromByok,
      grounded: false,
      latencyMs: Date.now() - input.startedAt,
      status: "failed",
      errorSummary: errMsg,
      errorClass: poolErrorClass,
      retryCount: 0,
      jobId: input.req.jobId ?? null,
      fallbackSucceeded: false,
    };
    void appendAiExecutionLog(failReceipt).catch((logErr) => {
      console.warn("[llm-gateway] AI execution log write failed", logErr instanceof Error ? logErr.message : logErr);
    });
    throw new LLMGatewayError(errMsg, {
      status:
        adminKeys.length === 0
          ? 503
          : allBillingOrAuth
            ? anyBilling
              ? 402
              : 401
            : poolRetryable
              ? 429
              : 503,
      code:
        adminKeys.length === 0
          ? "NO_PLATFORM_KEYS"
          : allBillingOrAuth
            ? "POOL_BILLING_OR_AUTH_BLOCKED"
            : poolRetryable
              ? "RATE_LIMIT_RESETS_SHORTLY"
              : "ALL_KEYS_EXHAUSTED",
      receipt: failReceipt,
      retryable: poolRetryable,
      retryAfterMs: poolRetryable ? soonestMs : null,
      providerSummary: providerStates,
      errorClass: poolErrorClass,
    });
  }

  let lastErr: unknown = null;
  // Attempts and skips are counted separately: skipping a benched or cooling
  // candidate must never consume the failover budget.
  let attempts = 0;
  const triedKeys = new Set<string>();
  // Failure count per key: one key with several unusable models must not eat
  // every attempt while other healthy keys go untried.
  const keyFailures = new Map<string, number>();
  const hasMultipleKeys = new Set(ranked.map((c) => c.key.id)).size > 1;
  const MAX_FAILURES_PER_KEY = 3;
  // Exact per-hop record: drives the actionable error sentence and the log.
  const hops: GatewayHop[] = [];

  const maxAttempts = Math.min(MAX_AUTO_ATTEMPTS, budget.maxAttempts);
  // Round-robin the ranked list so attempt #2 is a DIFFERENT provider whenever
  // another healthy one exists, without wasting loop iterations (that is what
  // previously let one provider eat the whole failover budget).
  ranked = diversifyProviders(ranked);
  // Rotate away from providers a previous attempt already exhausted, but only
  // when a healthy alternative exists — never dead-end on a rotation hint.
  const avoidProviders = new Set(
    (input.req.avoidProviders ?? []).map((provider) => String(provider).trim().toLowerCase()).filter(Boolean),
  );
  if (avoidProviders.size > 0) {
    const rotated = ranked.filter((candidate) => !avoidProviders.has(String(candidate.key.provider).toLowerCase()));
    if (rotated.length > 0) ranked = rotated;
  }
  // Every ready provider is attempted; there is no artificial "four providers
  // then give up" ceiling. Only the request's real time/attempt budget stops
  // the loop, so a healthy provider is never reported "ready" while unused.
  for (let i = 0; i < ranked.length && attempts < maxAttempts; i++) {
    const elapsed = Date.now() - input.startedAt;
    const budgetLeft = budget.wallMs - elapsed;
    if (attempts >= 1 && budgetLeft < 3_000) {
      break;
    }

    const candidate = ranked[i];
    if (hasMultipleKeys && (keyFailures.get(candidate.key.id) ?? 0) >= MAX_FAILURES_PER_KEY) {
      continue;
    }
    const trySig = `${candidate.key.id}:${candidate.model.id}`;
    if (triedKeys.has(trySig)) continue;
    // ITPM/context pre-flight: skip before the call, so no quota is spent and
    // no key or model goes on cooldown for a payload it cannot accept.
    const inputCap = resolveInputTokenCap(candidate.key.provider, candidate.model.id, candidate.model.maxInputTokens);
    // Only enforced when this pool came from the strict passes: a widened pool
    // exists precisely because those caps filtered every ready provider out.
    if (!inputCapRelaxed && inputCap && estimatedTokens > inputCap) continue;
    triedKeys.add(trySig);
    attempts += 1;

    let decryptedKey = "";
    try {
      decryptedKey = decryptStoredGatewayKey(candidate.key.encryptedKey);
    } catch (decErr) {
      lastErr = decErr;
      continue;
    }
    if (!decryptedKey) continue;

    recordKeyUsageHit(candidate.key.id);

    const remainingMs = Math.max(3_000, budget.wallMs - (Date.now() - input.startedAt));
    const heavyScoringJson =
      input.req.responseFormat === "json" &&
      (input.req.feature === "growth_execute_score" ||
        input.req.feature === "growth_advisor" ||
        input.req.taskType === "smart");
    const baseAttemptTimeout = heavyScoringJson ? Math.max(budget.attemptMs, 14_000) : budget.attemptMs;
    // NVIDIA gets a realistic window even on interactive seats; other
    // providers keep the tighter seat budget.
    const targetAttemptTimeout =
      candidate.key.provider === "nvidia"
        ? Math.max(baseAttemptTimeout, NVIDIA_HOP_TIMEOUT_MS)
        : baseAttemptTimeout;
    // Crisp per-hop ceiling: a stalled socket must never hang the whole request.
    const attemptTimeout = Math.min(
      remainingMs,
      targetAttemptTimeout,
      candidate.key.provider === "nvidia" ? NVIDIA_HOP_TIMEOUT_MS : MAX_HOP_TIMEOUT_MS,
    );
    const attemptStarted = Date.now();

    // Non-Google providers cannot run Google Search grounding natively; also skip keys where free-tier rejected grounding
    const isGoogleGrounding =
      Boolean(input.req.useGrounding) &&
      candidate.key.provider === "google" &&
      Boolean(candidate.model.capabilities.grounding) &&
      !isGoogleGroundingBlocked(candidate.key.id);

    const degradedSystemPrompt =
      input.req.useGrounding && !isGoogleGrounding
        ? `${input.req.systemPrompt ?? ""}\n\nNote: Live web search grounding is unavailable on this model. Rely strictly on verified user/context facts supplied below and never fabricate URLs.`
        : input.req.systemPrompt;

    try {
      const raw = await dispatchProviderCall({
        cfg: {
          provider: candidate.key.provider,
          model: candidate.model.id,
          apiKey: decryptedKey,
          accountId: candidate.key.accountId,
          baseUrl: candidate.key.baseUrl,
        },
        systemPrompt: degradedSystemPrompt,
        messages: input.req.messages,
        temperature: input.req.temperature,
        maxTokens: input.req.maxTokens,
        responseFormat: input.req.responseFormat,
        schema: input.req.schema,
        tools: toolsRelaxed ? undefined : input.req.tools,
        agentContents: input.req.agentContents,
        useGrounding: isGoogleGrounding,
        timeoutMs: attemptTimeout,
        disableThinking,
        feature: input.req.feature,
      });

      const parsed = input.parseResult(raw);
      recordCandidateSuccess(candidate.key, candidate.model.id);
      recordCandidateLatency(candidate.key.id, candidate.model.id, Date.now() - attemptStarted);

      const receipt: GatewayReceipt = {
        ownerId: input.req.ownerId,
        taskType: input.req.taskType,
        feature: input.req.feature || input.req.taskType,
        requestedMode: input.requestedMode,
        requestedModel: input.requestedModel,
        actualProvider: candidate.key.provider,
        actualKeyId: candidate.key.id,
        actualModel: candidate.model.id,
        // Hops count real upstream attempts, not skipped/benched candidates.
        fallbackHops: input.initialHops + Math.max(0, attempts - 1),
        fallbackUsed: input.fallbackUsedFromByok || i > 0,
        grounded: raw.grounded,
        groundingSource: raw.grounded ? "google_search" : null,
        latencyMs: Date.now() - input.startedAt,
        status: "success",
        errorClass: "none",
        retryCount: Math.max(0, attempts - 1),
        jobId: input.req.jobId ?? null,
        fallbackSucceeded: input.fallbackUsedFromByok || i > 0,
      };
      void appendAiExecutionLog(receipt).catch((logErr) => {
        console.warn("[llm-gateway] AI execution log write failed", logErr instanceof Error ? logErr.message : logErr);
      });
      return { parsed, raw, receipt };
    } catch (err) {
      lastErr = err;
      const gErr =
        err instanceof GatewayProviderError
          ? err
          : new GatewayProviderError(err instanceof Error ? err.message : String(err), {
              status: 502,
              retryable: true,
            });
      if (isGoogleGrounding && (gErr.status === 400 || gErr.status === 403 || /search|grounding|billing|permission/i.test(gErr.message))) {
        markGoogleGroundingBlocked(candidate.key.id);
      }
      // Only explicit retired/decommissioned wording (or 410 Gone) permanently
      // quarantines a model. Generic 404/not-found can be a transient catalog
      // or free-tier availability blip — especially NVIDIA/OpenRouter — so it
      // gets a short per-model cooldown and failover, never permanent disable.
      if (gErr.status === 410 || RETIRED_MODEL_RE.test(gErr.message)) {
        quarantineCandidateModel(candidate.key.id, candidate.model.id);
        void quarantineAdminKeyModel(candidate.key.id, candidate.model.id).catch((quarantineErr) => {
          console.warn("[llm-gateway] retired-model quarantine write failed", quarantineErr instanceof Error ? quarantineErr.message : quarantineErr);
        });
      }
      recordCandidateFailure(candidate.key, candidate.model.id, gErr);
      const hopReason = (gErr.message || "").replace(/\s+/g, " ").slice(0, 160);
      const hopErrorClass = classifyAiFailure({
        status: gErr.status,
        message: gErr.message,
        authFailed: gErr.authFailed,
        billingExhausted: gErr.creditsExhausted,
        quotaExhausted: gErr.dailyQuotaExhausted,
        rateLimited: gErr.rateLimited,
        modelNotFound: gErr.modelNotFound,
        modelUnsupported: gErr.modelUnsupported,
      });
      hops.push({
        keyId: candidate.key.id,
        provider: candidate.key.provider,
        model: candidate.model.id,
        status: gErr.status,
        reason: hopReason,
        errorClass: hopErrorClass,
      });
      // One receipt per hop, so Admin can see exactly which provider rejected
      // the request and why instead of only the final collapsed failure.
      void appendAiExecutionLog({
        ownerId: input.req.ownerId,
        taskType: input.req.taskType,
        feature: input.req.feature || input.req.taskType,
        requestedMode: input.requestedMode,
        requestedModel: input.requestedModel,
        actualProvider: candidate.key.provider,
        actualKeyId: candidate.key.id,
        actualModel: candidate.model.id,
        fallbackHops: input.initialHops + Math.max(0, attempts - 1),
        fallbackUsed: input.fallbackUsedFromByok || i > 0,
        grounded: false,
        latencyMs: Date.now() - attemptStarted,
        status: "failed",
        // Include the upstream body so a 400 is diagnosable from Admin alone.
        errorSummary: `${candidate.key.provider}/${candidate.model.id} ${gErr.status}: ${hopReason}${
          gErr.providerBody ? ` | body: ${gErr.providerBody}` : ""
        }`.slice(0, 300),
        errorClass: hopErrorClass,
        retryCount: Math.max(0, attempts - 1),
        jobId: input.req.jobId ?? null,
        fallbackSucceeded: false,
      } as GatewayReceipt).catch((logErr) => {
        console.warn("[llm-gateway] AI execution log write failed", logErr instanceof Error ? logErr.message : logErr);
      });
      // On upstream timeout (504), immediately skip remaining models on this stalled provider key in this request
      keyFailures.set(
        candidate.key.id,
        gErr.status === 504 && hasMultipleKeys ? MAX_FAILURES_PER_KEY : (keyFailures.get(candidate.key.id) ?? 0) + 1,
      );

      // A model that refuses this request shape (tools, multi-turn, vision) is a
      // per-model limitation: bench it and let the next healthy key answer.
      if (gErr.modelUnsupported) continue;

      // A 400 never stops the loop while another distinct provider is ready.
      // "Invalid argument" is model-specific far more often than it is a
      // request-wide defect, and aborting here is what surfaced
      // "Google: 400 · NVIDIA: ready · Cloudflare: ready …".
      // Brief jittered pause (600-1,500ms) before hopping to a distinct
      // provider, so a burst on one endpoint is not hammered in a tight loop.
      const budgetLeft = budget.wallMs - (Date.now() - input.startedAt);
      if (gErr.retryable && attempts < maxAttempts && budgetLeft > 4_000) {
        const jitterMs = 600 + Math.floor(Math.random() * 900);
        await new Promise((resolve) => setTimeout(resolve, Math.min(jitterMs, budgetLeft - 3_000)));
      }
    }
  }

  // Every attempt failed inside this request's wall budget. The retryable
  // verdict is derived from the hop classes: transient hops may recover and
  // the caller's runner waits outside the serverless request; a pool where
  // every hop hit billing/auth is a wall no automatic retry can cross.
  const hopClasses = hops.map((hop) => hop.errorClass).filter((c): c is AiErrorClass => Boolean(c));
  const poolRetryable = poolFailureRetryable(hopClasses);
  const poolErrorClass = dominantPoolErrorClass(hopClasses);

  const soonestCooldown = hops.length > 0 ? getSoonestCooldownRemainingMs(adminKeys) : null;
  const finalErrMsg = summarizeGatewayFailure(hops, {
    keyCount: new Set(hops.map((hop) => hop.keyId)).size,
    soonestCooldownMs: soonestCooldown,
    // Pass the recorded skip reasons so a provider dropped for a tool-shape
    // limit is reported as such, not guessed as a time-budget skip.
    providerStates: summarizeProviderStates(adminKeys, hops, skipReasons),
  });
  const hopSummary = hops
    .map((hop) => `${hop.provider}/${hop.model}:${hop.status} ${hop.reason}`)
    .join(" | ")
    .slice(0, 1_500);
  const failReceipt: GatewayReceipt = {
    ownerId: input.req.ownerId,
    taskType: input.req.taskType,
    feature: input.req.feature || input.req.taskType,
    requestedMode: input.requestedMode,
    requestedModel: input.requestedModel,
    actualProvider: "google",
    actualKeyId: "exhausted",
    actualModel: "exhausted",
    fallbackHops: input.initialHops + Math.max(0, attempts - 1),
    fallbackUsed: input.fallbackUsedFromByok || attempts > 1,
    grounded: false,
    latencyMs: Date.now() - input.startedAt,
    status: "failed",
    errorSummary: hopSummary ? `${finalErrMsg} [${hopSummary}]` : finalErrMsg,
    errorClass: poolErrorClass,
    retryCount: Math.max(0, attempts - 1),
    jobId: input.req.jobId ?? null,
    fallbackSucceeded: false,
  };
  void appendAiExecutionLog(failReceipt).catch((logErr) => {
    console.warn("[llm-gateway] AI execution log write failed", logErr instanceof Error ? logErr.message : logErr);
  });

  throw new LLMGatewayError(finalErrMsg, {
    status: poolRetryable
      ? lastErr instanceof GatewayProviderError
        ? lastErr.status
        : 502
      : poolErrorClass === "billing_restricted"
        ? 402
        : 401,
    code: poolRetryable ? "POOL_FAILOVER_EXHAUSTED" : "POOL_BILLING_OR_AUTH_BLOCKED",
    receipt: failReceipt,
    retryable: poolRetryable,
    retryAfterMs: poolRetryable ? soonestCooldown : null,
    providerSummary: summarizeProviderStates(adminKeys, hops, skipReasons),
    errorClass: poolErrorClass,
  });
}

async function executeGatewayCore<T>(
  req: GatewayRequest,
  parseResult: (raw: Awaited<ReturnType<typeof dispatchProviderCall>>) => T,
): Promise<{ parsed: T; raw: Awaited<ReturnType<typeof dispatchProviderCall>>; receipt: GatewayReceipt }> {
  const startedAt = Date.now();
  const userSettings = await getUserAiSettings(req.ownerId);

  // Strict Precedence Path 1: User BYOK mode
  if (userSettings.mode === "byok") {
    const userKeys = await listUserAiKeys(req.ownerId);
    const chosenKey =
      (userSettings.activeKeyId
        ? userKeys.find((k) => k.id === userSettings.activeKeyId)
        : undefined) ??
      (userSettings.activeProvider
        ? userKeys.find((k) => k.provider === userSettings.activeProvider)
        : undefined) ??
      userKeys[0];

    const provider = chosenKey?.provider ?? userSettings.activeProvider ?? null;
    const meta = provider ? getProviderMeta(provider) : null;
    // The saved model may belong to a previously selected key/provider. Never
    // call this key with a model it does not own.
    const rawPreferred = (userSettings.activeModel ?? "").trim();
    const normalizedPreferred = rawPreferred
      ? normalizeModelId(provider ?? "google", rawPreferred)
      : "";
    const model =
      (normalizedPreferred &&
      chosenKey?.models.some((m) => normalizeModelId(provider ?? "google", m.id) === normalizedPreferred)
        ? normalizedPreferred
        : "") ||
      (rawPreferred && chosenKey?.models.some((m) => m.id === rawPreferred) ? rawPreferred : "") ||
      chosenKey?.models.find((m) => m.enabled)?.id ||
      meta?.defaultModels[0]?.id ||
      "";

    if (!chosenKey || !provider || !model) {
      if (userSettings.fallbackToSystemAuto) {
        return runPooledAutoFailover({
          req,
          startedAt,
          requestedMode: "byok",
          requestedModel: userSettings.activeModel ?? null,
          fallbackUsedFromByok: true,
          initialHops: 1,
          parseResult,
        });
      }
      throw new LLMGatewayError(
        "Your AI mode is set to 'Use my own API key (BYOK)', but no active key & model are configured. Save a personal key or switch to Managed Auto in Settings.",
        {
          status: 400,
          code: "BYOK_KEY_MISSING",
          canFallbackToSystemAuto: true,
          retryable: false,
          errorClass: "invalid_credentials",
        },
      );
    }

    const decryptedKey = decryptStoredGatewayKey(chosenKey.encryptedKey);
    const useGoogleGrounding = Boolean(req.useGrounding && provider === "google");
    const safeSystemPrompt =
      req.useGrounding && !useGoogleGrounding
        ? `${req.systemPrompt ?? ""}\n\nNote: Live web search grounding is unavailable on ${meta?.label ?? provider}. Answer strictly from known verifiable facts and supplied context without fabricating URLs.`
        : req.systemPrompt;

    try {
      const raw = await dispatchProviderCall({
        cfg: {
          provider,
          model,
          apiKey: decryptedKey,
          accountId: chosenKey.accountId,
          baseUrl: chosenKey.baseUrl,
        },
        systemPrompt: safeSystemPrompt,
        messages: req.messages,
        temperature: req.temperature,
        maxTokens: req.maxTokens,
        responseFormat: req.responseFormat,
        schema: req.schema,
        tools: req.tools,
        agentContents: req.agentContents,
        useGrounding: useGoogleGrounding,
        timeoutMs: useGoogleGrounding ? 26_000 : 22_000,
        feature: req.feature,
      });

      const parsed = parseResult(raw);
      const receipt: GatewayReceipt = {
        ownerId: req.ownerId,
        taskType: req.taskType,
        feature: req.feature || req.taskType,
        requestedMode: "byok",
        requestedModel: `${provider}:${model}`,
        actualProvider: provider,
        actualKeyId: chosenKey.id,
        actualModel: model,
        fallbackHops: 0,
        fallbackUsed: false,
        grounded: raw.grounded,
        latencyMs: Date.now() - startedAt,
        status: "success",
        errorClass: "none",
        retryCount: 0,
        jobId: req.jobId ?? null,
        fallbackSucceeded: false,
      };
      void appendAiExecutionLog(receipt).catch((logErr) => {
        console.warn("[llm-gateway] AI execution log write failed", logErr instanceof Error ? logErr.message : logErr);
      });
      return { parsed, raw, receipt };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (userSettings.fallbackToSystemAuto) {
        return runPooledAutoFailover({
          req,
          startedAt,
          requestedMode: "byok",
          requestedModel: `${provider}:${model}`,
          fallbackUsedFromByok: true,
          initialHops: 1,
          parseResult,
        });
      }

      const failReceipt: GatewayReceipt = {
        ownerId: req.ownerId,
        taskType: req.taskType,
        feature: req.feature || req.taskType,
        requestedMode: "byok",
        requestedModel: `${provider}:${model}`,
        actualProvider: provider,
        actualKeyId: chosenKey.id,
        actualModel: model,
        fallbackHops: 0,
        fallbackUsed: false,
        grounded: false,
        latencyMs: Date.now() - startedAt,
        status: "failed",
        errorSummary: errMsg,
        errorClass:
          err instanceof GatewayProviderError
            ? classifyAiFailure({
                status: err.status,
                message: err.message,
                authFailed: err.authFailed,
                billingExhausted: err.creditsExhausted,
                quotaExhausted: err.dailyQuotaExhausted,
                rateLimited: err.rateLimited,
                modelUnsupported: err.modelUnsupported,
                modelNotFound: err.modelNotFound,
              })
            : "application_error",
        retryCount: 0,
        jobId: req.jobId ?? null,
        fallbackSucceeded: false,
      };
      void appendAiExecutionLog(failReceipt).catch((logErr) => {
    console.warn("[llm-gateway] AI execution log write failed", logErr instanceof Error ? logErr.message : logErr);
  });

      const unsupported = err instanceof GatewayProviderError && err.modelUnsupported;
      const byokErrorClass = failReceipt.errorClass;
      throw new LLMGatewayError(
        unsupported
          ? `Your ${meta?.label ?? provider} model "${model}" cannot handle this request. Pick a different model in Settings → AI Engine, or switch to Managed Auto.`
          : sanitizeGatewayErrorMessage(err),
        {
          status: err instanceof GatewayProviderError ? err.status : 502,
          code: unsupported ? "BYOK_MODEL_UNSUPPORTED" : "BYOK_CALL_FAILED",
          receipt: failReceipt,
          canFallbackToSystemAuto: true,
          // A single BYOK key has no pool to fail over to: billing/auth (and
          // an unsupported model) will reject the identical retry too.
          retryable:
            !unsupported &&
            !isNonRetryableAiErrorClass(byokErrorClass) &&
            (err instanceof GatewayProviderError ? err.retryable : true),
          errorClass: byokErrorClass,
        },
      );
    }
  }

  // Strict Precedence Path 2: Managed Admin Auto Pool
  return runPooledAutoFailover({
    req,
    startedAt,
    requestedMode: "system_auto",
    requestedModel: `auto:${req.taskType}`,
    fallbackUsedFromByok: false,
    initialHops: 0,
    parseResult,
  });
}

export const LLMGateway = {
  async complete(req: GatewayRequest): Promise<GatewayTextResult> {
    const res = await executeGatewayCore(
      { ...req, responseFormat: req.responseFormat ?? "text" },
      (raw) => {
        // Whitespace-only is the same dead end as empty: fail over, never
        // hand the caller an empty string it has to explain to the user.
        const text = (raw.text ?? "").trim();
        if (!text) {
          throw new GatewayProviderError("Provider returned an empty completion.", {
            status: 502,
            retryable: true,
          });
        }
        return text;
      },
    );
    return { text: res.parsed, receipt: res.receipt };
  },

  async completeJSON<T>(
    req: GatewayRequest,
    options?: { validate?: (data: T) => void },
  ): Promise<GatewayJsonResult<T>> {
    const res = await executeGatewayCore(
      { ...req, responseFormat: "json" },
      (raw) => {
        const data = parseJsonWithRescue<T>(raw.text);
        // A syntactically valid object whose required field is empty is still
        // a failed generation: let the gateway fail over to the next model.
        options?.validate?.(data);
        return data;
      },
    );
    return { data: res.parsed, receipt: res.receipt };
  },

  async completeGroundedJSON<T>(req: GatewayRequest): Promise<GatewayGroundedJsonResult<T>> {
    const userSettings = await getUserAiSettings(req.ownerId);
    let canTryNativeGoogle = false;

    if (userSettings.mode === "byok") {
      canTryNativeGoogle = userSettings.activeProvider === "google";
    } else {
      const adminKeys = await listAdminAiKeys();
      canTryNativeGoogle = adminKeys.some(
        (k) =>
          !keyBlockedReason(k) &&
          k.provider === "google" &&
          !isGoogleGroundingBlocked(k.id) &&
          k.models.some((m) => m.enabled && m.capabilities.grounding),
      );
    }

    if (canTryNativeGoogle) {
      try {
        const res = await executeGatewayCore(
          { ...req, responseFormat: "json", useGrounding: true },
          (raw) => parseJsonWithRescue<T>(raw.text),
        );
        if (res.raw.groundingUrls.length > 0 || res.receipt.grounded) {
          return {
            data: res.parsed,
            groundingUrls: res.raw.groundingUrls,
            receipt: {
              ...res.receipt,
              grounded: true,
              groundingSource: "google_search",
            },
          };
        }
      } catch (err) {
        if (userSettings.mode === "byok" && !userSettings.fallbackToSystemAuto) {
          // If BYOK Google failed strictly on unsupported grounding, fall through to WebSearchService + BYOK JSON mode
          if (!(err instanceof LLMGatewayError && err.code === "BYOK_CALL_FAILED")) {
            throw err;
          }
        }
      }
    }

    // Provider-agnostic free WebSearchService fallback (Tavily / Brave / Serper / DuckDuckGo / OSM)
    const derivedQuery =
      req.searchQuery?.trim() ||
      (() => {
        const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
        const text = typeof lastUser?.content === "string" ? lastUser.content : "";
        return text.replace(/\s+/g, " ").trim().slice(0, 140);
      })();

    const webSearch = derivedQuery
      ? await WebSearchService.search(derivedQuery, { maxResults: 8 }).catch((searchErr) => {
          console.warn(
            "[llm-gateway] web search fallback failed; answering without grounding",
            searchErr instanceof Error ? searchErr.message : searchErr,
          );
          return null;
        })
      : null;

    const searchResults = webSearch?.results ?? [];
    const searchUrls = searchResults.map((r) => ({ uri: r.url, title: r.title || r.url }));

    const injectedContext =
      searchResults.length > 0
        ? `\n\nLIVE WEB SEARCH RESULTS (verified sources — cite only URLs from this list or supplied context):\n${searchResults
            .slice(0, 8)
            .map((r, idx) => `[${idx + 1}] ${r.title} (${r.url})\n${r.snippet}`)
            .join("\n\n")}`
        : "";

    const fallbackMessages =
      injectedContext && req.messages.length > 0
        ? req.messages.map((m, idx) =>
            idx === req.messages.length - 1 && m.role === "user" && typeof m.content === "string"
              ? { ...m, content: `${m.content}${injectedContext}` }
              : m,
          )
        : req.messages;

    const res = await executeGatewayCore(
      {
        ...req,
        messages: fallbackMessages,
        responseFormat: "json",
        useGrounding: false,
      },
      (raw) => parseJsonWithRescue<T>(raw.text),
    );

    const isGrounded = searchUrls.length > 0;
    return {
      data: res.parsed,
      groundingUrls: searchUrls,
      receipt: {
        ...res.receipt,
        grounded: isGrounded,
        groundingSource: isGrounded ? "web_search" : null,
      },
    };
  },

  async agentTurn(req: GatewayRequest): Promise<GatewayAgentTurnResult> {
    const res = await executeGatewayCore(req, (raw) => raw);
    const modelContent: AgentContent = res.raw.modelContent ?? {
      role: "model",
      parts: [
        ...(res.raw.text ? [{ text: res.raw.text }] : []),
        ...res.raw.functionCalls.map((fc) => ({ functionCall: fc })),
      ],
    };
    return {
      text: res.raw.text,
      functionCalls: res.raw.functionCalls,
      modelContent,
      modelUsed: res.receipt.actualModel,
      receipt: res.receipt,
    };
  },

  /**
   * A real JSON completion through the exact path features use, so a passing
   * receipt means research/compose/chat will work too - not just a text ping.
   */
  async testActiveModel(ownerId: string): Promise<GatewayTextResult> {
    const res = await LLMGateway.completeJSON<{ status?: string }>({
      ownerId,
      taskType: "fast",
      feature: "model_test",
      systemPrompt: 'Return only the JSON object {"status":"ok"} with no commentary.',
      messages: [{ role: "user", content: "Send the JSON status object now." }],
      maxTokens: 48,
      temperature: 0,
    });
    return {
      text: JSON.stringify(res.data ?? { status: "ok" }),
      receipt: res.receipt,
    };
  },

  async transcribeAudio(input: {
    ownerId: string;
    mimeType: string;
    base64Data: string;
  }): Promise<{ transcript: string; provider: string; model: string }> {
    const startedAt = Date.now();
    const userSettings = await getUserAiSettings(input.ownerId);

    // Resolve speech-capable key (Google native audio inlineData or OpenAI/Groq Whisper)
    const candidates: {
      provider: GatewayProviderId;
      keyId: string;
      apiKey: string;
      model: string;
      baseUrl?: string | null;
    }[] = [];

    if (userSettings.mode === "byok") {
      const userKeys = await listUserAiKeys(input.ownerId);
      const chosen =
        userKeys.find((k) => k.id === userSettings.activeKeyId) ?? userKeys[0];
      if (chosen) {
        const apiKey = decryptStoredGatewayKey(chosen.encryptedKey);
        if (chosen.provider === "google") {
          candidates.push({
            provider: "google",
            keyId: chosen.id,
            apiKey,
            model: normalizeModelId("google", userSettings.activeModel || chosen.models[0]?.id || GEMINI_CURRENT_MODELS.flashLite),
            baseUrl: chosen.baseUrl,
          });
        } else if (chosen.provider === "openai" || chosen.provider === "groq") {
          candidates.push({
            provider: chosen.provider,
            keyId: chosen.id,
            apiKey,
            model: chosen.provider === "groq" ? "whisper-large-v3" : "whisper-1",
            baseUrl: chosen.baseUrl,
          });
        }
      }
    }

    if (userSettings.mode === "system_auto" || (candidates.length === 0 && userSettings.fallbackToSystemAuto)) {
      const adminKeys = await listAdminAiKeys();
      for (const k of adminKeys) {
        if (keyBlockedReason(k)) continue;
        if (k.provider === "google" || k.provider === "groq" || k.provider === "openai") {
          try {
            const apiKey = decryptStoredGatewayKey(k.encryptedKey);
            if (!apiKey) continue;
            candidates.push({
              provider: k.provider,
              keyId: k.id,
              apiKey,
              model:
                k.provider === "google"
                  ? normalizeModelId(
                      "google",
                      k.models.find((m) => m.enabled)?.id || GEMINI_CURRENT_MODELS.flashLite,
                    )
                  : k.provider === "groq"
                    ? "whisper-large-v3"
                    : "whisper-1",
              baseUrl: k.baseUrl,
            });
          } catch {
            /* skip invalid cipher */
          }
        }
      }
    }

    if (candidates.length === 0) {
      throw new LLMGatewayError(
        "No speech-capable AI provider (Google Gemini, Groq, or OpenAI) is active for audio transcription.",
        { status: 400, code: "AUDIO_PROVIDER_UNAVAILABLE", retryable: false },
      );
    }

    let lastErr: Error | null = null;
    for (const c of candidates) {
      try {
        if (c.provider === "google") {
          const base = (c.baseUrl?.trim() || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
          const res = await fetch(
            `${base}/models/${encodeURIComponent(c.model)}:generateContent?key=${encodeURIComponent(c.apiKey)}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                contents: [
                  {
                    role: "user",
                    parts: [
                      {
                        text: "Transcribe this voice note word for word. Return only the transcript, no commentary.",
                      },
                      { inlineData: { mimeType: input.mimeType, data: input.base64Data } },
                    ],
                  },
                ],
              }),
            },
          );
          const json = (await res.json().catch(() => ({}))) as {
            candidates?: { content?: { parts?: { text?: string }[] } }[];
            error?: { message?: string };
          };
          if (!res.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
          const transcript = (json.candidates?.[0]?.content?.parts ?? [])
            .map((p) => p.text ?? "")
            .join("")
            .trim();
          void appendAiExecutionLog({
            ownerId: input.ownerId,
            taskType: "fast",
            feature: "transcribe",
            requestedMode: userSettings.mode,
            requestedModel: userSettings.activeModel ?? null,
            actualProvider: "google",
            actualKeyId: c.keyId,
            actualModel: c.model,
            fallbackHops: 0,
            fallbackUsed: false,
            grounded: false,
            latencyMs: Date.now() - startedAt,
            status: "success",
          }).catch((logErr) => {
          console.warn("[llm-gateway] AI execution log write failed", logErr instanceof Error ? logErr.message : logErr);
        });
          return { transcript, provider: "google", model: c.model };
        }

        const base =
          (c.baseUrl?.trim() ||
            (c.provider === "groq" ? "https://api.groq.com/openai/v1" : "https://api.openai.com/v1")).replace(/\/+$/, "");
        const form = new FormData();
        const bytes = Buffer.from(input.base64Data, "base64");
        const ext = input.mimeType.includes("mp4") || input.mimeType.includes("m4a") ? "m4a" : input.mimeType.includes("ogg") ? "ogg" : "webm";
        form.append("file", new Blob([bytes], { type: input.mimeType }), `voice.${ext}`);
        form.append("model", c.model);
        const res = await fetch(`${base}/audio/transcriptions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${c.apiKey}` },
          body: form,
        });
        const json = (await res.json().catch(() => ({}))) as { text?: string; error?: { message?: string } };
        if (!res.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
        const transcript = (json.text ?? "").trim();
        void appendAiExecutionLog({
          ownerId: input.ownerId,
          taskType: "fast",
          feature: "transcribe",
          requestedMode: userSettings.mode,
          requestedModel: userSettings.activeModel ?? null,
          actualProvider: c.provider,
          actualKeyId: c.keyId,
          actualModel: c.model,
          fallbackHops: 0,
          fallbackUsed: false,
          grounded: false,
          latencyMs: Date.now() - startedAt,
          status: "success",
        }).catch((logErr) => {
          console.warn("[llm-gateway] AI execution log write failed", logErr instanceof Error ? logErr.message : logErr);
        });
        return { transcript, provider: c.provider, model: c.model };
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }

    throw new LLMGatewayError(lastErr?.message || "Transcription failed.", { status: 502 });
  },

  async verifyAndFetchModels(input: {
    provider: string;
    apiKey: string;
    accountId?: string | null;
    baseUrl?: string | null;
    preferredModel?: string;
    freeTierOnly?: boolean;
  }): Promise<{
    provider: GatewayProviderId;
    providerLabel: string;
    maskedKey: string;
    baseUrl: string;
    models: GatewayModelConfig[];
    recommendedModel: string;
    probe: { model: string; ms: number; reply: string };
    warning?: string;
  }> {
    const check = validateApiKeyInput(input.apiKey);
    if (!check.ok) {
      throw new LLMGatewayError(check.error || "Invalid API key.", { status: 400 });
    }
    const { provider, impliedBaseUrl } = normalizeGatewayProviderId(input.provider);
    const meta = getProviderMeta(provider);
    const baseUrl = (input.baseUrl ?? "").trim() || impliedBaseUrl || meta.baseUrl;

    const models = await fetchProviderCatalogModels({
      provider,
      apiKey: check.value,
      accountId: input.accountId,
      baseUrl,
      freeTierOnly: input.freeTierOnly ?? meta.freeTierDefault,
    });

    const candidates = Array.from(
      new Set(
        [
          input.preferredModel?.trim(),
          models[0]?.id,
          meta.defaultModels[0]?.id,
        ].filter((x): x is string => Boolean(x)),
      ),
    ).slice(0, 4);

    let lastErr: Error | null = null;
    for (const model of candidates) {
      const started = Date.now();
      try {
        const out = await dispatchProviderCall({
          cfg: {
            provider,
            model,
            apiKey: check.value,
            accountId: input.accountId,
            baseUrl,
          },
          systemPrompt: 'Connectivity probe. Reply with only "OK".',
          messages: [{ role: "user", content: "OK" }],
          maxTokens: 24,
          timeoutMs: 12_000,
        });
        return {
          provider,
          providerLabel: meta.label,
          maskedKey: maskSecret(check.value),
          baseUrl,
          models,
          recommendedModel: model,
          probe: { model, ms: Date.now() - started, reply: out.text.slice(0, 80) },
        };
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (err instanceof GatewayProviderError && err.authFailed) {
          throw new LLMGatewayError(lastErr.message, { status: err.status });
        }
      }
    }

    // Catalog succeeded even if sample model was busy
    return {
      provider,
      providerLabel: meta.label,
      maskedKey: maskSecret(check.value),
      baseUrl,
      models,
      recommendedModel: candidates[0] || meta.defaultModels[0]?.id || "auto",
      probe: { model: candidates[0] || "none", ms: 0, reply: "(catalog fetched)" },
      warning: lastErr ? `Key accepted, but probe failed (${lastErr.message}). Pick a model below and test again.` : undefined,
    };
  },
};
