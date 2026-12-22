// Pure deterministic suggested-reply fallback (client-safe, no server imports).

export interface SuggestedReplyInput {
  classification?: string | null;
  body?: string | null;
  subject?: string | null;
  business?: string | null;
  contactName?: string | null;
  senderName?: string | null;
}

function firstName(contactName?: string | null): string | null {
  const clean = (contactName ?? "")
    .replace(/^(pastor|rev\.?|reverend|dr\.?|mr\.?|mrs\.?|ms\.?)\s+/i, "")
    .trim();
  const first = clean.split(/\s+/)[0]?.replace(/[^A-Za-z'-]/g, "");
  if (!first || /^(team|office|info|admin|church|unknown)$/i.test(first)) return null;
  return first.charAt(0).toUpperCase() + first.slice(1);
}

function greeting(input: SuggestedReplyInput): string {
  const name = firstName(input.contactName);
  return name ? `Hi ${name},` : "Hello,";
}

function signOff(senderName?: string | null): string {
  const name = (senderName ?? "").trim().split(/\s+/)[0];
  return name ? `\n\nBest,\n${name}` : "\n\nBest regards";
}

/** Deterministic fallback: warm, specific to the reply class, invents nothing. */
export function fallbackSuggestedReply(input: SuggestedReplyInput): string {
  const cls = (input.classification ?? "other").toLowerCase();
  const hi = greeting(input);
  const bye = signOff(input.senderName);
  const business = (input.business ?? "").trim();
  const forBusiness = business ? ` for ${business}` : "";

  switch (cls) {
    case "unsubscribe":
      return `${hi}\n\nUnderstood — I've removed you from our list, so you won't hear from us again. Sorry for the interruption, and thank you for letting me know.${bye}`;
    case "not_interested":
      return `${hi}\n\nThank you for replying and letting me know. I completely understand, and I'll close the loop on my end. If things change down the road, you're welcome to reach out any time.${bye}`;
    case "out_of_office":
      return `${hi}\n\nThank you for the update. I'll follow up after you're back — no need to reply to this in the meantime. Hope you have a good break.${bye}`;
    case "pricing":
      return `${hi}\n\nThank you for asking. The right figure depends on what you'd like included${forBusiness}, and I don't want to quote you something inaccurate. Could you tell me a little about what you have in mind — for example, whether it's a refresh of the current site or something new? Once I understand that, I'll send a clear breakdown with no obligation.${bye}`;
    case "referral":
      return `${hi}\n\nThank you for pointing me in the right direction — I really appreciate it. Would you be comfortable introducing us, or is it better if I reach out directly and mention you suggested it?${bye}`;
    case "objection":
      return `${hi}\n\nThank you for being honest with me — that helps. Can I ask what the main concern is on your side? If it's timing or budget, I'm happy to suggest a smaller first step; and if it's simply not a fit, I'll understand completely.${bye}`;
    case "interested":
      return `${hi}\n\nThank you for getting back to me — I'm glad it caught your eye. Would it help if I put together a quick homepage concept${forBusiness} so you can see what I have in mind? No cost and no obligation — just something concrete to react to.${bye}`;
    case "more_info":
      return `${hi}\n\nThank you for replying. Happy to share more — what would be most useful for you first: examples of similar work, what the process looks like, or a quick concept${forBusiness} so you can see the direction?${bye}`;
    default:
      return `${hi}\n\nThank you for getting back to me. I appreciate you taking the time to reply. Could you tell me a little more about what would be most helpful from here, and I'll take it from there?${bye}`;
  }
}

