/**
 * Suggested replies for prospect responses (server generation).
 * AI preferred via LLMGateway provider failover; deterministic fallback
 * guarantees a usable suggestion when providers are unavailable.
 */
import { DEFAULT_SETTINGS, type Lead, type Message, type Settings } from "./types";
import { fallbackSuggestedReply, sanitizeSuggestedReply, type SuggestedReplyInput } from "./suggested-reply-fallback";
import { classifyReplyContext } from "./reply-context";

export { fallbackSuggestedReply, sanitizeSuggestedReply, suggestedReplyNeedsRegeneration } from "./suggested-reply-fallback";
export type { SuggestedReplyInput } from "./suggested-reply-fallback";

export interface GeneratedSuggestedReply {
  suggestedReply: string;
  classification: string;
  summary: string | null;
  recommendedAction: string | null;
  source: "ai" | "fallback";
}

function replyInput(input: {classification?: string|null; subject?: string|null; replyText: string; lead: Partial<Lead>; settings: Settings}): SuggestedReplyInput {
  return { classification: input.classification, subject: input.subject, body: input.replyText, business: input.lead.business, contactName: input.lead.contact_name, contactNameVerified: input.lead.contact_name_verified === true && Boolean(input.lead.contact_name_evidence?.quote?.trim()), senderName: input.settings.sender_name };
}

/**
 * AI-first generation with provider failover (via analyseReplyServer /
 * LLMGateway), bounded so a cooling provider can never stall reply sync,
 * and a deterministic fallback on any failure or empty AI output.
 */
export async function generateSuggestedReplyServer(input: {
  ownerId: string;
  replyText: string;
  subject?: string | null;
  classification?: string | null;
  lead: Partial<Lead> & { id: string };
  settings?: Settings | null;
  threadMessages?: Message[];
  timeoutMs?: number;
}): Promise<GeneratedSuggestedReply> {
  const settings = input.settings ?? { ...DEFAULT_SETTINGS };
  const fallback = (): GeneratedSuggestedReply => ({
    suggestedReply: fallbackSuggestedReply(replyInput({classification:input.classification,subject:input.subject,replyText:input.replyText,lead:input.lead,settings})),
    classification: input.classification ?? "other",
    summary: null,
    recommendedAction: null,
    source: "fallback",
  });

  // No-pitch contexts never reach the AI: an out-of-office notice, a machine
  // auto-reply, or a job application gets the wait/thank suggestion, with the
  // context classification and next step recorded honestly.
  const context = classifyReplyContext({
    subject: input.subject,
    body: input.replyText,
    classification: input.classification,
  });
  if (context) {
    return {
      suggestedReply: fallbackSuggestedReply(replyInput({classification:context.kind,subject:input.subject,replyText:input.replyText,lead:input.lead,settings})),
      classification: context.kind,
      summary: context.summary,
      recommendedAction: context.recommendedAction,
      source: "fallback",
    };
  }

  try {
    const { analyseReplyServer } = await import("./intelligence");
    const { runWithOwnerAiContext } = await import("./ai/context");
    const timeoutMs = input.timeoutMs ?? 20_000;
    const analysis = await Promise.race([
      runWithOwnerAiContext({ ownerId: input.ownerId, feature: "analyse_reply" }, () =>
        analyseReplyServer(
          input.replyText,
          input.lead as Lead,
          settings,
          "",
          undefined,
          { ownerId: input.ownerId, threadMessages: input.threadMessages ?? [] },
        ),
      ),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("suggested reply AI timed out")), timeoutMs),
      ),
    ]);
    const suggested = sanitizeSuggestedReply((analysis.suggested_reply || analysis.draft_reply || "").trim(), replyInput({classification:analysis.classification,subject:input.subject,replyText:input.replyText,lead:input.lead,settings}));
    if (!suggested) return fallback();
    return {
      suggestedReply: suggested,
      classification: analysis.classification,
      summary: analysis.summary || null,
      recommendedAction: analysis.recommended_action || null,
      source: "ai",
    };
  } catch {
    return fallback();
  }
}
