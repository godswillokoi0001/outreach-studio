"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Bot,
  Building2,
  ChevronDown,
  ExternalLink,
  Globe,
  Mail,
  MapPin,
  MessageCircle,
  Phone,
  ShieldQuestion,
} from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { BatchRunner } from "@/components/Runner";
import { BulkVerifyContacts } from "@/components/BulkVerifyContacts";
import { CriteriaForm } from "@/components/CriteriaForm";
import { LocationPicker } from "@/components/LocationPicker";
import { Badge, Banner, Card, EmptyState, ErrorBanner, LoadingState } from "@/components/ui";
import { ActionSplitButton, PageActionBar } from "@/components/ui/PageActionBar";
import { WorkspaceHeader } from "@/components/ui/WorkspaceHeader";
import { NarratorControl } from "@/components/NarratorControl";
import { confirmDialog, useToast } from "@/components/Feedback";
import { invalidateDataCache } from "@/lib/db-client";
import { campaignCanRunBatches } from "@/lib/campaign-status";
import { AskAiResearchModal } from "@/components/AskAiResearchModal";
import { DEFAULT_CRITERIA, criteriaToFocus, type ResearchCriteria } from "@/lib/criteria";
import { countLeadBuckets } from "@/lib/lead-counts";
import { qualifyQueueDiagnostics } from "@/lib/qualify-batch";
import { EMPTY_GEO, geoSummary, rememberLocation, type GeoSelection } from "@/lib/geo";
import { authedPost, errorMessage } from "@/lib/client";
import { buildLiveKnowledgeDigest, runComposeBatch } from "@/lib/pipeline-client";
import { COMPOSE_BATCH_DEFAULT, COMPOSE_BATCH_LARGE, COMPOSE_BATCH_MAX, type ComposeBatchProgress } from "@/lib/compose-batch";
import { createLead, getSettings, listCampaigns, listLeads } from "@/lib/store";
import { label, statusTone } from "@/lib/format";
import {
  buildResearchBatchPlan,
  RESEARCH_BATCH_NEXT,
  RESEARCH_BATCH_NEXT_LARGE,
  researchProgressLabel,
  researchQueueDiagnostics,
} from "@/lib/research-batch";
import {
  clearStoredResearchJobId,
  readStoredResearchJobId,
  runResearchBatch,
} from "@/lib/research-batch-client";
import type { ResearchJobProgress } from "@/lib/research-jobs";
import type { Campaign, Lead } from "@/lib/types";
import { usePersistedPageState } from "@/lib/usePersistedPageState";
import type { DiscoveryCandidate, VerificationStatus } from "@/lib/intelligence";

interface Candidate extends DiscoveryCandidate {
  selected?: boolean;
}

interface GroundingLink {
  uri: string;
  title: string;
}

const NOT_FOUND = "Not found";

function ContactRow({
  icon,
  label: fieldLabel,
  value,
  href,
  confidence: _confidence,
  sourceUrl,
  verificationStatus,
  dateFound,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  href?: string;
  confidence?: string;
  sourceUrl?: string;
  verificationStatus?: VerificationStatus;
  dateFound?: string;
}) {
  const isFound = Boolean(value && value !== NOT_FOUND);
  const status: VerificationStatus = verificationStatus ?? (isFound ? "Unverified" : "Not found");

  return (
    <div className="prospect-contact-row" data-missing={isFound ? "false" : "true"}>
      <span className="prospect-contact-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="prospect-contact-label">{fieldLabel}</span>
      {isFound ? (
        href ? (
          <a className="prospect-contact-value" href={href} target="_blank" rel="noreferrer">
            {value}
          </a>
        ) : (
          <span className="prospect-contact-value">{value}</span>
        )
      ) : (
        <span className="prospect-contact-value muted">{NOT_FOUND}</span>
      )}
      <Badge tone={status === "Verified" ? "ok" : status === "Unverified" ? "warn" : undefined}>{status}</Badge>
      {isFound && sourceUrl ? (
        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <a className="prospect-source-link" href={sourceUrl} target="_blank" rel="noreferrer" title={`Source: ${sourceUrl}${dateFound ? ` · Found ${dateFound}` : ""}`}>
            <ExternalLink size={13} aria-hidden="true" />
            <span className="sr-only">Source for {fieldLabel}</span>
          </a>
          {dateFound && <span className="tiny muted" style={{ fontSize: 12 }}>({dateFound})</span>}
        </span>
      ) : null}
    </div>
  );
}

function generateCandidateNarrative(candidate: Candidate): string {
  const q = candidate.qualification_review;
  const verdictText = q?.verdict === "qualified"
    ? "Qualified prospect meeting our selection criteria."
    : q?.verdict === "uncertain"
      ? "Needs review. Borderline prospect with partial verification."
      : "Not qualified.";

  const criteriaText = (q?.criteria ?? [])
    .map((c) => `${c.name}: ${c.status === "met" ? "Met" : c.status === "not_met" ? "Not met" : "Unknown"} (${c.evidence || "no evidence"})`)
    .join(". ");

  const weaknessesText = (q?.weaknesses_and_risks ?? []).join("; ");
  const issuesText = candidate.issues.map((i) => `${i.area}: ${i.problem}`).join(". ");
  const contactText = candidate.contact.decision_maker
    ? `Decision-maker is ${candidate.contact.decision_maker}, ${candidate.contact.role || "role unverified"}. Email: ${candidate.contact.email || "Not found"}. Phone: ${candidate.contact.phone || candidate.contact.whatsapp || "Not found"}.`
    : "Decision-maker could not be verified from public sources.";

  return `${candidate.business} located in ${candidate.location || "unspecified location"}, ${candidate.industry || "general industry"}. ${verdictText} Assessment: ${candidate.why}. Contact audit: ${contactText} Issues observed: ${issuesText}. Qualification review: ${criteriaText}. ${weaknessesText ? `Identified risks: ${weaknessesText}.` : ""}`;
}

function ProspectCard({
  candidate,
  onToggle,
  onAskAi,
  disabled = false,
}: {
  candidate: Candidate;
  onToggle: (selected: boolean) => void;
  onAskAi: (candidate: Candidate) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const sourcesFor = (field: string) => candidate.contact.sources.find((source) => source.field.toLowerCase() === field.toLowerCase());
  const review = candidate.qualification_review;
  const verdict = review?.verdict ?? "uncertain";
  const narrative = generateCandidateNarrative(candidate);

  return (
    <article className="prospect" data-selected={candidate.selected ? "true" : "false"}>
      <div className="prospect-head">
        <label className="prospect-check">
          <input
            type="checkbox"
            checked={Boolean(candidate.selected)}
            disabled={disabled}
            onChange={(event) => onToggle(event.target.checked)}
            aria-label={`Select ${candidate.business}`}
          />
        </label>
        <div className="prospect-title">
          <div className="row" style={{ alignItems: "center", gap: 8 }}>
            <h3 style={{ margin: 0 }}>{candidate.business || "Unnamed business"}</h3>
            <Badge
              tone={verdict === "qualified" ? "ok" : verdict === "uncertain" ? "warn" : "bad"}
            >
              {verdict === "qualified" ? "Qualified" : verdict === "uncertain" ? "Needs review" : "Not qualified"}
            </Badge>
          </div>
          <div className="prospect-meta">
            {candidate.industry ? <span className="tiny muted">{candidate.industry}</span> : null}
            {candidate.location ? (
              <span className="tiny">
                <MapPin size={11} aria-hidden="true" /> {candidate.location}
              </span>
            ) : null}
            {candidate.website ? (
              <a className="tiny" href={candidate.website} target="_blank" rel="noreferrer">
                <Globe size={11} aria-hidden="true" /> {candidate.website.replace(/^https?:\/\//, "")}
              </a>
            ) : (
              <span className="tiny muted">No website found</span>
            )}
          </div>
        </div>

        <div className="row" style={{ gap: 6, alignItems: "center", flexWrap: "wrap" }}>
          <NarratorControl text={narrative} />
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => onAskAi(candidate)}
            title="Ask AI about this prospect's research"
          >
            <Bot size={13} aria-hidden="true" />
            Ask AI
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => setOpen((value) => !value)}
            aria-expanded={open}
          >
            <ChevronDown size={13} style={{ transform: open ? "rotate(180deg)" : "none" }} aria-hidden="true" />
            <span>{open ? "Hide details" : "Details"}</span>
          </button>
        </div>
      </div>

      {candidate.why ? <p className="prospect-why">{candidate.why}</p> : null}

      {/* Qualification Review Bar */}
      {review && (
        <div
          style={{
            margin: "8px 0 10px",
            padding: "8px 12px",
            borderRadius: 10,
            background:
              verdict === "qualified" ? "var(--ok-soft)" : verdict === "uncertain" ? "var(--warn-soft)" : "var(--bad-soft)",
            border: "1px solid var(--line)",
          }}
        >
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
            <span className="tiny strong">
              {verdict === "qualified"
                ? "Meets your criteria"
                : verdict === "uncertain"
                  ? "Borderline — needs your review"
                  : "Does not meet your criteria"}
            </span>
            <span className="tiny muted">Judged on evidence only</span>
          </div>

          {review.criteria && review.criteria.length > 0 && (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 6, marginTop: 6 }}>
              {review.criteria.map((c, idx) => (
                <div
                  key={idx}
                  style={{
                    padding: "4px 8px",
                    borderRadius: 4,
                    background: "var(--surface)",
                    border: "1px solid var(--line)",
                    fontSize: 12,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
                    <span className="strong">{c.name}</span>
                    <span
                      style={{
                        fontSize: 11.5,
                        fontWeight: 650,
                        color: c.status === "met" ? "var(--ok)" : c.status === "not_met" ? "var(--bad)" : "var(--warn)",
                      }}
                    >
                      {c.status.replace("_", " ")}
                    </span>
                  </div>
                  {c.evidence && <div className="tiny muted" style={{ marginTop: 2, fontSize: 12 }}>{c.evidence}</div>}
                </div>
              ))}
            </div>
          )}

          {review.weaknesses_and_risks && review.weaknesses_and_risks.length > 0 && (
            <div style={{ marginTop: 6, fontSize: 12, color: "var(--ink-2)" }}>
              <span className="strong">Risks: </span>
              {review.weaknesses_and_risks.join("; ")}
            </div>
          )}

          {review.missing_information && review.missing_information.length > 0 && (
            <div style={{ marginTop: 4, fontSize: 12, color: "var(--muted)" }}>
              <span className="strong">Missing: </span>
              {review.missing_information.join("; ")}
            </div>
          )}
        </div>
      )}

      {candidate.issues.length > 0 ? (
        <div className="prospect-issues">
          {candidate.issues.slice(0, open ? candidate.issues.length : 2).map((issue, index) => (
            <div key={`${issue.area}-${index}`} className="prospect-issue" data-severity={issue.severity}>
              <span className="prospect-issue-area">{issue.area || "Issue"}</span>
              <span className="prospect-issue-problem">{issue.problem}</span>
              {issue.evidence ? <span className="prospect-issue-evidence">{issue.evidence}</span> : null}
            </div>
          ))}
        </div>
      ) : (
        <p className="tiny muted">No verifiable problems were found in the search results.</p>
      )}

      {open ? (
        <div className="prospect-detail">
          {candidate.research_notes && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: 6,
                background: "var(--surface-sunken)",
                fontSize: 11.5,
                lineHeight: 1.45,
                marginBottom: 10,
              }}
            >
              <strong>Research note:</strong> {candidate.research_notes}
            </div>
          )}

          <div className="prospect-section">
            <div className="prospect-section-title">Contact details</div>
            <div className="prospect-contacts">
              <ContactRow
                icon={<Building2 size={12} />}
                label="Decision-maker"
                value={
                  candidate.contact.decision_maker
                    ? `${candidate.contact.decision_maker}${candidate.contact.role ? ` · ${candidate.contact.role}` : ""}`
                    : ""
                }
                confidence={sourcesFor("decision_maker")?.confidence}
                sourceUrl={sourcesFor("decision_maker")?.url}
                verificationStatus={sourcesFor("decision_maker")?.verification_status}
                dateFound={sourcesFor("decision_maker")?.date_found}
              />
              <ContactRow
                icon={<Mail size={12} />}
                label="Email"
                value={candidate.contact.email}
                href={candidate.contact.email ? `mailto:${candidate.contact.email}` : undefined}
                confidence={sourcesFor("email")?.confidence}
                sourceUrl={sourcesFor("email")?.url}
                verificationStatus={sourcesFor("email")?.verification_status}
                dateFound={sourcesFor("email")?.date_found}
              />
              <ContactRow
                icon={<Phone size={12} />}
                label="Phone"
                value={candidate.contact.phone}
                href={candidate.contact.phone ? `tel:${candidate.contact.phone}` : undefined}
                confidence={sourcesFor("phone")?.confidence}
                sourceUrl={sourcesFor("phone")?.url}
                verificationStatus={sourcesFor("phone")?.verification_status}
                dateFound={sourcesFor("phone")?.date_found}
              />
              <ContactRow
                icon={<MessageCircle size={12} />}
                label="WhatsApp"
                value={candidate.contact.whatsapp}
                confidence={sourcesFor("whatsapp")?.confidence}
                sourceUrl={sourcesFor("whatsapp")?.url}
                verificationStatus={sourcesFor("whatsapp")?.verification_status}
                dateFound={sourcesFor("whatsapp")?.date_found}
              />
              <ContactRow
                icon={<MapPin size={12} />}
                label="Address"
                value={candidate.contact.address}
                confidence={sourcesFor("address")?.confidence}
                sourceUrl={sourcesFor("address")?.url}
                verificationStatus={sourcesFor("address")?.verification_status}
                dateFound={sourcesFor("address")?.date_found}
              />
              <ContactRow
                icon={<Globe size={12} />}
                label="Website"
                value={candidate.website}
                href={candidate.website || undefined}
                confidence={sourcesFor("website")?.confidence}
                sourceUrl={sourcesFor("website")?.url}
                verificationStatus={sourcesFor("website")?.verification_status}
                dateFound={sourcesFor("website")?.date_found}
              />
            </div>
            {candidate.contact.socials.length > 0 ? (
              <div className="prospect-socials" style={{ marginTop: 8 }}>
                {candidate.contact.socials.map((social) => (
                  <a key={social.url} className="tiny" href={social.url} target="_blank" rel="noreferrer" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                    <ExternalLink size={11} aria-hidden="true" />
                    <span>{social.platform || "Profile"}</span>
                    {social.verification_status && (
                      <span className="tiny muted" style={{ fontSize: 12 }}>({social.verification_status})</span>
                    )}
                  </a>
                ))}
              </div>
            ) : (
              <p className="tiny muted">No social profiles found.</p>
            )}
            {candidate.contact.sources.length > 0 ? (
              <details className="prospect-sources" style={{ marginTop: 8 }}>
                <summary className="tiny">Where these details came from ({candidate.contact.sources.length})</summary>
                <ul>
                  {candidate.contact.sources.map((source, index) => (
                    <li key={`${source.field}-${index}`} className="tiny">
                      <strong>{source.field || "detail"}</strong> · {source.verification_status ?? source.confidence} confidence
                      {source.date_found ? ` · Found ${source.date_found}` : ""} ·{" "}
                      <a href={source.url} target="_blank" rel="noreferrer">
                        source
                      </a>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </div>

          <div className="prospect-section">
            <div className="prospect-section-title">How we can help</div>
            {candidate.how_we_help.length === 0 ? (
              <p className="tiny muted">No service match yet. Add services to your knowledge base to map problems to offers.</p>
            ) : (
              <ul className="prospect-help">
                {candidate.how_we_help.map((help, index) => (
                  <li key={`${help.service}-${index}`}>
                    <span className="prospect-help-service">{help.service}</span>
                    {help.issue ? <span className="prospect-help-issue">for: {help.issue}</span> : null}
                    {help.angle ? <span className="prospect-help-angle">{help.angle}</span> : null}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {candidate.source_url ? (
            <p className="tiny muted">
              <ShieldQuestion size={11} aria-hidden="true" /> Found via{" "}
              <a href={candidate.source_url} target="_blank" rel="noreferrer">
                {candidate.source_url.replace(/^https?:\/\//, "").slice(0, 70)}
              </a>
            </p>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

export default function ResearchPage() {
  const { user } = useAuth();
  const router = useRouter();
  const toast = useToast();
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [campaignId, setCampaignId] = usePersistedPageState<string>("research:campaign", "");

  const [criteria, setCriteria] = usePersistedPageState<ResearchCriteria>("research:criteria", DEFAULT_CRITERIA);
  const [geo, setGeo] = usePersistedPageState<GeoSelection>("research:geo", EMPTY_GEO);
  const [candidates, setCandidates] = usePersistedPageState<Candidate[]>("research:candidates", []);
  const [groundingUrls, setGroundingUrls] = useState<GroundingLink[]>([]);
  const [notes, setNotes] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastBrief, setLastBrief] = useState<string[]>([]);
  const [chatCandidate, setChatCandidate] = useState<Candidate | null>(null);
  const [highlightResults, setHighlightResults] = useState(false);
  const [researchBatch, setResearchBatch] = useState<{
    paused: boolean;
    done: number;
    verified: number;
    skipped: number;
    total: number;
  } | null>(null);
  const researchControl = useRef({ paused: false, stopped: false });
  const [composeProgress, setComposeProgress] = useState<ComposeBatchProgress | null>(null);
  const composeStopRef = useRef(false);
  const researchRunningRef = useRef(false);
  const resumableSeqRef = useRef(0);
  const campaignIdRef = useRef(campaignId);
  useEffect(() => {
    campaignIdRef.current = campaignId;
  }, [campaignId]);
  const [resumableJob, setResumableJob] = useState<{
    jobId: string;
    status: string;
    done: number;
    verified: number;
    skipped: number;
    total: number;
    pending: number;
  } | null>(null);

  const resultsRef = useRef<HTMLDivElement>(null);

  /** Read the persisted job for this campaign so a refresh never loses progress. */
  const refreshResumableJob = useCallback(async () => {
    const forCampaign = campaignId;
    const seq = ++resumableSeqRef.current;
    const isCurrent = () => seq === resumableSeqRef.current && campaignIdRef.current === forCampaign;
    if (!forCampaign) {
      setResumableJob(null);
      return;
    }
    const storedId = readStoredResearchJobId(forCampaign);
    if (!storedId) {
      if (isCurrent()) setResumableJob(null);
      return;
    }
    try {
      const res = await authedPost<{ job: ResearchJobProgress }>("/api/research/batch-step", {
        action: "status",
        jobId: storedId,
      });
      if (!isCurrent()) return;
      const job = res.job;
      if (!job || job.terminal || job.pending <= 0) {
        // Only a terminal (or vanished) job loses its stored id.
        clearStoredResearchJobId(forCampaign);
        setResumableJob(null);
        return;
      }
      setResumableJob({
        jobId: job.jobId,
        status: job.status,
        done: job.done,
        verified: job.verified,
        skipped: job.skipped,
        total: job.total,
        pending: job.pending,
      });
    } catch (err) {
      if (!isCurrent()) return;
      // A network blip must not throw away the resume handle; only a job
      // the server says does not exist is cleared.
      if (/not found/i.test(errorMessage(err))) {
        clearStoredResearchJobId(forCampaign);
        setResumableJob(null);
      }
    }
  }, [campaignId]);

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (!cancelled) void refreshResumableJob();
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [refreshResumableJob]);

  const reload = useCallback(
    async (force = false) => {
      // Server-side batch writes never touch this tab's read cache, so a
      // plain reload after research would show pre-batch counts.
      if (force) {
        invalidateDataCache("leads");
        invalidateDataCache("campaigns");
      }
      try {
        const [c, l] = await Promise.all([listCampaigns(user.uid), listLeads(user.uid)]);
        setCampaigns(c);
        setLeads(l);
        setLoadError(null);
      } catch (err) {
        setLoadError(errorMessage(err));
      } finally {
        setLoading(false);
      }
    },
    [user.uid],
  );

  useEffect(() => {
    let active = true;
    Promise.all([listCampaigns(user.uid), listLeads(user.uid)]).then(
      ([c, l]) => {
        if (!active) return;
        setCampaigns(c);
        setLeads(l);
        setLoading(false);
      },
      (err) => {
        if (!active) return;
        setLoadError(errorMessage(err));
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [user.uid]);

  // One campaign needs no choosing; a stale saved id falls back to it too.
  useEffect(() => {
    if (campaigns.length === 1 && campaignId !== campaigns[0].id) {
      setCampaignId(campaigns[0].id);
    }
  }, [campaigns, campaignId, setCampaignId]);

  const active = campaigns.find((c) => c.id === campaignId);
  const discoverReady = Boolean(
    criteria.industry.trim() || criteria.focus.trim() || criteria.services.length > 0 || geoSummary(geo),
  );
  const activeMinScore = active?.config.min_score ?? 75;
  const activeCounts = (() => {
    const campLeads = leads.filter((l) => l.campaign_id === campaignId);
    const buckets = countLeadBuckets(campLeads);
    return {
      leads: campLeads.length,
      researched: buckets.researched,
      // Qualification only counts verified emails; needs-contact is its
      // own honest count, never folded into qualified or disqualified.
      qualified: buckets.qualified,
      verifiedEmail: buckets.verifiedEmail,
      needsContact: buckets.needsContact,
      qualifyDiagnostics: qualifyQueueDiagnostics({
        leads: campLeads,
        campaignId,
        minScoreForLead: () => activeMinScore,
      }),
      researchDiagnostics: researchQueueDiagnostics(campLeads),
    };
  })();

  const discover = async () => {
    if (busy !== null) return;
    setBusy("discover");
    setError(null);
    setNotice(null);
    try {
      const settings = await getSettings(user.uid);
      const knowledge = await buildLiveKnowledgeDigest(user.uid).catch(() => "");
      const focus = criteriaToFocus(criteria);
      const result = await authedPost<{
        candidates: Candidate[];
        notes: string;
        groundingUrls?: GroundingLink[];
      }>("/api/ai/discover", {
        industry: criteria.industry,
        location: geoSummary(geo),
        count: criteria.count,
        focus,
        knowledge,
        model: settings.model,
      });
      const incoming = (result.candidates ?? []).map((c) => ({
        ...c,
        selected: c.qualification_review?.verdict === "qualified",
      }));
      setCandidates(incoming);
      setGroundingUrls(result.groundingUrls ?? []);
      setNotes(result.notes ?? null);
      setLastBrief([
        criteria.industry || "Any segment",
        geoSummary(geo) || "Any location",
        criteria.onlinePresence,
        ...criteria.services,
      ].filter((item) => item && item !== "Any presence"));
      rememberLocation(geo);
      if (incoming.length === 0) {
        setNotice("No prospects came back for that brief. Widen the filters or the location and try again.");
      } else {
        setTimeout(() => {
          if (resultsRef.current) {
            resultsRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
            setHighlightResults(true);
            setTimeout(() => setHighlightResults(false), 2800);
          }
        }, 120);
      }
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      toast.error("Prospect search failed", message);
      if (typeof window !== "undefined") {
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    } finally {
      setBusy(null);
    }
  };

  const saveSelected = async (opts?: { requireCampaign?: boolean }) => {
    if (busy !== null) return;
    // Snapshot the selection and target campaign: edits or a campaign
    // switch during the save must not change what gets saved or reported.
    const selected = candidates.filter((c) => c.selected);
    if (!selected.length) {
      setError("Select at least one candidate to save.");
      return;
    }
    const targetCampaign = campaignId || null;
    if (opts?.requireCampaign && !targetCampaign) {
      setError("Choose a campaign first, then add these prospects to it.");
      return;
    }
    const geoSnapshot = geoSummary(geo);
    const industrySnapshot = criteria.industry;
    setBusy("save");
    setError(null);
    setNotice(null);
    let created = 0;
    let duplicates = 0;
    let linked = 0;
    const failures: string[] = [];
    const savedKeys = new Set<string>();
    const keyOf = (c: Candidate) => `${c.business}|${c.contact.email}`;
    try {
      for (const c of selected) {
        const detail = [
          c.why ? `Discovery note: ${c.why}` : "",
          c.contact.decision_maker ? `Decision-maker: ${c.contact.decision_maker} (${c.contact.role || "role unknown"})` : "",
          c.contact.address ? `Address: ${c.contact.address}` : "",
          c.contact.whatsapp ? `WhatsApp: ${c.contact.whatsapp}` : "",
          c.contact.socials.length ? `Socials: ${c.contact.socials.map((s) => s.url).join(", ")}` : "",
          c.issues.length ? `Issues: ${c.issues.map((i) => `${i.area}: ${i.problem}`).join(" | ")}` : "",
          c.how_we_help.length ? `How we help: ${c.how_we_help.map((h) => h.service).join(", ")}` : "",
          c.source_url ? `Source: ${c.source_url}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        try {
          const res = await createLead(user.uid, {
            business: c.business,
            contact_name: c.contact.decision_maker,
            role: c.contact.role,
            email: c.contact.email,
            phone: c.contact.phone || c.contact.whatsapp,
            website: c.website,
            location: c.location || geoSnapshot,
            industry: c.industry || industrySnapshot,
            notes: detail,
            source: "gemini_search",
            campaignId: targetCampaign,
          });
          savedKeys.add(keyOf(c));
          if (res.duplicate) {
            duplicates += 1;
            if (res.linked) linked += 1;
          } else {
            created += 1;
          }
        } catch (err) {
          failures.push(`${c.business || c.contact.email || "Prospect"}: ${errorMessage(err)}`);
        }
      }
      const campaignName = campaigns.find((c) => c.id === targetCampaign)?.name;
      const report = [
        `Saved ${created} new prospect${created === 1 ? "" : "s"}`,
        duplicates
          ? `${duplicates} already existed${linked ? ` (${linked} linked to ${campaignName ?? "the campaign"})` : ""}`
          : "",
        failures.length ? `${failures.length} could not be saved: ${failures.slice(0, 3).join("; ")}` : "",
      ]
        .filter(Boolean)
        .join(", ");
      setNotice(`${report}${targetCampaign && created ? ` in ${campaignName ?? "the selected campaign"}` : ""}.`);
      if (failures.length) {
        toast.error("Some prospects could not be saved", report);
      } else if (targetCampaign && created + linked > 0) {
        toast.toast({
          tone: "ok",
          title: `Added ${created + linked} prospect${created + linked === 1 ? "" : "s"} to ${campaignName ?? "campaign"}`,
          message: duplicates && !linked ? "Duplicates were skipped." : "The campaign lead count is updated.",
          href: `/campaigns?campaign=${encodeURIComponent(targetCampaign)}`,
          hrefLabel: "Open Campaign →",
        });
      }
      // Remove only the snapshot rows that actually saved; failed rows
      // stay selected so they can be retried.
      setCandidates((prev) => prev.filter((c) => !savedKeys.has(keyOf(c))));
      await reload(true);
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      toast.error("Could not save prospects", message);
    } finally {
      setBusy(null);
    }
  };

  /** Campaign-wide research in durable 3-lead steps, with a live progress strip. */
  const startResearchBatch = async (limit?: number, resumeJobId?: string) => {
    if (researchRunningRef.current || researchBatch || !campaignId || busy !== null) return;
    const forCampaign = campaignId;
    const campaignLeads = leads.filter((lead) => lead.campaign_id === forCampaign);
    // "Next N" and "everyone left" use the shared priority queue: verified
    // incomplete first, then unverified incomplete, then stale refreshes.
    // Fresh complete and disqualified/blocked leads are never rescanned.
    const plan = resumeJobId
      ? buildResearchBatchPlan({ leads: [], mode: "next", limit: 0 })
      : buildResearchBatchPlan({ leads: campaignLeads, mode: "next", limit });
    if (!resumeJobId && plan.leadIds.length === 0) {
      toast.info("Nothing to research", plan.diagnostics.summary);
      return;
    }
    researchRunningRef.current = true;
    setError(null);
    setNotice(null);
    researchControl.current = { paused: false, stopped: false };
    const resumedProgress = resumeJobId && resumableJob?.jobId === resumeJobId ? resumableJob : null;
    setResearchBatch({
      paused: false,
      done: resumedProgress?.done ?? 0,
      verified: resumedProgress?.verified ?? 0,
      skipped: resumedProgress?.skipped ?? plan.skipped.length,
      total: resumedProgress?.total ?? plan.leadIds.length,
    });
    try {
      const outcome = await runResearchBatch({
        chunks: plan.chunks,
        control: researchControl.current,
        campaignId: forCampaign,
        jobId: resumeJobId,
        onProgress: (progress) =>
          setResearchBatch({
            paused: researchControl.current.paused,
            done: progress.done,
            verified: progress.verified,
            skipped: progress.skipped + plan.skipped.length,
            total: progress.total,
          }),
      });
      await reload(true);
      if (outcome.stopped && outcome.jobId && !outcome.job?.terminal) {
        setResumableJob({
          jobId: outcome.jobId,
          status: outcome.job?.status ?? "paused",
          done: outcome.job?.done ?? 0,
          verified: outcome.job?.verified ?? 0,
          skipped: outcome.job?.skipped ?? 0,
          total: outcome.job?.total ?? plan.leadIds.length,
          pending: outcome.job?.pending ?? Math.max(0, (outcome.job?.total ?? plan.leadIds.length) - (outcome.job?.done ?? 0)),
        });
        toast.info("Research paused", "Saved progress is kept. Resume any time.");
      } else {
        setResumableJob(null);
        toast.success(
          outcome.job?.status === "completed_with_errors" ? "Batch research finished with issues" : "Batch research finished",
          `${outcome.verified} verified · ${outcome.skipped + plan.skipped.length} skipped.`,
        );
      }
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      toast.error("Batch research failed", message);
      await reload(true);
      void refreshResumableJob();
    } finally {
      researchRunningRef.current = false;
      setResearchBatch(null);
    }
  };

  const cancelResumableJob = async (jobId: string) => {
    if (busy !== null || researchBatch) return;
    const proceed = await confirmDialog({
      title: "Discard unfinished research?",
      message: "The saved progress for this batch is discarded. Prospects already researched keep their results; unprocessed ones stay unchanged.",
      confirmLabel: "Discard",
      tone: "bad",
    });
    if (!proceed) return;
    const forCampaign = campaignId;
    setBusy("discard");
    setError(null);
    setNotice(null);
    try {
      await authedPost("/api/research/batch-step", { action: "cancel", jobId });
      clearStoredResearchJobId(forCampaign);
      if (campaignIdRef.current === forCampaign) setResumableJob(null);
      toast.info("Research job discarded", "Unprocessed leads stay unchanged.");
      await reload(true);
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      toast.error("Could not discard research job", message);
    } finally {
      setBusy(null);
    }
  };

  const runComposeFromMenu = async (limit: number = COMPOSE_BATCH_DEFAULT) => {
    if (!campaignId || busy !== null || researchBatch) return;
    const all = limit >= COMPOSE_BATCH_MAX;
    const proceed = await confirmDialog({
      title: all
        ? "Write emails for all qualified prospects?"
        : `Write next ${limit} emails for qualified prospects?`,
      message:
        "Drafts are written in safe batches from verified research and land in Email review. Progress saves as it goes and you can stop any time. Nothing is sent without your approval.",
      confirmLabel: "Write emails",
      tone: "info",
    });
    if (!proceed) return;
    composeStopRef.current = false;
    setComposeProgress({ done: 0, total: 0, processed: 0, errors: 0, remaining: 0 });
    setBusy("compose");
    setError(null);
    setNotice(null);
    try {
      const result = await runComposeBatch(user.uid, campaignId, limit, {
        onProgress: setComposeProgress,
        shouldStop: () => composeStopRef.current,
      });
      await reload(true);
      if (result.processed > 0) toast.success("Emails written", result.info);
      else if (result.errors.length > 0) toast.error("No emails written", result.info ?? result.errors[0]);
      else toast.info("No new emails to write", result.info ?? result.details[0]);
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      toast.error("Could not write emails", message);
    } finally {
      setComposeProgress(null);
      setBusy(null);
    }
  };

  const selectedCount = candidates.filter((c) => c.selected).length;

  return (
    <main className="page">
      <WorkspaceHeader
        eyebrow="Pipeline"
        title="Prospect research"
        summary="Research the prospects already in a campaign, or find new ones. Anything that cannot be verified is marked as such — never invented."
      />

      <div className="stack">
        {loadError && <ErrorBanner onRetry={() => void reload(true)}>{loadError}</ErrorBanner>}
        {error && <ErrorBanner onRetry={() => void reload(true)}>{error}</ErrorBanner>}
        {notice && <Banner tone="ok">{notice}</Banner>}
        {(leads.length >= 1000 || campaigns.length >= 1000) && (
          <Banner tone="warn">
            Showing the first 1,000 loaded rows. Counts on this page cover loaded prospects and campaigns only.
          </Banner>
        )}

        <Card title="Research a campaign" sub="Runs in small batches and saves as it goes, so closing the tab loses nothing.">
          <div className="row" style={{ marginBottom: 14, alignItems: "center", flexWrap: "wrap", gap: 10 }}>
            <label htmlFor="research-campaign" style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)", marginBottom: 0 }}>1 · Campaign</label>
            <select
              id="research-campaign"
              className="select"
              style={{ maxWidth: 380, flex: "1 1 220px" }}
              value={campaignId}
              disabled={loading || busy !== null || researchBatch !== null}
              title={researchBatch ? "Wait for the running batch to finish before switching campaign." : undefined}
              onChange={(e) => {
                setCampaignId(e.target.value);
                setResumableJob(null);
                setError(null);
                setNotice(null);
              }}
            >
              <option value="">Select a campaign…</option>
              {campaigns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            {campaigns.length > 0 && (
              <Link className="btn btn-sm" href="/campaigns">
                New campaign
              </Link>
            )}
          </div>

          {loading ? (
            <LoadingState label="Loading campaigns and prospects…" lines={3} />
          ) : loadError && campaigns.length === 0 ? (
            <EmptyState
              title="Campaigns could not be loaded"
              actions={
                <button type="button" className="btn btn-sm btn-primary" onClick={() => void reload(true)}>
                  Try again
                </button>
              }
            >
              This does not mean you have no campaigns. Check your connection and try again.
            </EmptyState>
          ) : !campaignId ? (
            <EmptyState
              title={campaigns.length === 0 ? "Create your first campaign" : "Select a campaign above"}
              actions={
                campaigns.length === 0 ? (
                  <Link className="btn btn-sm btn-primary" href="/campaigns">
                    New campaign
                  </Link>
                ) : undefined
              }
            >
              {campaigns.length === 0
                ? "Research is grouped by campaign, so create one first and every prospect stays traceable to its outreach."
                : "Nothing is selected yet, so research is paused. Pick a campaign above — results stay grouped per campaign."}
            </EmptyState>
          ) : (
            <>
              <div className="row" style={{ gap: 24, flexWrap: "wrap", alignItems: "flex-end", marginBottom: 16 }}>
                <Badge tone={statusTone(active?.status ?? "")}>{label(active?.status ?? "")}</Badge>
                {[
                  ["Prospects", activeCounts.leads],
                  ["Researched", activeCounts.researched],
                  ["Verified email (this campaign)", activeCounts.verifiedEmail],
                  ["Needs contact (this campaign)", activeCounts.needsContact],
                  ["Qualified (this campaign)", activeCounts.qualified],
                  ["Minimum score", active?.config.min_score ?? "—"],
                ].map(([statLabel, value]) => (
                  <div key={String(statLabel)}>
                    <div className="stat-label">{statLabel}</div>
                    <div
                      style={{
                        fontSize: 20,
                        fontWeight: 700,
                        color: "var(--ink)",
                        fontVariantNumeric: "tabular-nums",
                        lineHeight: 1.2,
                      }}
                    >
                      {value}
                    </div>
                  </div>
                ))}
              </div>
              <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)", marginBottom: 10 }}>2 · Run in order</div>
              <p className="hint" style={{ marginBottom: 10 }}>
                Research first, verify contacts, then qualify, then write emails. Verified contacts are what unlock Qualify and Write. You can stop after any step and continue later.
                {!campaignCanRunBatches(active?.status)
                  ? ` This campaign is ${label(active?.status ?? "")}, so batches are disabled until it is approved${active?.status === "paused" ? " or resumed" : ""}.`
                  : ""}
              </p>
              <p className="hint" style={{ marginBottom: 10 }} role="status">
                {activeCounts.researchDiagnostics.summary} Verified incomplete prospects run first.
              </p>
              <p className="hint" style={{ marginBottom: 10 }} role="status">
                {activeCounts.qualifyDiagnostics.summary} Write only drafts qualified prospects without a live first email; already drafted/scheduled prospects are skipped as duplicates.
              </p>
              {activeCounts.needsContact > 0 && (
                <div className="row" style={{ gap: 10, flexWrap: "wrap", alignItems: "center", marginBottom: 12 }}>
                  <BulkVerifyContacts
                    needsContact={activeCounts.needsContact}
                    campaignId={campaignId}
                    disabled={busy !== null || researchBatch !== null}
                    onDone={() => reload(true)}
                  />
                  <span className="hint">2 · Verify contacts before qualifying — unverified prospects cannot be scored or written to.</span>
                </div>
              )}
              <PageActionBar
                primary={
                  <ActionSplitButton
                    label="1 · Research"
                    disabled={researchBatch !== null || busy !== null || !campaignCanRunBatches(active?.status)}
                    busy={researchBatch !== null}
                    onClick={() => void startResearchBatch(RESEARCH_BATCH_NEXT)}
                    title={`Research the next ${RESEARCH_BATCH_NEXT} leads in safe 3-lead steps`}
                    options={[
                      {
                        label: `Research next ${RESEARCH_BATCH_NEXT}`,
                        section: "Batch size",
                        hint: "Recommended",
                        onSelect: () => void startResearchBatch(RESEARCH_BATCH_NEXT),
                      },
                      {
                        label: `Research next ${RESEARCH_BATCH_NEXT_LARGE}`,
                        section: "Batch size",
                        onSelect: () => void startResearchBatch(RESEARCH_BATCH_NEXT_LARGE),
                      },
                      {
                        label: "Research everyone left",
                        section: "Batch size",
                        hint: String(activeCounts.researchDiagnostics.eligible),
                        onSelect: () => void startResearchBatch(undefined),
                      },
                    ]}
                  />
                }
                secondary={
                  <BatchRunner
                    type="qualify"
                    campaignId={campaignId}
                    label="3 · Qualify"
                    limit={3}
                    disabled={busy !== null || researchBatch !== null || !campaignCanRunBatches(active?.status)}
                    onDone={() => reload(true)}
                  />
                }
                more={[
                  {
                    label:
                      busy === "compose"
                        ? `4 · Writing emails… ${composeProgress?.done ?? 0} of ${composeProgress?.total ?? 0}`
                        : `4 · Write next ${COMPOSE_BATCH_DEFAULT} emails`,
                    section: "Next steps",
                    hint: "Qualified only",
                    onSelect: () => void runComposeFromMenu(COMPOSE_BATCH_DEFAULT),
                    disabled: busy !== null || researchBatch !== null || !campaignCanRunBatches(active?.status),
                  },
                  {
                    label: `4 · Write next ${COMPOSE_BATCH_LARGE} emails`,
                    section: "Next steps",
                    hint: "Qualified only",
                    onSelect: () => void runComposeFromMenu(COMPOSE_BATCH_LARGE),
                    disabled: busy !== null || researchBatch !== null || !campaignCanRunBatches(active?.status),
                  },
                  {
                    label: "4 · Write all qualified emails",
                    section: "Next steps",
                    hint: `Up to ${COMPOSE_BATCH_MAX}`,
                    onSelect: () => void runComposeFromMenu(COMPOSE_BATCH_MAX),
                    disabled: busy !== null || researchBatch !== null || !campaignCanRunBatches(active?.status),
                  },
                  { label: "5 · Review and send", section: "Next steps", onSelect: () => router.push("/review") },
                ]}
              />
              {resumableJob && !researchBatch && (
                <div
                  className="row"
                  style={{ gap: 8, flexWrap: "wrap", marginTop: 12, alignItems: "center" }}
                  role="status"
                  aria-live="polite"
                >
                  <span className="tiny strong">
                    Unfinished research: {resumableJob.done} of {resumableJob.total} done · {resumableJob.pending} waiting
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={busy !== null}
                    onClick={() => void startResearchBatch(undefined, resumableJob.jobId)}
                  >
                    Resume research
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={busy !== null}
                    onClick={() => void cancelResumableJob(resumableJob.jobId)}
                  >
                    {busy === "discard" ? "Discarding…" : "Discard"}
                  </button>
                </div>
              )}
              {researchBatch && (
                <div className="stack" style={{ gap: 6, marginTop: 12 }} role="status" aria-live="polite">
                  <div className="row" style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <span className="tiny strong" style={{ fontVariantNumeric: "tabular-nums" }}>
                      {researchBatch.paused ? "Paused · " : ""}
                      {researchProgressLabel({
                        verified: researchBatch.verified,
                        skipped: researchBatch.skipped,
                        total: researchBatch.total,
                      })}{" "}
                      · {researchBatch.done} of {researchBatch.total}
                    </span>
                    <span className="row" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          researchControl.current.paused = !researchControl.current.paused;
                          setResearchBatch((prev) =>
                            prev ? { ...prev, paused: researchControl.current.paused } : prev,
                          );
                        }}
                      >
                        {researchBatch.paused ? "Resume" : "Pause"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => {
                          researchControl.current.stopped = true;
                          researchControl.current.paused = false;
                        }}
                      >
                        Stop
                      </button>
                    </span>
                  </div>
                  <div
                    className="progress-track"
                    role="progressbar"
                    aria-label="Batch research progress"
                    aria-valuemin={0}
                    aria-valuemax={researchBatch.total}
                    aria-valuenow={researchBatch.done}
                    data-determinate="true"
                  >
                    <span
                      style={{
                        width: `${
                          researchBatch.total > 0
                            ? Math.round((researchBatch.done / researchBatch.total) * 100)
                            : 0
                        }%`,
                        animation: "none",
                        transform: "none",
                      }}
                    />
                  </div>
                </div>
              )}
              {composeProgress && (
                <div className="stack" style={{ gap: 6, marginTop: 12 }} role="status" aria-live="polite">
                  <div className="row" style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <span className="tiny strong" style={{ fontVariantNumeric: "tabular-nums" }}>
                      Writing emails · {composeProgress.done} of {composeProgress.total} ·{" "}
                      {composeProgress.processed} drafted
                      {composeProgress.errors ? ` · ${composeProgress.errors} failed` : ""}
                      {composeProgress.label ? ` · ${composeProgress.label}` : ""}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => {
                        composeStopRef.current = true;
                      }}
                    >
                      Stop after current emails
                    </button>
                  </div>
                  <div
                    className="progress-track"
                    role="progressbar"
                    aria-label="Bulk email writing progress"
                    aria-valuemin={0}
                    aria-valuemax={composeProgress.total}
                    aria-valuenow={composeProgress.done}
                    data-determinate="true"
                  >
                    <span
                      style={{
                        width: `${
                          composeProgress.total > 0
                            ? Math.round((composeProgress.done / composeProgress.total) * 100)
                            : 0
                        }%`,
                        animation: "none",
                        transform: "none",
                      }}
                    />
                  </div>
                </div>
              )}
              <p className="hint" style={{ marginTop: 10 }}>
                Research uses each prospect’s stored website. With no website on record, the prospect is marked
                as needing more information rather than given invented problems.
              </p>
            </>
          )}
        </Card>

        <Card
          title="Find new prospects"
          sub="Searches the web against your brief. Every contact detail shows its source and how sure we are."
        >
          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)", marginBottom: 10 }}>1 · Where and who</div>
          <div className="discover-inputs">
            <LocationPicker
              value={geo}
              onChange={(next) => {
                setGeo(next);
                setError(null);
                setNotice(null);
              }}
              title="Target location"
            />
            <CriteriaForm
              value={criteria}
              onChange={(next) => {
                setCriteria(next);
                setError(null);
                setNotice(null);
              }}
              uid={user.uid}
              busy={busy !== null}
              onAutoResult={(next) => setCriteria(next)}
            />
          </div>

          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)", margin: "18px 0 10px" }}>2 · Search</div>
          <div className="row" style={{ gap: 10, flexWrap: "wrap", alignItems: "center" }}>
            <button
              className="btn btn-primary"
              onClick={() => void discover()}
              disabled={busy !== null || !discoverReady}
              type="button"
              title={discoverReady ? undefined : "Choose an industry, location or focus first"}
            >
              {busy === "discover" ? "Searching…" : "Search for prospects"}
            </button>
            {!discoverReady && (
              <span className="tiny muted">Choose an industry, location or focus first. A search with no brief wastes AI allowance.</span>
            )}
            {candidates.length > 0 && (
              <button
                className="btn btn-sm btn-ghost"
                type="button"
                disabled={busy !== null}
                onClick={() =>
                  setCandidates((prev) =>
                    prev.map((item) => ({ ...item, selected: selectedCount !== prev.length })),
                  )
                }
              >
                {selectedCount === candidates.length ? "Deselect all" : "Select all"}
              </button>
            )}
          </div>

          {busy === "discover" && (
            <div style={{ marginTop: 12 }}>
              <LoadingState label="Searching the web and checking each business against your brief…" lines={3} />
            </div>
          )}

          {notes && (
            <p className="tiny" style={{ marginTop: 10 }}>
              {notes}
            </p>
          )}

          {candidates.length > 0 && (
            <div className="row" style={{ marginTop: 20, justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
              <h3 style={{ margin: 0, fontSize: 16 }}>
                {candidates.length} prospect{candidates.length === 1 ? "" : "s"} found
              </h3>
              <span className="tiny muted" style={{ fontVariantNumeric: "tabular-nums" }}>
                {selectedCount} selected
              </span>
            </div>
          )}
          {candidates.length > 0 && lastBrief.length > 0 && (
            <div className="row" style={{ marginTop: 8, gap: 6, flexWrap: "wrap" }}>
              <span className="tiny muted">Brief:</span>
              {lastBrief.map((item) => (
                <Badge key={item}>{item}</Badge>
              ))}
            </div>
          )}

          {candidates.length > 0 && (
            <div className="selection-bar" style={{ marginTop: 12 }}>
              <button
                className="btn btn-sm btn-primary"
                type="button"
                disabled={busy !== null || selectedCount === 0}
                onClick={() => void saveSelected()}
              >
                {busy === "save"
                  ? "Saving…"
                  : campaignId
                    ? `Add selected to ${active?.name ?? "campaign"} (${selectedCount})`
                    : `Save selected without a campaign (${selectedCount})`}
              </button>
              <span className="tiny muted">
                {campaignId
                  ? "They will be added to the campaign selected at the top of this page."
                  : "No campaign is selected at the top of this page, so they will be saved unassigned."}
              </span>
            </div>
          )}

          {candidates.length > 0 && (
            <div
              ref={resultsRef}
              className={`prospect-list ${highlightResults ? "analysis-highlight" : ""}`}
            >
              {candidates.map((candidate, index) => (
                <ProspectCard
                  key={`${candidate.business}-${index}`}
                  candidate={candidate}
                  disabled={busy !== null}
                  onToggle={(selected) =>
                    setCandidates((prev) => prev.map((item, i) => (i === index ? { ...item, selected } : item)))
                  }
                  onAskAi={(cand) => setChatCandidate(cand)}
                />
              ))}
            </div>
          )}

          {groundingUrls.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <div className="tiny strong" style={{ marginBottom: 4 }}>
                Search sources
              </div>
              <div className="row" style={{ gap: 8 }}>
                {groundingUrls.slice(0, 8).map((src, idx) => (
                  <a key={idx} className="tiny" href={src.uri} target="_blank" rel="noreferrer">
                    {src.title || src.uri}
                  </a>
                ))}
              </div>
            </div>
          )}
        </Card>
      </div>

      {chatCandidate && (
        <AskAiResearchModal
          open={Boolean(chatCandidate)}
          onClose={() => setChatCandidate(null)}
          prospectName={chatCandidate.business || "Prospect"}
          prospectData={chatCandidate as unknown as Record<string, unknown>}
        />
      )}
    </main>
  );
}
