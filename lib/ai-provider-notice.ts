/**
 * One plain-English explanation for every "AI stopped" moment.
 *
 * Research, qualification, writing, Gatekeeper fixes and the agent all fail
 * through different routes, and some batch routes return HTTP 200 with the
 * provider failure inside `errors[]`. Without a shared classifier the user
 * only saw a small toast (or nothing) and was left wondering whether the app
 * was broken. This module turns any of those shapes into the same notice:
 * which providers, why, what a human must do, and whether Retry can help.
 */

export type AiBlockKind = "billing" | "quota" | "cooling" | "auth" | "unavailable";

export interface AiProviderBlockRow {
  provider: string;
  state: string;
  action: string;
}

export interface AiProviderNotice {
  kind: AiBlockKind;
  title: string;
  summary: string;
  /** What the user/admin should do next, in plain English. */
  action: string;
  providers: AiProviderBlockRow[];
  retryable: boolean;
  retryAfterMs: number | null;
  /** Stable identity so batch loops don't stack the same popup. */
  fingerprint: string;
  sourcePath?: string;
}

export interface AiBlockInput {
  message?: string | null;
  code?: string | null;
  status?: number | null;
  providerSummary?: string | null;
  errorClass?: string | null;
  retryable?: boolean | null;
  retryAfterMs?: number | null;
  sourcePath?: string;
}

const PROVIDER_NAMES: Record<string, string> = {
  google: "Google",
  gemini: "Google",
  cerebras: "Cerebras",
  groq: "Groq",
  nvidia: "NVIDIA",
  cloudflare: "Cloudflare",
  openrouter: "OpenRouter",
  zhipu: "Z.ai",
  "z.ai": "Z.ai",
  zai: "Z.ai",
  openai: "OpenAI",
  sambanova: "SambaNova",
  mistral: "Mistral",
  cohere: "Cohere",
  huggingface: "Hugging Face",
  together: "Together AI",
  fireworks: "Fireworks AI",
  deepinfra: "DeepInfra",
  anthropic: "Anthropic",
  claude: "Anthropic",
};

export function aiProviderDisplayName(raw: string): string {
  const key = raw.trim().toLowerCase();
  return PROVIDER_NAMES[key] ?? raw.trim();
}

function rowFor(provider: string, rawState: string): AiProviderBlockRow {
  const state = rawState.trim();
  const lower = state.toLowerCase();
  let label = state;
  let action = "An admin should check this provider in Admin → Providers.";
  if (/billing|402|insufficient|no balance|no resource/.test(lower)) {
    label = "Billing blocked — no balance or credits";
    action = "Recharge this provider account, then press Retry.";
  } else if (/quota|429|rate.?limit|resource_exhausted/.test(lower)) {
    label = "Quota / rate limit reached";
    action = "Wait for the quota window to reset, add credits, or press Retry later.";
  } else if (/cooling|cooldown/.test(lower)) {
    label = "Cooling down after failures";
    action = "Wait a moment, then press Retry — this clears on its own.";
  } else if (/auth|401|403|invalid/.test(lower)) {
    label = "Key rejected — invalid or unauthorised";
    action = "An admin must replace or fix this API key, then press Retry.";
  } else if (/paused|disabled/.test(lower)) {
    label = "Paused";
    action = "An admin can unpause it in Admin → Providers if it should be used.";
  } else if (/timeout|504|408/.test(lower)) {
    label = "Timed out";
    action = "Press Retry — the provider did not answer in time.";
  } else if (/ready/.test(lower)) {
    label = "Ready";
    action = "No action needed for this provider.";
  } else if (/not tried|skipped/.test(lower)) {
    label = state;
    action = "Knowrevo could not use it for this request.";
  }
  return { provider: aiProviderDisplayName(provider), state: label, action };
}

/** Parse "Google: 429 · Z.ai: billing blocked · Groq: cooling down". */
export function parseProviderSummary(summary?: string | null): AiProviderBlockRow[] {
  if (!summary) return [];
  const rows: AiProviderBlockRow[] = [];
  for (const segment of summary.split(/[·•|]/)) {
    const match = segment.trim().match(/^([^:]{2,40}):\s*(.+)$/);
    if (!match) continue;
    rows.push(rowFor(match[1], match[2]));
  }
  return rows;
}

const BLOCK_RE =
  /ai provider billing is blocked|billing is blocked on every|insufficient (?:balance|credits|funds)|no resource package|payment required|all enabled ai providers are cooling|ai providers? (?:are )?cooling down|every configured ai key failed authentication|no (?:platform |enabled )?ai provider|no enabled ai provider could take|ai quota|quota (?:exceeded|exhausted)|rate limit (?:exceeded|reached)|resource_exhausted|paused — ai billing\/auth/i;

export function isAiProviderBlockMessage(message?: string | null): boolean {
  return Boolean(message && BLOCK_RE.test(message));
}

function kindFor(input: AiBlockInput, message: string): AiBlockKind {
  const code = (input.code ?? "").toUpperCase();
  const cls = (input.errorClass ?? "").toLowerCase();
  if (cls === "billing_restricted" || code.includes("BILLING") || /billing|insufficient|no balance|payment required|no resource/.test(message)) return "billing";
  if (cls === "invalid_credentials" || /failed authentication|invalid key|unauthor/.test(message)) return "auth";
  if (cls === "quota_exhausted" || /quota/.test(message)) return "quota";
  if (cls === "rate_limited" || /cooling|rate limit|429|too many requests/.test(message)) return "cooling";
  return "unavailable";
}

const COPY: Record<AiBlockKind, { title: string; summary: string; action: string }> = {
  billing: {
    title: "AI stopped — provider billing is blocked",
    summary:
      "This is not an app bug. Every AI provider Knowrevo tried was stopped by billing (no balance or credits), so research, qualification, writing, Gatekeeper fixes and the agent cannot run until it is fixed.",
    action:
      "Admin: recharge the provider listed below (or add credits / a working key in Admin → Providers), then press Retry. Nothing was lost — saved progress stays saved.",
  },
  quota: {
    title: "AI paused — provider quota reached",
    summary:
      "The AI providers have used up their current quota, so this step could not run. This is a provider limit, not an app bug.",
    action:
      "Wait for the quota window to reset, add credits to a provider, or press Retry later. Saved progress stays saved.",
  },
  cooling: {
    title: "AI paused — providers are cooling down",
    summary:
      "The AI providers are temporarily rate-limited after recent requests, so this step could not run yet.",
    action: "Wait a moment and press Retry. This normally clears on its own; saved progress stays saved.",
  },
  auth: {
    title: "AI stopped — provider key rejected",
    summary:
      "An AI provider rejected its API key (invalid or unauthorised), so this step could not run. This needs an admin fix, not a retry loop.",
    action:
      "Admin: replace or fix the key in Admin → Providers, then press Retry. Saved progress stays saved.",
  },
  unavailable: {
    title: "AI could not run right now",
    summary: "No AI provider could take this request, so this step did not run.",
    action:
      "Press Retry. If it keeps happening, an admin should check provider status, billing and keys in Admin → Providers.",
  },
};

/**
 * Build the notice, or null when the failure is not an AI-provider block
 * (ordinary validation/Gmail/etc. errors keep their normal toast).
 */
export function buildAiProviderNotice(input: AiBlockInput): AiProviderNotice | null {
  const message = (input.message ?? "").trim();
  const code = (input.code ?? "").toUpperCase();
  const cls = (input.errorClass ?? "").toLowerCase();
  const strongCode =
    code.includes("BILLING") ||
    code === "RATE_LIMIT_RESETS_SHORTLY" ||
    code === "ALL_KEYS_EXHAUSTED" ||
    code === "NO_PLATFORM_KEYS" ||
    code === "AI_RATE_LIMITED";
  const strongClass = ["billing_restricted", "quota_exhausted", "rate_limited", "invalid_credentials"].includes(cls);
  if (!strongCode && !strongClass && !isAiProviderBlockMessage(message) && !input.providerSummary) {
    return null;
  }
  // A bare providerSummary on a non-AI error must not hijack the popup.
  if (input.providerSummary && !strongCode && !strongClass && !isAiProviderBlockMessage(message)) {
    return null;
  }

  const kind = kindFor(input, message.toLowerCase());
  let providers = parseProviderSummary(input.providerSummary);
  if (providers.length === 0) {
    // Pull "Google: 429 · Groq: cooling down" out of the message itself.
    const inMessage = message.match(/\(([^)]*:[^)]*)\)/);
    providers = parseProviderSummary(inMessage?.[1]);
  }
  if (providers.length === 0) {
    const named = Object.keys(PROVIDER_NAMES).filter((name) =>
      new RegExp(`\\b${name.replace(".", "\\.")}\\b`, "i").test(message),
    );
    providers = [...new Set(named.map(aiProviderDisplayName))].map((provider) =>
      rowFor(provider, kind === "billing" ? "billing blocked" : kind === "auth" ? "auth error" : kind === "quota" ? "quota exhausted" : "cooling down"),
    );
  }

  const copy = COPY[kind];
  const retryable = input.retryable ?? (kind !== "billing" && kind !== "auth");
  return {
    kind,
    title: copy.title,
    summary: copy.summary,
    action: copy.action,
    providers,
    retryable,
    retryAfterMs: typeof input.retryAfterMs === "number" ? input.retryAfterMs : null,
    fingerprint: `${kind}:${providers.map((p) => `${p.provider}=${p.state}`).join("|") || message.slice(0, 120)}`,
    sourcePath: input.sourcePath,
  };
}

const SCAN_KEYS = new Set([
  "error",
  "errors",
  "message",
  "info",
  "details",
  "providerSummary",
  "errorSummary",
  "blockedReason",
  "pausedReason",
]);

/**
 * Batch routes often return 200 with the provider failure buried in
 * `errors[]`, a mission `message`, or a job result. Find it (bounded scan,
 * only error-shaped keys) so those surfaces popup too.
 */
export function findAiProviderNoticeInPayload(
  payload: unknown,
  sourcePath?: string,
): AiProviderNotice | null {
  let budget = 400;
  const visit = (value: unknown, depth: number): AiProviderNotice | null => {
    if (budget-- <= 0 || depth > 5 || value === null || typeof value !== "object") return null;
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 30)) {
        const found = visit(item, depth + 1);
        if (found) return found;
      }
      return null;
    }
    const record = value as Record<string, unknown>;
    const providerSummary = typeof record.providerSummary === "string" ? record.providerSummary : null;
    for (const [key, raw] of Object.entries(record)) {
      if (!SCAN_KEYS.has(key)) continue;
      const texts = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw.filter((t): t is string => typeof t === "string") : [];
      for (const text of texts.slice(0, 10)) {
        const notice = buildAiProviderNotice({
          message: text,
          providerSummary,
          code: typeof record.code === "string" ? record.code : null,
          errorClass: typeof record.errorClass === "string" ? record.errorClass : null,
          sourcePath,
        });
        if (notice) return notice;
      }
    }
    for (const [key, raw] of Object.entries(record)) {
      if (SCAN_KEYS.has(key)) continue;
      if (raw && typeof raw === "object") {
        const found = visit(raw, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return visit(payload, 0);
}

export function formatRetryAfter(ms: number | null): string | null {
  if (!ms || ms <= 0) return null;
  if (ms < 60_000) return `about ${Math.max(5, Math.round(ms / 1000))} seconds`;
  if (ms < 3_600_000) return `about ${Math.round(ms / 60_000)} minutes`;
  return `about ${Math.round(ms / 3_600_000)} hours`;
}
