// In-app help center content. Kept as data so search and tests share one
// source, and so copy stays honest about how Knowrevo actually behaves.

/** Existing public contact address (also used on the legal pages). */
export const SUPPORT_EMAIL = "hello@godswillokoi.site";

export interface HelpTopic {
  id: string;
  title: string;
  /** Short answer shown first. */
  summary: string;
  /** Detail lines; plain text, no markup. */
  details: string[];
  href?: string;
  hrefLabel?: string;
  keywords: string;
}

export const HELP_TOPICS: HelpTopic[] = [
  {
    id: "getting-started",
    title: "Getting started, in order",
    summary:
      "Add your business knowledge, connect Google, import leads, create a campaign, review drafts, then send.",
    details: [
      "The checklist on this page and on the Dashboard is read from your real workspace, so a step only shows as done when the data proves it.",
      "Nothing sends before you approve it in Email Review, and only emails that pass Gatekeeper can be approved.",
    ],
    href: "/",
    hrefLabel: "Open Dashboard",
    keywords: "start setup onboarding first steps checklist new account",
  },
  {
    id: "gatekeeper",
    title: "Why is an email held by Gatekeeper?",
    summary:
      "Gatekeeper checks every draft before approval. Held or blocked emails can never be approved or sent.",
    details: [
      "Common reasons: an unverified or risky recipient address, a greeting that does not match the contact, placeholder text, or copy that does not match your business knowledge.",
      "Open the held email in Email Review to see the exact reason and the suggested fix. Fixing and re-running re-checks the email; it is approved only if it then passes.",
    ],
    href: "/review",
    hrefLabel: "Open Email Review",
    keywords: "held blocked gatekeeper approve cannot approve fix rerun quality check",
  },
  {
    id: "google-connection",
    title: "Google is connected but Gmail cannot send",
    summary:
      "A connection without send permission can read, but not send. Reconnect and approve sending on Google's consent screen.",
    details: [
      "Integrations shows whether your connection is verified as able to send — a connected badge alone does not prove it.",
      "If Google shows an unverified-app warning during reconnect, that is Google's review status for the app, not a problem with your account.",
    ],
    href: "/integrations",
    hrefLabel: "Open Integrations",
    keywords: "gmail connect reconnect permission scope cannot send google workspace sheets",
  },
  {
    id: "import-leads",
    title: "Importing leads from Google Sheets",
    summary:
      "Import from Sheets, then let research verify each contact before anything is drafted.",
    details: [
      "Addresses are checked at import and again during research. Leads without a verified contact stay in Needs contact and are never drafted or sent to.",
      "Duplicates are skipped and reported in the import result, so re-importing the same sheet does not create copies.",
    ],
    href: "/sheets",
    hrefLabel: "Open Google Sheets",
    keywords: "import sheet spreadsheet csv leads duplicates verify email mx needs contact",
  },
  {
    id: "sending-limits",
    title: "Daily sending limits and scheduling",
    summary:
      "Approved emails send from your Gmail within your daily limit; anything beyond it waits for the next eligible window.",
    details: [
      "The Dashboard shows how many sends you have used today, follow-ups included. Deferred emails keep a fixed next time rather than drifting.",
      "Scheduled times aim for the prospect's morning. An email that is due but over the daily cap is not lost — it stays queued and says so.",
    ],
    href: "/sent",
    hrefLabel: "Open Sent emails",
    keywords: "daily limit cap schedule scheduled deferred queue send window timezone",
  },
  {
    id: "replies-followups",
    title: "Replies, follow-ups, and suggested replies",
    summary:
      "When a prospect replies, their follow-ups stop. Conversations shows the reply with a suggested response you can edit.",
    details: [
      "Out-of-office and other automated replies are labelled as what they are, with a wait suggestion instead of a pitch. Job applications get a courteous thank-you suggestion, not a sales reply.",
      "Automatic follow-ups only run when you have turned them on; a reply, an unsubscribe, or a bounce stops them for that contact.",
    ],
    href: "/conversations",
    hrefLabel: "Open Conversations",
    keywords: "reply replies follow-up followup suggested out of office auto reply job application unsubscribe stop",
  },
  {
    id: "failed-sends",
    title: "An email failed or bounced",
    summary:
      "Failed and bounced emails stay visible with their reason. Delivered emails are never resent.",
    details: [
      "Open Sent emails and filter to failed/bounced to see why. Fix-and-rerun re-verifies the address and re-checks the copy through Gatekeeper before any resend.",
      "If an address cannot be verified, the email stays held rather than risking your sender reputation.",
    ],
    href: "/sent",
    hrefLabel: "Open Sent emails",
    keywords: "failed bounce bounced delivery error resend fix rerun undeliverable",
  },
  {
    id: "knowledge",
    title: "Business knowledge and onboarding answers",
    summary:
      "Drafts are written from your knowledge base. The more accurate it is, the less you need to edit.",
    details: [
      "Update sections in Knowledge base, or re-run onboarding to refresh your profile. Changes apply to new drafts; already-approved emails keep the copy you approved.",
      "Missing profile details are listed on the Dashboard checklist until they are filled in.",
    ],
    href: "/knowledge",
    hrefLabel: "Open Knowledge base",
    keywords: "knowledge base profile onboarding business details offer voice edit",
  },
  {
    id: "support",
    title: "Contact support",
    summary: `Email ${SUPPORT_EMAIL} and include what you were doing, what you expected, and what happened instead.`,
    details: [
      "Screenshots of the exact error message help most. Never send passwords, API keys, or authenticator codes — support will never ask for them.",
      "For a sending problem, include the prospect's email domain and the time shown in Sent emails so the send can be traced.",
    ],
    keywords: "support contact help email bug problem report",
  },
];

export function searchHelpTopics(query: string): HelpTopic[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return HELP_TOPICS;
  const terms = needle.split(/\s+/).filter(Boolean);
  return HELP_TOPICS.filter((topic) => {
    const haystack =
      `${topic.title} ${topic.summary} ${topic.details.join(" ")} ${topic.keywords}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
