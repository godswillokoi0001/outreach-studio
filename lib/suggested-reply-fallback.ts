// Pure deterministic suggested-reply fallback (client-safe, no server imports).
import { cleanOrgDisplayName, sanitizeContactName } from "./contact-name";
import { classifyReplyContext } from "./reply-context";

export interface SuggestedReplyInput {
  classification?: string | null;
  body?: string | null;
  subject?: string | null;
  business?: string | null;
  contactName?: string | null;
  /** Only a name verified with evidence may be greeted. */
  contactNameVerified?: boolean | null;
  senderName?: string | null;
}

// Pronouns, sentence fragments and scraped labels are never people. "He"
// came from an unverified fragment and was greeted as though it were a name.
const NON_PERSON_TOKENS = new Set([
  "he", "she", "they", "we", "you", "it", "this", "that", "these", "those",
  "the", "a", "an", "and", "but", "or", "if", "when", "what", "who", "why",
  "how", "yes", "no", "thanks", "thank", "hello", "hi", "dear", "team",
  "office", "info", "admin", "church", "unknown", "verified", "google",
  "listing", "pastor", "reverend", "rev", "dr", "mr", "mrs", "ms",
]);

export function verifiedReplyFirstName(input: SuggestedReplyInput): string | null {
  if (input.contactNameVerified !== true) return null;
  const clean = sanitizeContactName(input.contactName, { companyName: input.business }).name;
  const first = clean?.split(/\s+/)[0]?.replace(/[^A-Za-z'-]/g, "") ?? "";
  if (first.length < 3 || NON_PERSON_TOKENS.has(first.toLowerCase())) return null;
  return first.charAt(0).toUpperCase() + first.slice(1);
}

function opening(input: SuggestedReplyInput, sentence: string): string {
  const name = verifiedReplyFirstName(input);
  // A reply continues a conversation; it does not restart with a cold
  // greeting. Only a verified person gets named, otherwise start naturally.
  return name ? `Hi ${name},\n\n${sentence}` : sentence;
}

function signOff(senderName?: string | null): string {
  const name = (senderName ?? "").trim().split(/\s+/)[0];
  return name ? `\n\nBest,\n${name}` : "\n\nBest regards";
}

function cleanBusiness(input: SuggestedReplyInput): string | null {
  // "Verified Google listing" is provenance, not an organisation. Other
  // labels/domains are likewise omitted rather than turned into copy.
  return cleanOrgDisplayName(input.business);
}

/**
 * Make an AI/stored suggestion safe to show: remove an unverified or fragment
 * greeting and never let a provenance label pose as the business. The rest
 * of a good contextual reply is preserved.
 */
export function sanitizeSuggestedReply(text: string, input: SuggestedReplyInput): string {
  let out = String(text ?? "").trim();
  if (!out) return out;
  const verified = verifiedReplyFirstName(input);
  const greeting = out.match(/^(?:hi|hello|hey|dear)\s+([^,\n!]{1,60})[,!]\s*/i);
  if (greeting) {
    const greeted = greeting[1].trim().replace(/^(?:pastor|rev\.?|reverend|dr\.?|mr\.?|mrs\.?|ms\.?)\s+/i, "");
    if (!verified || greeted.toLowerCase() !== verified.toLowerCase()) {
      out = out.slice(greeting[0].length).trimStart();
      out = out.charAt(0).toUpperCase() + out.slice(1);
    }
  } else if (/^(?:hi|hello|hey|dear)[,!]\s*/i.test(out)) {
    out = out.replace(/^(?:hi|hello|hey|dear)[,!]\s*/i, "");
    out = out.charAt(0).toUpperCase() + out.slice(1);
  }
  const business = cleanBusiness(input);
  if (!business) {
    out = out
      .replace(/\s+for\s+(?:a\s+)?verified google listing\b/gi, "")
      .replace(/\bverified google listing\b/gi, "your church")
      .replace(/\s+for\s+(?:a\s+)?google listing\b/gi, "");
  }
  return out.trim();
}

export function suggestedReplyNeedsRegeneration(
  text: string | null | undefined,
  input: SuggestedReplyInput,
): boolean {
  const draft = String(text ?? "").trim();
  if (!draft) return true;
  return sanitizeSuggestedReply(draft, input) !== draft;
}

/** Deterministic fallback: natural continuation, invents nothing. */
export function fallbackSuggestedReply(input: SuggestedReplyInput): string {
  const cls = (input.classification ?? "other").toLowerCase();
  const bye = signOff(input.senderName);
  const business = cleanBusiness(input);
  const forBusiness = business ? ` for ${business}` : "";
  const body = String(input.body ?? "");
  const asksQuestion = /\?/.test(body);
  const say = (sentence: string) => `${opening(input, sentence)}${bye}`;

  const context = classifyReplyContext({
    subject: input.subject,
    body: input.body,
    classification: input.classification,
  });
  if (context?.kind === "out_of_office") {
    const when = context.returnDate ? ` after ${context.returnDate}` : " once they are back";
    return say(`[Wait — do not send this yet. This was an out-of-office auto-reply, so nobody has read your email. Follow up${when} instead.]\n\nThank you for the update. I'll follow up${when} — no need to reply to this in the meantime. Hope you have a good break.`);
  }
  if (context?.kind === "auto_reply") {
    return say("[Wait — do not send this yet. This was an automated acknowledgement, not a person replying. Replying now would pitch into a machine; wait for a human response.]\n\nThank you for confirming receipt. I'll wait to hear from the team.");
  }
  if (context?.kind === "not_interested") {
    return say("Thank you for replying and letting me know. I completely understand, and I'll close the loop on my end and won't follow up. If things change down the road, you're welcome to reach out any time.");
  }
  if (context?.kind === "job_application") {
    return say("Thank you for getting in touch, and for your interest in joining the team. I'm not the right person for hiring decisions, so I can't promise anything on that front — but I appreciate you reaching out, and I wish you well with your application.");
  }

  switch (cls) {
    case "unsubscribe":
      return say("Understood — I've removed you from our list, so you won't hear from us again. Sorry for the interruption, and thank you for letting me know.");
    case "not_interested":
      return say("Thank you for replying and letting me know. I completely understand, and I'll close the loop on my end and won't follow up. If things change down the road, you're welcome to reach out any time.");
    case "out_of_office":
      return say("Thank you for the update. I'll follow up after you're back — no need to reply to this in the meantime. Hope you have a good break.");
    case "pricing":
      return say(`Thank you for asking. The right figure depends on what you'd like included${forBusiness}, and I don't want to quote you something inaccurate. Could you tell me a little about what you have in mind — for example, whether it's a refresh of the current site or something new? Once I understand that, I'll send a clear breakdown with no obligation.`);
    case "referral":
      return say("Thank you for pointing me in the right direction — I really appreciate it. Would you be comfortable introducing us, or is it better if I reach out directly and mention you suggested it?");
    case "objection":
      return say("Thank you for being honest with me — that helps. Can I ask what the main concern is on your side? If it's timing or budget, I'm happy to suggest a smaller first step; and if it's simply not a fit, I'll understand completely.");
    case "interested":
      return say(
        asksQuestion
          ? "Thanks for replying. Happy to answer that properly rather than guess — could you tell me a little more about what you'd like to know first?"
          : "Thanks for replying. I can send over a simple homepage idea if you'd like to see what I have in mind. Just say yes and I'll put it together.",
      );
    case "more_info":
      return say("Thanks for replying. What would be most useful first: examples of similar work, how the process works, or a simple homepage idea so you can see the direction?");
    default:
      return say(
        asksQuestion
          ? "Thanks for replying. I want to answer that properly — could you tell me a little more about what you have in mind?"
          : "Thanks for replying. Could you tell me a little more about what would be most helpful from here?",
      );
  }
}
