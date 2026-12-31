// Pure, client-safe reply-context classification.
//
// Some replies are not buying signals at all: an out-of-office notice, a
// machine auto-reply (ticket created / unmonitored mailbox), or someone
// applying for a job. Pitching into any of those is wrong — an OOO/auto
// mailbox can loop, and a job applicant deserves a courteous thank-you, not
// a sales follow-up. This classifier runs BEFORE any AI suggestion so a
// misclassified "interested" can never turn one of these into a pitch.

export type ReplyContextKind = "out_of_office" | "auto_reply" | "job_application" | "not_interested";

export interface ReplyContext {
  kind: ReplyContextKind;
  /** True when no sales pitch should be suggested for this reply. */
  noPitch: true;
  /** Plain-English next step shown to the operator. */
  recommendedAction: string;
  /** One-line summary of what this reply actually is. */
  summary: string;
  /** Return date mentioned in an OOO notice, verbatim, when present. */
  returnDate: string | null;
}

const OOO_PATTERNS: RegExp[] = [
  /\bout[- ]of[- ](?:the )?office\b/i,
  /\bnot in (?:the )?office\b/i,
  /\baway from (?:my|the) desk\b/i,
  /\bcurrently (?:out|away)\b.*\b(?:office|return|back|leave)\b/i,
  /\bwill (?:respond|reply) when i (?:return|am back|get back)\b/i,
  /\baway from (?:the )?office\b/i,
  /\bon (?:annual )?(?:leave|vacation|holiday|a break|sabbatical|maternity leave|paternity leave|parental leave)\b/i,
  /\b(?:i am|i'm|we are|we're) (?:currently )?(?:away|on leave)\b/i,
  /\bwill (?:return|be back) (?:on|after|when)\b/i,
  /\breturning (?:on|to (?:the )?office)\b/i,
  /\blimited access to (?:my )?(?:e-?mail|inbox)\b/i,
  /\bauto[- ]?reply\b.*\b(?:away|office|leave|vacation|holiday|return)\b/i,
];

const AUTO_REPLY_PATTERNS: RegExp[] = [
  /\bauto[- ]?(?:reply|response|responder)\b/i,
  /\bautomatic (?:reply|response)\b/i,
  /\bthis is an automated (?:message|reply|response|e-?mail)\b/i,
  /\bdo not reply to this (?:e-?mail|message)\b/i,
  /\bthis (?:mailbox|inbox|e-?mail address) is (?:not monitored|unmonitored)\b/i,
  /\b(?:ticket|case|request) (?:has been )?(?:created|received|logged|opened)\b/i,
  /\byour (?:message|e-?mail|request|enquiry|inquiry) has been received\b/i,
  /\bthank you for (?:contacting|e-?mailing) us[.!]?\s+(?:we|our team) will (?:get back|respond|reply)\b/i,
  /\bwe (?:have )?received your (?:message|e-?mail|request)\b.*\b(?:respond|reply|get back)\b/i,
  /\bconfirmation of receipt\b/i,
];

// A person seeking work from the prospect (or from the sender): first-person
// application language, CV/resume attached, or asking about openings. Plain
// mentions of hiring inside a business reply ("we just hired a pastor") must
// NOT match, so every pattern requires applicant framing.
const JOB_APPLICATION_PATTERNS: RegExp[] = [
  /\b(?:i am|i'm|i would like to|i wish to|i want to|writing to|applying to) apply(?:ing)? for\b/i,
  /\bapplication for (?:the )?(?:position|role|job|vacancy|opening)\b/i,
  /\b(?:attached|enclosed) (?:is )?(?:my )?(?:cv|resume|résumé|cover letter)\b/i,
  /\bmy (?:cv|resume|résumé) is attached\b/i,
  /\bplease (?:find|see) (?:attached )?(?:my )?(?:cv|resume|résumé)\b/i,
  /\binterested in (?:the|a|any) (?:position|role|job|vacancy|opening)\b/i,
  /\b(?:are you|is (?:the|your) (?:church|team|organisation|organization|company)) (?:currently )?hiring\b/i,
  /\bany (?:job )?(?:openings|vacancies|positions available)\b/i,
  /\bconsider me for (?:the|a|any) (?:position|role|job|vacancy|opening)\b/i,
  /\bseeking (?:a )?(?:position|role|job|employment|work) (?:at|with|in)\b/i,
];

// Clear human declines. Negation is the whole meaning here: "no interest"
// must never be read as interest merely because it contains that word, and
// "we already have a website" is a closed door, not curiosity. These run
// deterministically before any AI/fast keyword classification.
const DECLINE_PATTERNS: RegExp[] = [
  /\bno interest\b/i,
  /\bnot (?:really )?interested\b/i,
  /\bno thank(?:s| you)\b/i,
  /\b(?:we|i)(?:'re| are| am)? (?:all set|good|fine|happy with (?:our|the) (?:current )?(?:website|site|provider|setup))\b/i,
  /\b(?:we|i) (?:already )?have (?:a|our|an existing|a new) (?:website|site|web designer|developer|provider)\b/i,
  /\balready have (?:a|our) (?:website|site)\b/i,
  /\b(?:we|i) (?:do not|don't|dont) need (?:a|any|this|your|a new)? ?(?:website|site|redesign|help|services)?\b/i,
  /\bno need (?:for|thanks|thank you)\b/i,
  /\bnot (?:looking|in the market) for\b/i,
  /\bplease (?:do not|don't|dont) (?:contact|email|follow up)\b/i,
];

// A decline followed by a genuine opening ("not interested in a call, but
// please send the concept / what would it cost?") is not a closed door.
const DECLINE_REOPENING = /\b(?:but|however|although)\b[^.!?]{0,120}\b(?:send|share|show|tell me more|interested in|price|pricing|cost|quote|call me|let'?s talk)\b/i;

function unquotedReplyText(subject: string, body: string): string {
  const lines = body.split(/\r?\n/);
  const kept: string[] = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue;
    if (/^\s*on .+ wrote:\s*$/i.test(line)) break;
    if (/^\s*-{2,}\s*(?:original message|forwarded message)\s*-{2,}/i.test(line)) break;
    kept.push(line);
  }
  return `${subject}\n${kept.join("\n")}`.trim();
}

function extractReturnDate(text: string): string | null {
  const match =
    text.match(
      /\b(?:return(?:ing)?(?: to (?:the )?office)?|back|respond(?:ing)?|reply(?:ing)?)\s+(?:on\s+|after\s+)?((?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)[^.,\n]{0,24}|\d{1,2}(?:st|nd|rd|th)?\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)(?:\s+\d{4})?|(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)/i,
    ) ?? null;
  const value = match?.[1]?.trim().replace(/\s+/g, " ");
  return value && value.length <= 40 ? value : null;
}

/**
 * Classify the no-pitch contexts. Returns null for ordinary human replies,
 * which keep their normal classification/suggestion flow.
 *
 * Order matters: an OOO notice usually also says "automatic reply", and an
 * application acknowledgement is an auto-reply, not an application — so OOO
 * wins first, then auto-reply, then a human job application.
 */
export function classifyReplyContext(input: {
  subject?: string | null;
  body?: string | null;
  classification?: string | null;
}): ReplyContext | null {
  const text = `${input.subject ?? ""}\n${input.body ?? ""}`.trim();
  const stored = (input.classification ?? "").trim().toLowerCase();

  const isOoo = OOO_PATTERNS.some((pattern) => pattern.test(text)) || stored === "out_of_office";
  if (isOoo && text) {
    const returnDate = extractReturnDate(text);
    return {
      kind: "out_of_office",
      noPitch: true,
      returnDate,
      summary: returnDate
        ? `Out-of-office auto-reply; they mention returning ${returnDate}.`
        : "Out-of-office auto-reply; nobody has read the email yet.",
      recommendedAction: returnDate
        ? `Wait — do not reply now. Follow up after ${returnDate}, once they are back.`
        : "Wait — do not reply now. Follow up once they are back in the office.",
    };
  }
  if (stored === "out_of_office") {
    return {
      kind: "out_of_office",
      noPitch: true,
      returnDate: null,
      summary: "Out-of-office auto-reply; nobody has read the email yet.",
      recommendedAction: "Wait — do not reply now. Follow up once they are back in the office.",
    };
  }

  if (AUTO_REPLY_PATTERNS.some((pattern) => pattern.test(text)) || stored === "auto_reply") {
    return {
      kind: "auto_reply",
      noPitch: true,
      returnDate: null,
      summary: "Automated acknowledgement; no person has replied yet.",
      recommendedAction:
        "Wait — this is an automated acknowledgement, not a person. Do not pitch into it; check back if a human reply arrives.",
    };
  }

  const humanText = unquotedReplyText(input.subject ?? "", input.body ?? "");
  if (
    (DECLINE_PATTERNS.some((pattern) => pattern.test(humanText)) || stored === "not_interested") &&
    !DECLINE_REOPENING.test(humanText)
  ) {
    return {
      kind: "not_interested",
      noPitch: true,
      returnDate: null,
      summary: "They declined — not interested. This is not a positive reply.",
      recommendedAction:
        "Stop follow-ups for this prospect. Thank them briefly and close the loop; do not pitch again.",
    };
  }

  if (JOB_APPLICATION_PATTERNS.some((pattern) => pattern.test(text)) || stored === "job_application") {
    return {
      kind: "job_application",
      noPitch: true,
      returnDate: null,
      summary: "Job application or enquiry about openings — not a buying reply.",
      recommendedAction:
        "Thank them courteously and point them to the right hiring contact if you know it. Do not pitch; this is not a sales conversation.",
    };
  }

  return null;
}

/**
 * A stored suggestion is stale when the no-pitch context disagrees with the
 * stored classification (e.g. an automatic reply saved as "objection" with a
 * sales pitch). Opening such a reply must regenerate, not just display it.
 */
export function replySuggestionNeedsContextRegeneration(input: {
  subject?: string | null;
  body?: string | null;
  classification?: string | null;
  draftReply?: string | null;
}): boolean {
  const context = classifyReplyContext(input);
  if (!context) return false;
  const stored = (input.classification ?? "").trim().toLowerCase();
  if (stored !== context.kind) return true;
  const draft = (input.draftReply ?? "").trim();
  if (!draft) return true;
  if (context.kind === "not_interested") {
    return !/close the loop|won't follow up|will not follow up/i.test(draft);
  }
  if (context.kind === "job_application") {
    return !/not the right person for hiring|wish you well with your application/i.test(draft);
  }
  return !/wait — do not send this yet/i.test(draft);
}
