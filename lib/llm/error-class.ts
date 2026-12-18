/**
 * Stable failure taxonomy written to ai_execution_logs so Admin can tell a
 * billing block apart from a burst rate limit, a timeout or a bad model reply.
 */
export type AiErrorClass =
  | "none"
  | "provider_unavailable"
  | "invalid_credentials"
  | "billing_restricted"
  | "quota_exhausted"
  | "rate_limited"
  | "timeout"
  | "unsupported_capability"
  | "invalid_model_response"
  | "application_error";

export interface AiFailureFacts {
  status?: number;
  message?: string;
  authFailed?: boolean;
  billingExhausted?: boolean;
  quotaExhausted?: boolean;
  rateLimited?: boolean;
  modelNotFound?: boolean;
  modelUnsupported?: boolean;
}

export function classifyAiFailure(facts: AiFailureFacts): AiErrorClass {
  const status = facts.status ?? 0;
  const msg = facts.message ?? "";

  if (facts.authFailed || status === 401 || status === 403) return "invalid_credentials";
  if (
    facts.billingExhausted ||
    status === 402 ||
    /insufficient\s+(?:credit|balance|funds|quota)|billing|payment required|no resource package|resource package|top.?up/i.test(
      msg,
    )
  ) {
    return "billing_restricted";
  }
  if (facts.quotaExhausted || /per.?day|daily.*(?:quota|limit)|free allocation|\brpd\b|\btpd\b/i.test(msg)) {
    return "quota_exhausted";
  }
  if (
    /json|parse|structured|empty (?:subject|body|completion|rewrite|response)|invalid response|schema/i.test(
      msg,
    )
  ) {
    return "invalid_model_response";
  }
  if (facts.rateLimited || status === 429 || /rate limit|too many requests/i.test(msg)) {
    return "rate_limited";
  }
  if (status === 408 || status === 504 || /timed out|timeout|aborted|abort/i.test(msg)) return "timeout";
  if (
    facts.modelUnsupported ||
    facts.modelNotFound ||
    status === 400 ||
    status === 404 ||
    status === 410 ||
    status === 413 ||
    status === 422 ||
    /not supported|unsupported|does not support|not enabled|not found|no longer available|deprecated|retired/i.test(
      msg,
    )
  ) {
    return "unsupported_capability";
  }
  if (status >= 500 || /network error|econn|socket|upstream/i.test(msg)) return "provider_unavailable";
  return "application_error";
}

/** Classify a stored probe/error message that has no structured facts. */
export function classifyProbeError(message: string): AiErrorClass {
  const text = message ?? "";
  const statusMatch = text.match(/\b(401|402|403|404|408|410|413|422|429|500|502|503|504)\b/);
  const status = statusMatch ? Number(statusMatch[1]) : undefined;
  return classifyAiFailure({ status, message: text });
}

export const AI_ERROR_CLASS_LABELS: Record<AiErrorClass, string> = {
  none: "No error",
  provider_unavailable: "Provider unavailable",
  invalid_credentials: "Invalid credentials",
  billing_restricted: "Billing restricted",
  quota_exhausted: "Quota exhausted",
  rate_limited: "Rate limited",
  timeout: "Timeout",
  unsupported_capability: "Unsupported model capability",
  invalid_model_response: "Invalid model response",
  application_error: "Application error",
};
