export type LeadStatus =
  | "new"
  | "queued_research"
  | "researched"
  | "qualified"
  | "disqualified"
  | "needs_research"
  | "needs_contact"
  | "email_generated"
  | "approved"
  | "sent"
  | "replied"
  | "bounced"
  | "followup_pending"
  | "converted"
  | "unsubscribed"
  | "suppressed";

export type Priority = "high" | "medium" | "low" | "not_qualified" | "needs_research" | "needs_contact";

export interface Finding {
  area: string;
  observation: string;
  severity: "low" | "medium" | "high";
  evidence: string;
}

export interface AuditEvidenceItem {
  issue: string;
  evidence_type: "lighthouse" | "broken_link" | "dom_visible" | "vision_screenshot";
  proof: string;
  /** Major findings are visitor-facing breakage; minor ones are polish notes. */
  severity?: "major" | "minor";
  /** Page that was actually checked. Without it the item is not verified. */
  source_url?: string;
  /** When the source page was checked (ISO timestamp). */
  checked_at?: string;
  /** Exact words copied from the source page, when the proof quotes it. */
  exact_quote?: string;
  /** "unverified" = model/vision observation or missing provenance: needs check. */
  verification?: "verified" | "unverified";
}

/** A single verified website issue with category, description, fix, and concrete proof. */
export interface VerifiedSiteIssue {
  category: "navigation" | "layout_visual" | "outdated_content" | "performance_mobile" | "missing_pathway" | "broken_link";
  issue: string;
  fix: string;
  evidence_type: "vision_screenshot" | "dom_verified" | "lighthouse" | "http_status" | "date_check";
  proof: string;
  /** Major = a visitor sees a broken/cluttered experience; minor = nitpick. */
  severity?: "major" | "minor";
  /** Page that was actually checked. Without it the issue is not verified. */
  source_url?: string;
  /** When the source page was checked (ISO timestamp). */
  checked_at?: string;
  /** Exact words copied from the source page, when the proof quotes it. */
  exact_quote?: string;
  /** "unverified" = model/vision observation or missing provenance: needs check. */
  verification?: "verified" | "unverified";
}

export interface ResearchProvenance {
  field: "decision_maker" | "appreciation_hook" | "verified_issue";
  value: string;
  source_url: string;
  source_type: "official_site" | "subpage" | "web_search" | "dom_audit" | "lighthouse";
  exact_quote: string;
  confidence: "verified" | "uncertain";
  /** When the source was checked (ISO timestamp), when known. */
  checked_at?: string;
}

export interface ResearchResult {
  business_name_confirmed: boolean;
  industry: string;
  summary: string;
  website_status: "no_site_known" | "unreachable" | "reachable" | "not_checked";
  website_facts: string[];
  verified_facts: { fact: string; source: string }[];
  findings: Finding[];
  inferences: string[];
  opportunities: { opportunity: string; service: string; rationale: string }[];
  recommended_angle: string;
  confidence: number;
  insufficient_data: boolean;
  notes: string;
  checked_at?: string;
  technical_signals?: Record<string, unknown>;
  /** Module 1 Workflow A structured extensions */
  score?: number;
  tier?: "A" | "B" | "C" | "DISQUALIFIED";
  kill_switch_triggered?: boolean;
  disqualification_reason?: string | null;
  missing_data?: string[];
  awareness_level?: string;
  recommended_template_id?: string;
  personalized_hook_candidates?: string[];
  socials?: { platform: string; url: string; verification_status?: string }[];
  contact_source_urls?: { channel: string; value: string; sourceUrl: string }[];
  verified_site_issues?: VerifiedSiteIssue[];
  /**
   * Issues that could not be verified (model/vision observations, or no real
   * source URL/timestamp). Kept visible as needs-check; never cited as proof.
   */
  unverified_site_issues?: VerifiedSiteIssue[];
  /** True when the researched site does not plausibly belong to this lead. */
  entity_mismatch?: boolean;
  entity_mismatch_reason?: string | null;
  /**
   * Verified, quotable facts about the prospect's mission, community and craft.
   * Used for the warm God-Level opening line — never for fault-finding.
   */
  appreciation_hooks?: string[];
  /**
   * Verified visible gaps, kept separate from appreciation so the draft cannot
   * mistake a warm hook for the problem it bridges into.
   */
  opportunity_findings?: VerifiedSiteIssue[];
  /** "limited_public_info" when no public site could be verified live. */
  research_status?: "verified" | "limited_public_info";
  audit_evidence?: AuditEvidenceItem[];
  /** Structured proof for every extracted fact (URL, quote, confidence). */
  provenance?: ResearchProvenance[];
  mobile_screenshot_url?: string | null;
  /** Screenshot URLs captured during deep research (mobile and desktop). */
  desktop_screenshot_url?: string | null;
  email_type?: "direct" | "role_inbox" | "invalid";
  mx_verified?: boolean;
  first_line?: string;
  contact_verification_status?: "Verified" | "Needs Contact Verification" | "Invalid Contact";
  contact_verification_state?: "verified" | "risky" | "unverifiable" | "invalid";
  contact_verification_reason?: string;
  contact_checked_at?: string;
  contact_verified_at?: string;
  /** Real founder/owner/pastor name verified from the live site or web search. */
  decision_maker?: { name: string; role: string } | null;
  /** True when independent research found no verifiable personalization facts. */
  needs_manual_research?: boolean;
  manual_research_reason?: string | null;
  /** 100% verified decision-maker name with stored proof. Only set when at least ONE of Proof A/B/C exists. */
  contact_name_verified?: boolean;
  /** Stored evidence for the verified name: { sourceUrl, quote, matchedRole, method }. */
  contact_name_evidence?: { sourceUrl: string; quote: string; matchedRole: string; method: "live_site_quote" | "work_email" | "linkedin_match" } | null;
  /** Specific email addresses that previously bounced for this lead (only these addresses are blacklisted). */
  bounced_emails?: string[];
}

export interface QualificationResult {
  /** Null when qualification could not run (needs research); never faked as 0. */
  score: number | null;
  category: Priority;
  reasons: string[];
  opportunity: string;
  value_tier: "high" | "medium" | "low" | "unknown";
  recommended_service: string;
  disqualify_reason?: string;
  /** Module 1 Workflow A structured extensions */
  tier?: "A" | "B" | "C" | "DISQUALIFIED";
  kill_switch_triggered?: boolean;
  disqualification_reason?: string | null;
  /** Why qualification itself failed (infrastructure/research), when it did. */
  qualification_failure_reason?: string | null;
  verified_facts?: string[];
  missing_data?: string[];
  awareness_level?: string;
  recommended_template_id?: string;
  personalized_hook_candidates?: string[];
  socials?: { platform: string; url: string; verification_status?: string }[];
  contact_source_urls?: { channel: string; value: string; sourceUrl: string }[];
  verified_site_issues?: VerifiedSiteIssue[];
  research_status?: "verified" | "limited_public_info";
  email_type?: "direct" | "role_inbox" | "invalid";
  mx_verified?: boolean;
  first_line?: string;
  contact_verification_status?: "Verified" | "Needs Contact Verification";
}

export interface Lead {
  id: string;
  ownerId?: string;
  campaign_id: string | null;
  business: string | null;
  contact_name: string | null;
  contact_name_verified?: boolean;
  contact_name_evidence?: { sourceUrl: string; quote: string; matchedRole: string; method: "live_site_quote" | "work_email" | "linkedin_match" } | null;
  role: string | null;
  email: string | null;
  email_norm: string | null;
  website: string | null;
  phone: string | null;
  location: string | null;
  industry: string | null;
  notes: string | null;
  extra: string | null;
  /** How the address was obtained: live_site, hunter, pattern_guess, … */
  email_source?: string | null;
  /** Page URL where the verified address was published. */
  email_evidence_url?: string | null;
  /** When the address was last verified; inside 14 days takes the MX-only path. */
  email_verified_at?: string | null;
  /** True only when a verification API (or the site itself) confirmed the mailbox. */
  email_verified?: boolean | null;
  /** Set when a bounce proves this address must never be contacted again. */
  do_not_contact?: boolean | null;
  /** Persisted verification verdict (slim columns; list reads carry these). */
  email_verification_state?: "verified" | "risky" | "unverifiable" | "invalid" | null;
  email_verification_reason?: string | null;
  email_verification_checked_at?: string | null;
  email_verification_email?: string | null;
  source: string | null;
  source_ref: string | null;
  sheet_row: number | null;
  status: LeadStatus;
  score: number | null;
  priority: Priority | null;
  score_reason: QualificationResult | null;
  research: ResearchResult | null;
  research_at: string | null;
  research_ok: boolean;
  manual_research: string | null;
  last_contacted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CampaignConfig {
  services: string[];
  target_industry: string;
  objective: string;
  tone: string;
  min_score: number;
  lead_count: number;
  send_limit: number;
  interval_seconds: number;
  followup_days: number[];
  auto_approve_initial: boolean;
  auto_approve_followups: boolean;
  require_approval: boolean;
  identity: "personal" | "company";
  extra_instructions: string;
  summary?: string;
  warnings?: string[];
}

export type MessageStatus =
  | "draft"
  | "pending_approval"
  | "approved"
  | "scheduled"
  | "sending"
  | "sent"
  /** Gmail outcome unconfirmed; parked for reconciliation, never auto-retried. */
  | "send_unknown"
  /** Parked until Gmail is reconnected; not a failure. */
  | "blocked_auth"
  | "failed"
  | "bounced"
  | "skipped"
  | "cancelled";

export interface Message {
  id: string;
  ownerId?: string;
  lead_id: string;
  campaign_id: string | null;
  step: number;
  kind: "initial" | "followup" | "reply";
  subject: string | null;
  body: string | null;
  angle: string | null;
  rationale: string | null;
  service: string | null;
  status: MessageStatus;
  gmail_id: string | null;
  thread_id: string | null;
  rfc_message_id: string | null;
  sent_at: string | null;
  error: string | null;
  approved_at: string | null;
  /** Outreach Gatekeeper verdict, saved by the pre-send inspection. */
  gatekeeper_status?: "not_checked" | "pending" | "passed" | "held" | "blocked" | null;
  gatekeeper_score?: number | null;
  gatekeeper_report?: import("./gatekeeper/types").GatekeeperReport | null;
  gatekeeper_checked_at?: string | null;
  gatekeeper_verified_hash?: string | null;
  /** UTC instant the scheduler will send this email, when status is "scheduled". */
  scheduled_for?: string | null;
  /** IANA zone the send was timed for (e.g. America/Chicago). */
  schedule_timezone?: string | null;
  /** Plain-English reason stored with the queue row. */
  schedule_reason?: string | null;
  /** Atomic worker claim lock; cleared after a successful send. */
  processing_started_at?: string | null;
  /** Transient send failures counted by the worker. */
  send_attempts?: number | null;
  /** Last readable send failure, kept even while retrying. */
  last_send_error?: string | null;
  /** Verified recipient for this send (recovery re-points unsent rows). */
  to_email?: string | null;
  /** Opaque id embedded in the tracking pixel (the message id when sent). */
  tracking_id?: string | null;
  /** First real prospect open, never a self-open or an instant scanner hit. */
  opened_at?: string | null;
  last_opened_at?: string | null;
  open_count?: number | null;
  created_at: string;
  updated_at: string;
}

export type ScheduledFollowUpStatus =
  | "scheduled"
  | "sending"
  | "sent"
  | "send_unknown"
  | "blocked_auth"
  | "held"
  | "failed"
  | "stopped_replied"
  | "stopped_bounced"
  | "cancelled";

export interface ScheduledFollowUp {
  id: string;
  owner_id?: string;
  lead_id: string;
  campaign_id: string | null;
  parent_message_id: string | null;
  followup_step: number;
  to_email: string | null;
  subject: string;
  body: string;
  thread_id: string | null;
  in_reply_to_message_id: string | null;
  /** Deterministic RFC Message-ID stored before dispatch (migration-flagged column). */
  rfc_message_id?: string | null;
  status: ScheduledFollowUpStatus;
  scheduled_for: string | null;
  schedule_timezone: string | null;
  schedule_reason: string | null;
  processing_started_at: string | null;
  send_attempts: number;
  last_send_error: string | null;
  gmail_id: string | null;
  sent_at: string | null;
  created_at: string;
  updated_at: string;
}

/** True ONLY for first-touch initial outreach emails (never follow-ups or replies). */
export function isInitialOutreachMessage(
  m: { kind?: string | null; step?: number | null; parent_message_id?: string | null } | null | undefined,
): boolean {
  if (!m) return false;
  if (m.kind === "followup" || m.kind === "reply") return false;
  if (m.parent_message_id) return false;
  if (m.step !== undefined && m.step !== null && Number(m.step) >= 2) return false;
  return true;
}

export interface Campaign {
  id: string;
  ownerId?: string;
  name: string;
  instruction: string | null;
  config: CampaignConfig;
  status: "draft" | "approved" | "running" | "paused" | "completed" | "archived";
  sheet_source: string | null;
  created_at: string;
  approved_at: string | null;
  updated_at: string;
}

export interface Reply {
  id: string;
  ownerId?: string;
  lead_id: string | null;
  thread_id: string | null;
  gmail_id: string;
  from_email: string | null;
  subject: string | null;
  snippet: string | null;
  body: string | null;
  received_at: string | null;
  classification: string;
  summary: string | null;
  recommended_action: string | null;
  draft_reply: string | null;
  handled: boolean;
  reply_class?: "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "R7" | "R8";
  sequence_action?: "PAUSE" | "SNOOZE" | "STOP" | "GLOBAL_SUPPRESS";
  snooze_until?: string | null;
  created_at: string;
  updated_at: string;
}

export interface KnowledgeEntry {
  id: string;
  ownerId?: string;
  category: string;
  title: string;
  content: string;
  sort: number;
  is_master: boolean;
  created_at: string;
  updated_at: string;
}

export interface KnowledgeSource {
  id: string;
  ownerId?: string;
  label: string;
  kind: "url" | "text" | "document" | "note";
  url: string | null;
  content: string | null;
  created_at: string;
  updated_at: string;
}

export interface Suppression {
  id: string;
  email: string;
  reason: string;
  created_at: string;
  updated_at: string;
}

export interface EmailOpen {
  id: string;
  ownerId: string;
  message_id: string;
  lead_id: string | null;
  opened_at: string;
  user_agent: string | null;
}

export interface SendLog {
  id: string;
  lead_id: string;
  message_id: string;
  status: "sent" | "failed";
  at: string;
  created_at: string;
}

export interface AuditLog {
  id: string;
  action: string;
  entity: string;
  entity_id: string;
  detail: Record<string, unknown> | null;
  created_at: string;
}

export interface Settings {
  sender_name: string;
  sender_role: string;
  sender_company: string;
  sender_email: string;
  signature: string;
  /** Account-wide footer appended to every outgoing email. Supports links. */
  email_footer: string;
  /** Outgoing email signature template: plain_personal | executive_clean | accent_bar. */
  email_template: string;
  daily_limit: number;
  campaign_limit: number;
  interval_seconds: number;
  send_window_start: number;
  send_window_end: number;
  send_days: string;
  timezone_offset: number;
  followup_days: number;
  min_score: number;
  unsubscribe_email: string;
  physical_address: string;
  model: string;
  /** Active AI provider id, e.g. "gemini", "openai", "anthropic". */
  ai_provider: string;
  /** User-supplied provider key, stored only in their private settings record. */
  ai_api_key: string;
  /** Optional custom OpenAI-compatible base URL. */
  ai_base_url: string;
  /** When the key was last verified live. */
  ai_verified_at: string;
  /** Masked tail of the key, for display. */
  ai_key_hint: string;
  /** JSON list of every saved model provider, so the vault survives a refresh. */
  ai_providers: string;
  /** JSON UI preferences (operator dock mode and panel position) for the account. */
  ui_prefs: string;
  /** Optional opt-out line in cold email footer (default OFF per plain personal voice). */
  include_opt_out_footer?: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  sender_name: "",
  sender_role: "",
  sender_company: "",
  sender_email: "",
  signature: "",
  email_footer: "",
  email_template: "executive_clean",
  daily_limit: 200,
  campaign_limit: 50,
  interval_seconds: 45,
  send_window_start: 9,
  send_window_end: 17,
  send_days: "1,2,3,4,5",
  timezone_offset: 60,
  followup_days: 4,
  min_score: 65,
  unsubscribe_email: "",
  physical_address: "",
  model: "gemini-3.5-flash",
  ai_provider: "gemini",
  ai_api_key: "",
  ai_base_url: "",
  ai_verified_at: "",
  ai_key_hint: "",
  ai_providers: "",
  ui_prefs: "",
  include_opt_out_footer: false,
};

export const LEAD_STATUS_LABELS: Record<string, string> = {
  new: "Unprocessed",
  queued_research: "Awaiting research",
  researched: "Research completed",
  qualified: "Qualified",
  disqualified: "Disqualified",
  needs_research: "Needs further research",
  email_generated: "Email generated",
  approved: "Approved",
  sent: "Sent",
  replied: "Replied",
  bounced: "Bounced",
  followup_pending: "Follow-up pending",
  converted: "Converted",
  unsubscribed: "Opted out",
  suppressed: "Suppressed",
};

export const SERVICES = [
  "Website redesign",
  "Business website development",
  "Landing page",
  "E-commerce website",
  "Brand identity and logo",
  "Graphic design",
  "Video editing and production",
  "Social media content",
  "Digital presence audit",
  "Website maintenance",
];

/** Response from POST /api/leads/[id]/re-research. */
export interface ReResearchResponse {
  research: ResearchResult;
  issues: VerifiedSiteIssue[];
  subject?: string | null;
  body?: string | null;
  /** True only when the email was actually redrafted from the verified findings. */
  redrafted: boolean;
  /** Set instead of writing generic filler when nothing verifiable was found. */
  needs_manual_research?: boolean;
  manual_research_reason?: string | null;
  appreciation_hooks?: string[];
  decision_maker?: { name: string; role: string } | null;
  /** Set when research/redraft persistence failed; success is never faked. */
  persistence_error?: string | null;
  /** Set when the redraft itself failed, with the reason. */
  redraft_error?: string | null;
}
