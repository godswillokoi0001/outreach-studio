/**
 * Suggested replies for prospect responses (server generation).
 * AI preferred via LLMGateway provider failover; deterministic fallback
 * guarantees a usable suggestion when providers are unavailable.
 */
import { DEFAULT_SETTINGS, type Lead, type Message, type Settings } from "./types";
import { fallbackSuggestedReply } from "./suggested-reply-fallback";

export { fallbackSuggestedReply } from "./suggested-reply-fallback";
export type { SuggestedReplyInput } from "./suggested-reply-fallback";

export interface GeneratedSuggestedReply {
  suggestedReply: string;
  classification: string;
  summary: string | null;
  recommendedAction: string | null;
  source: "ai" | "fallback";
}

/**
 * AI-first generation with provider failover (via analyseReplyServer /
 * LLMGateway), bounded so a cooling provider can never stall reply sync,
 * and a deterministic fallback on any failure or empty AI output.
 */
export async function generateSuggestedReplyServer(input: {
  ownerId: string;
  replyText: string;
  classification?: string | null;
  lead: Partial<Lead> & { id: string };
  settings?: Settings | null;
  threadMessages?: Message[];
  timeoutMs?: number;
}): Promise<GeneratedSuggestedReply> {
  const settings = input.settings ?? { ...DEFAULT_SETTINGS };
  const fallback = (): GeneratedSuggestedReply => ({
    suggestedReply: fallbackSuggestedReply({
      classification: input.classification,
      body: input.replyText,
      business: input.lead.business,
      contactName: input.lead.contact_name,
      senderName: settings.sender_name,
    }),
    classification: input.classification ?? "other",
    summary: null,
    recommendedAction: null,
    source: "fallback",
  });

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
    const suggested = (analysis.suggested_reply || analysis.draft_reply || "").trim();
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
