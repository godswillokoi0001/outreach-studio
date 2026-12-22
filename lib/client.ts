"use client";

import { getAccessToken } from "./auth";
import { ensureWorkspaceToken, readWorkspaceToken } from "./workspace";
import { extractErrorMessageFromJson } from "./gemini-utils";
import { aiConfigHeader, ensureAiConfigLoaded, setActiveAiConfig } from "./ai-client";
import { showAiProviderBlocked, toast } from "@/components/Feedback";
import {
  buildAiProviderNotice,
  findAiProviderNoticeInPayload,
  type AiProviderNotice,
} from "./ai-provider-notice";
import {
  isRequestTimeout,
  requestDeadline,
  requestTimeoutError,
} from "./request-timeout";

export {
  AI_REQUEST_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  resolveRequestTimeoutMs,
} from "./request-timeout";

/**
 * Turn anything the API can return into a readable sentence.
 *
 * Supabase and provider errors arrive as objects (`{ message, code, details }`),
 * which used to reach the screen as the literal text "[object Object]".
 */
export function describeError(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const nested = extractErrorMessageFromJson(trimmed);
    if (nested?.message) return nested.message;
    if (trimmed === "[object Object]") return null;
    return trimmed;
  }
  if (value instanceof Error) return describeError(value.message);
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["message", "error_description", "error", "details", "hint", "reason"]) {
      const nested = describeError(record[key]);
      if (nested) return nested;
    }
    try {
      const json = JSON.stringify(value);
      return json && json !== "{}" ? json : null;
    } catch {
      return null;
    }
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

/**
 * Move to the next enabled provider after a quota, outage or network failure.
 * The vault is imported lazily so this module stays free of cycles.
 */
async function rotateAiProvider(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  try {
    const providers = await import("./ai/providers");
    const list = providers.enabledProviders(providers.readProviders());
    if (list.length < 2) return false;
    const currentId = providers.readActiveProviderId();
    const index = list.findIndex((provider) => provider.id === currentId);
    const next = list[(index + 1 + list.length) % list.length];
    if (!next || next.id === currentId) return false;
    providers.setActiveProviderId(next.id);
    setActiveAiConfig(providers.toAiConfig(next));
    return true;
  } catch {
    return false;
  }
}

const recentToasts = new Map<string, number>();
const TOAST_DEDUPE_MS = 15_000;

/**
 * One toast per distinct failure per 15s. A polling loop that fails every few
 * seconds must not stack identical dialogs over the whole screen.
 */
function toastOnce(title: string, message: string): void {
  if (typeof window === "undefined") return;
  const key = `${title}:${message}`;
  const now = Date.now();
  if (now - (recentToasts.get(key) ?? 0) < TOAST_DEDUPE_MS) return;
  recentToasts.set(key, now);
  toast({ tone: "bad", title, message });
}

/**
 * AI billing/quota/cooling blocks get the unmissable popup (providers, reason,
 * human fix, Retry, Dismiss) instead of a small toast the user can miss.
 * Retry re-runs the exact failed step once; a still-blocked 200 payload
 * counts as failure, and success reloads so stale counts never linger.
 */
const AI_RETRY_SAFE_PATH =
  /^\/api\/(ai\/|research\/|autopilot\/|operator|agent|review|gatekeeper|qualify|compose)/;

function surfaceAiBlock(
  notice: AiProviderNotice | null,
  retryRequest?: () => Promise<unknown>,
): boolean {
  if (!notice) return false;
  showAiProviderBlocked({
    notice,
    retry: retryRequest
      ? async () => {
          const result = await retryRequest();
          const still = findAiProviderNoticeInPayload(result, notice.sourcePath);
          if (still) throw new Error(still.title);
          if (typeof window !== "undefined") window.location.reload();
        }
      : undefined,
  });
  return true;
}

export async function authedPost<T>(
  path: string,
  body?: unknown,
  /** `silent` is for pollers: failures are shown inline, never as a toast. */
  options?: {
    requireWorkspace?: boolean;
    /** Attach X-Google-Token when available without throwing if disconnected. */
    attachWorkspace?: boolean;
    retryTransient?: boolean;
    silent?: boolean;
    /** Per-request deadline owned by the caller (Studio queue items). */
    signal?: AbortSignal;
    /**
     * Hard deadline: abort the fetch instead of hanging forever.
     * Defaults to 20s (90s on /api/ai/*); pass a longer budget for chunked
     * work, or null only when the caller signal is the sole deadline.
     */
    timeoutMs?: number | null;
    /** Internal: the popup Retry re-run must not popup again mid-retry. */
    suppressAiBlockPopup?: boolean;
  },
): Promise<T> {
  const sessionToken = await getAccessToken();
  if (!sessionToken) {
    throw new Error("Sign in with Google to continue.");
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Authorization: `Bearer ${sessionToken}`,
  };

  // AI credentials & routing live strictly on the server (encrypted vault +
  // platform router). Plaintext keys are never placed in browser headers.
  void aiConfigHeader;
  void ensureAiConfigLoaded;
  void setActiveAiConfig;

  if (options?.requireWorkspace) {
    const ready = await ensureWorkspaceToken();
    const workspaceToken = ready ? readWorkspaceToken() : null;
    if (!workspaceToken) {
      throw new Error(
        "Google Workspace is not connected. Click 'Connect Google' in the top bar to grant Sheets and Gmail access.",
      );
    }
    headers["X-Google-Token"] = workspaceToken;
  } else if (options?.attachWorkspace) {
    const ready = await ensureWorkspaceToken().catch(() => false);
    const workspaceToken = ready ? readWorkspaceToken() : null;
    if (workspaceToken) {
      headers["X-Google-Token"] = workspaceToken;
    }
  }

  // Server-side LLMGateway already performs multi-key failover. Keep client retries
  // fast (at most 2 attempts, 2-4s backoff) so email drafting never hangs for minutes.
  const isAiRoute = path.startsWith("/api/ai/");
  // `retryTransient: false` hands retry ownership to the caller (the rewrite
  // auto-healing helper), so attempts are not multiplied 2x3.
  const maxAttempts = options?.retryTransient === false ? 1 : options?.retryTransient || isAiRoute ? 2 : 1;
  const backoffMs = (attempt: number) =>
    Math.min(4_000, 2_000 * (attempt + 1)) + Math.round(Math.random() * 300);
  const serialized = body === undefined ? undefined : JSON.stringify(body);
  void rotateAiProvider;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const { signal, deadline, timeoutMs } = requestDeadline(
      path,
      options?.timeoutMs,
      options?.signal,
    );
    let res: Response;
    try {
      res = await fetch(path, {
        method: "POST",
        headers,
        body: serialized,
        cache: "no-store",
        credentials: "same-origin",
        signal,
      });
    } catch (err) {
      if (isRequestTimeout(deadline, options?.signal)) {
        throw requestTimeoutError(path, timeoutMs);
      }
      throw err;
    }

    const contentType = res.headers.get("content-type") ?? "";
    const text = await res.text();
    let data: unknown = null;
    let parseFailed = false;
    if (text.trim().length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
        parseFailed = true;
      }
    }

    if (!res.ok) {
      const errorObj = (data && typeof data === "object" ? data : {}) as {
        error?: unknown;
        code?: string;
        canUseOwnKey?: boolean;
        canFallbackToPlatform?: boolean;
        retryable?: boolean;
        providerSummary?: string;
        errorClass?: string;
        retryAfterMs?: number;
      };
      const isPolicyStop =
        typeof errorObj.code === "string" &&
        (errorObj.code.startsWith("PLATFORM_") || errorObj.code.startsWith("PERSONAL_KEY_"));

      // Only retry failures that return quickly. A 408/500/502/503/504 from
      // an AI route means the server already spent its CPU budget; retrying
      // doubles the Fluid CPU of exactly the most expensive invocations
      // (2,956 timeouts in the usage spike). 429/425 are cheap rejections.
      const isTransientStatus =
        !isPolicyStop && (res.status === 425 || res.status === 429);

      if (isTransientStatus && attempt < maxAttempts - 1) {
        const retryAfter = Number(res.headers.get("retry-after"));
        await sleep(
          Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(4_000, retryAfter * 1000)
            : backoffMs(attempt),
        );
        continue;
      }

      const rawError = errorObj.error ?? null;
      // Surface server/platform detail (e.g. FUNCTION_INVOCATION_TIMEOUT
      // plain-text bodies) instead of a bare "Request failed".
      const detail = (data === null ? text : "")
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 300);
      const message =
        describeError(rawError) ??
        `Request failed (HTTP ${res.status})${detail ? `: ${detail}` : "."}`;
      const error = new Error(message) as Error & {
        status?: number;
        code?: string;
        detail?: string;
        canUseOwnKey?: boolean;
        canFallbackToPlatform?: boolean;
        retryable?: boolean;
        providerSummary?: string;
        errorClass?: string;
        retryAfterMs?: number;
      };
      error.status = res.status;
      if (detail) error.detail = detail;
      error.code = errorObj.code;
      error.canUseOwnKey = errorObj.canUseOwnKey;
      error.canFallbackToPlatform = errorObj.canFallbackToPlatform;
      error.retryable = isTransientStatus ? (errorObj.retryable ?? true) : errorObj.retryable;
      error.providerSummary = errorObj.providerSummary;
      error.errorClass = errorObj.errorClass;
      error.retryAfterMs = errorObj.retryAfterMs;
      const aiNotice = options?.suppressAiBlockPopup
        ? null
        : buildAiProviderNotice({
            message,
            code: errorObj.code,
            status: res.status,
            providerSummary: errorObj.providerSummary,
            errorClass: errorObj.errorClass,
            retryable: error.retryable,
            retryAfterMs: errorObj.retryAfterMs,
            sourcePath: path,
          });
      const surfaced = surfaceAiBlock(
        aiNotice,
        AI_RETRY_SAFE_PATH.test(path)
          ? () =>
              authedPost(path, body, {
                ...options,
                retryTransient: false,
                suppressAiBlockPopup: true,
              })
          : undefined,
      );
      if (!surfaced && !options?.silent && !path.startsWith("/api/ai/")) {
        toastOnce("Something went wrong", message);
      }
      throw error;
    }

    if (data === null || typeof data !== "object") {
      if (attempt < maxAttempts - 1) {
        await sleep(backoffMs(attempt));
        continue;
      }
      const looksHtml =
        contentType.includes("text/html") ||
        text.trimStart().startsWith("<!") ||
        text.trimStart().startsWith("<html");
      const badPayloadError = (msg: string): Error & { status?: number; retryable?: boolean } => {
        const err = new Error(msg) as Error & { status?: number; retryable?: boolean };
        err.status = 502;
        err.retryable = true;
        return err;
      };
      if (looksHtml || res.redirected) {
        throw badPayloadError(
          "The server returned an HTML page instead of JSON. Your preview session may have refreshed — reload the page and try again.",
        );
      }
      if (parseFailed) {
        throw badPayloadError("The server returned an incomplete response. Please try again.");
      }
      throw badPayloadError("The server returned an empty response. Please try again.");
    }

    // Batch routes return 200 with the provider wall inside errors[] /
    // mission message. Surface it exactly like a thrown AI failure.
    if (!options?.suppressAiBlockPopup) {
      surfaceAiBlock(
        findAiProviderNoticeInPayload(data, path),
        AI_RETRY_SAFE_PATH.test(path)
          ? () =>
              authedPost(path, body, {
                ...options,
                retryTransient: false,
                suppressAiBlockPopup: true,
              })
          : undefined,
      );
    }
    return data as T;
  }

  throw new Error("Request failed after retrying. Please try again.");
}

export async function authedGet<T>(
  path: string,
  options?: { signal?: AbortSignal; timeoutMs?: number | null },
): Promise<T> {
  const sessionToken = await getAccessToken();
  if (!sessionToken) {
    throw new Error("Sign in with Google to continue.");
  }
  // One quiet retry: a deploy rolling out mid-request (502/503/504 or a
  // DEPLOYMENT_ROLLED_OUT body) usually succeeds seconds later, and a calm
  // retry beats a scary error banner over zeroed counts.
  for (let attempt = 0; attempt < 2; attempt++) {
    const { signal, deadline, timeoutMs } = requestDeadline(
      path,
      options?.timeoutMs,
      options?.signal,
    );
    let res: Response;
    try {
      res = await fetch(path, {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Bearer ${sessionToken}` },
        cache: "no-store",
        credentials: "same-origin",
        signal,
      });
    } catch (err) {
      if (isRequestTimeout(deadline, options?.signal)) {
        throw requestTimeoutError(path, timeoutMs);
      }
      throw err;
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (res.ok) {
      surfaceAiBlock(findAiProviderNoticeInPayload(data, path), () => authedGet(path, options));
      return data as T;
    }
    const message =
      describeError(
        data && typeof data === "object" && "error" in data ? (data as { error: unknown }).error : null,
      ) ?? `Request failed (HTTP ${res.status}).`;
    const transient =
      res.status === 502 || res.status === 503 || isDeployRolloutMessage(message) || isDeployRolloutMessage(text);
    if (transient && attempt === 0 && !options?.signal?.aborted) {
      await sleep(1_500);
      continue;
    }
    surfaceAiBlock(
      buildAiProviderNotice({
        message,
        code:
          data && typeof data === "object" && "code" in data
            ? String((data as { code: unknown }).code ?? "")
            : null,
        status: res.status,
        providerSummary:
          data && typeof data === "object" && "providerSummary" in data
            ? String((data as { providerSummary: unknown }).providerSummary ?? "")
            : null,
        sourcePath: path,
      }),
      () => authedGet(path, options),
    );
    throw new Error(isDeployRolloutMessage(message) || isDeployRolloutMessage(text) ? DEPLOY_ROLLOUT_MESSAGE : message);
  }
  throw new Error(DEPLOY_ROLLOUT_MESSAGE);
}

export async function authedPut<T>(
  path: string,
  body?: unknown,
  options?: { keepalive?: boolean; signal?: AbortSignal; timeoutMs?: number | null },
): Promise<T> {
  const sessionToken = await getAccessToken();
  if (!sessionToken) {
    throw new Error("Sign in with Google to continue.");
  }
  const { signal, deadline, timeoutMs } = requestDeadline(
    path,
    options?.timeoutMs,
    options?.signal,
  );
  let res: Response;
  try {
    res = await fetch(path, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      credentials: "same-origin",
      keepalive: options?.keepalive,
      signal,
    });
  } catch (err) {
    if (isRequestTimeout(deadline, options?.signal)) {
      throw requestTimeoutError(path, timeoutMs);
    }
    throw err;
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const message =
      describeError(
        data && typeof data === "object" && "error" in data ? (data as { error: unknown }).error : null,
      ) ?? `Save failed (HTTP ${res.status}).`;
    throw new Error(message);
  }
  return data as T;
}

export async function authedUpload<T>(
  path: string,
  form: FormData,
  options?: { signal?: AbortSignal; timeoutMs?: number | null },
): Promise<T> {
  const sessionToken = await getAccessToken();
  if (!sessionToken) throw new Error("Sign in with Google to continue.");
  const { signal, deadline, timeoutMs } = requestDeadline(
    path,
    options?.timeoutMs,
    options?.signal,
  );
  let res: Response;
  try {
    res = await fetch(path, {
      method: "POST",
      headers: { Authorization: `Bearer ${sessionToken}`, Accept: "application/json" },
      body: form,
      cache: "no-store",
      credentials: "same-origin",
      signal,
    });
  } catch (err) {
    if (isRequestTimeout(deadline, options?.signal)) {
      const timeout = requestTimeoutError(path, timeoutMs);
      toast({ tone: "bad", title: "Upload timed out", message: timeout.message });
      throw timeout;
    }
    throw err;
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const message =
      describeError(
        data && typeof data === "object" && "error" in data ? (data as { error: unknown }).error : null,
      ) ?? `Upload failed (HTTP ${res.status}).`;
    toast({ tone: "bad", title: "Upload failed", message });
    throw new Error(message);
  }
  return data as T;
}

/** Deploy rollouts/skew are transient: calm copy, never the raw platform code. */
export function isDeployRolloutMessage(message: string): boolean {
  return /DEPLOYMENT_ROLLED_OUT|deployment[_ ]rolled|skew[_ ]protection|deployment[_ ]not[_ ]found/i.test(message);
}

export const DEPLOY_ROLLOUT_MESSAGE =
  "Knowrevo just updated. Give it a few seconds, then try again — nothing was lost.";

export function errorMessage(err: unknown): string {
  // A user Stop aborts the in-flight fetch; the raw DOMException text
  // ("signal is aborted without reason") must never reach the UI.
  if (
    err &&
    typeof err === "object" &&
    ((err as { name?: unknown }).name === "AbortError" ||
      (err instanceof Error &&
        /signal is aborted|operation was aborted|request (was )?aborted/i.test(err.message)))
  ) {
    return "Stopped.";
  }
  const raw = err instanceof Error ? err.message : describeError(err);
  if (raw && isDeployRolloutMessage(raw)) return DEPLOY_ROLLOUT_MESSAGE;
  if (err instanceof Error) {
    const nested = extractErrorMessageFromJson(err.message);
    if (nested?.code === 429 || nested?.status === "RESOURCE_EXHAUSTED") {
      return "AI quota or rate limit exceeded (429) for the selected provider. Wait briefly, pick a lighter model, or connect a billing-enabled key in Settings > AI engine.";
    }
    if (nested?.message) return nested.message;
    try {
      const parsed = JSON.parse(err.message) as { error?: unknown };
      const nestedError = describeError(parsed?.error);
      if (nestedError) return nestedError;
    } catch {
      // ignore non-JSON error message
    }
    return describeError(err.message) ?? err.message;
  }
  return describeError(err) ?? "Something went wrong.";
}

export function isQuotaError(err: unknown): boolean {
  const msg = errorMessage(err).toLowerCase();
  return msg.includes("429") || msg.includes("quota") || msg.includes("rate limit") || msg.includes("resource_exhausted");
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
