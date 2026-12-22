// Truthful getting-started checklist, derived only from real workspace
// state. A step is "done" only when the underlying data proves it — never
// from a stored flag the user (or a bug) could have set without doing it.

export interface GettingStartedState {
  /** Business knowledge / profile essentials are present. */
  knowledgeReady: boolean;
  missingProfileDetails?: string[];
  /** A Google token exists (connected, send permission unverified). */
  googleConnected: boolean;
  /** Verified Gmail send permission; null = not yet verified either way. */
  googleCanSend: boolean | null;
  leadsTotal: number;
  campaignsTotal: number;
  /** Drafts written (generated/pending/approved/scheduled/sent). */
  draftsTotal: number;
  /** Emails actually confirmed sent. */
  sentTotal: number;
}

export interface GettingStartedStep {
  id: "knowledge" | "google" | "leads" | "campaign" | "review" | "sent";
  href: string;
  title: string;
  hint: string;
  done: boolean;
}

export function buildGettingStartedChecklist(state: GettingStartedState): {
  steps: GettingStartedStep[];
  doneCount: number;
  total: number;
  complete: boolean;
  nextStep: GettingStartedStep | null;
} {
  const missing = (state.missingProfileDetails ?? []).filter(Boolean);
  const steps: GettingStartedStep[] = [
    {
      id: "knowledge",
      href: "/knowledge",
      title: "Business knowledge",
      hint: state.knowledgeReady
        ? "Added — drafts are written from this"
        : missing.length
          ? `Missing: ${missing.join(", ")}`
          : "Add your business details",
      done: state.knowledgeReady,
    },
    {
      id: "google",
      href: "/integrations",
      title: "Google connection",
      // A token alone does not prove Gmail can send; only a verified send
      // permission completes this step.
      hint:
        state.googleCanSend === true
          ? "Gmail connected and can send"
          : state.googleConnected && state.googleCanSend === false
            ? "Connected, but Gmail cannot send — reconnect and approve sending"
            : state.googleConnected
              ? "Connected — send permission not verified yet"
              : "Connect Gmail to send and sync replies",
      done: state.googleCanSend === true,
    },
    {
      id: "leads",
      href: "/sheets",
      title: "Leads",
      hint: state.leadsTotal > 0 ? `${state.leadsTotal} imported` : "Import a sheet or add leads",
      done: state.leadsTotal > 0,
    },
    {
      id: "campaign",
      href: "/campaigns",
      title: "First campaign",
      hint: state.campaignsTotal > 0 ? `${state.campaignsTotal} created` : "Create your first campaign",
      done: state.campaignsTotal > 0,
    },
    {
      id: "review",
      href: "/review",
      title: "Review a draft",
      hint:
        state.draftsTotal > 0
          ? `${state.draftsTotal} draft${state.draftsTotal === 1 ? "" : "s"} written — approve only what passes Gatekeeper`
          : "Drafts appear here for your approval",
      done: state.draftsTotal > 0,
    },
    {
      id: "sent",
      href: "/sent",
      title: "First email sent",
      hint: state.sentTotal > 0 ? `${state.sentTotal} sent` : "Nothing sent yet",
      done: state.sentTotal > 0,
    },
  ];
  const doneCount = steps.filter((step) => step.done).length;
  return {
    steps,
    doneCount,
    total: steps.length,
    complete: doneCount === steps.length,
    nextStep: steps.find((step) => !step.done) ?? null,
  };
}
