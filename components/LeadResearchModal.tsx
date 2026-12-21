"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Loader2, RefreshCw, X } from "lucide-react";
import { Badge, Banner } from "./ui";
import { fmtDay } from "@/lib/format";
import type { Lead, ReResearchResponse, ResearchResult, VerifiedSiteIssue } from "@/lib/types";
import { errorMessage } from "@/lib/client";
import { prospectDisplayName } from "@/lib/review-queue";
import { useDialogFocus } from "./ui/useDialogFocus";

/**
 * "View Research & Contact" panel.
 *
 * Read-only summary of what was verified about the prospect, plus the on-demand
 * "Re-Research & Redraft" action that re-inspects the live site and redrafts the
 * email from verified findings only.
 */

function hostOf(url: string | null | undefined): string {
  if (!url) return "";
  try {
    return new URL(url.startsWith("http") ? url : `https://${url}`).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function safeHref(url: string | null | undefined): string | null {
  if (!url) return null;
  const value = url.trim();
  if (/^(?:https?:\/\/|mailto:|tel:)/i.test(value)) return value;
  if (/^[\w.-]+\.[a-z]{2,}/i.test(value)) return `https://${value}`;
  return null;
}

function LinkRow({ label, href, text }: { label: string; href: string | null; text: string }) {
  return (
    <div style={{ display: "flex", gap: 12, fontSize: 13, lineHeight: 1.55 }}>
      <span className="muted" style={{ minWidth: 84, flexShrink: 0 }}>{label}</span>
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer" style={{ wordBreak: "break-all" }}>
          {text}
        </a>
      ) : (
        <span style={{ wordBreak: "break-all" }}>{text}</span>
      )}
    </div>
  );
}

function bySeverity(a: VerifiedSiteIssue, b: VerifiedSiteIssue): number {
  return a.severity === b.severity ? 0 : a.severity === "major" ? -1 : 1;
}

function hasProof(issue: VerifiedSiteIssue): boolean {
  return Boolean(issue && issue.issue?.trim() && issue.fix?.trim() && issue.proof?.trim());
}

/** Verified = real source page + checked-at timestamp behind the proof. */
function isVerified(issue: VerifiedSiteIssue): boolean {
  return Boolean(
    issue.verification !== "unverified" &&
      issue.source_url?.trim() &&
      issue.checked_at &&
      !Number.isNaN(Date.parse(issue.checked_at)),
  );
}

function verifiedIssues(research: ResearchResult | null): VerifiedSiteIssue[] {
  return (research?.verified_site_issues ?? []).filter(hasProof).filter(isVerified).sort(bySeverity);
}

/** Needs-check findings stay visible, honestly labelled — never as proof. */
function unverifiedIssues(research: ResearchResult | null): VerifiedSiteIssue[] {
  const legacy = (research?.verified_site_issues ?? []).filter(hasProof).filter((i) => !isVerified(i));
  return [...legacy, ...(research?.unverified_site_issues ?? []).filter(hasProof)].sort(bySeverity);
}

function IssueCard({ issue, verified }: { issue: VerifiedSiteIssue; verified: boolean }) {
  const source = safeHref(issue.source_url);
  return (
    <div
      style={{
        border: "1px solid var(--line-soft)",
        borderRadius: 8,
        padding: "8px 10px",
        background: "var(--surface-2)",
        opacity: verified ? 1 : 0.85,
      }}
    >
      <div className="tiny" style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 4, flexWrap: "wrap" }}>
        <Badge tone={issue.severity === "major" ? "bad" : undefined}>
          {issue.severity === "major" ? "Major" : "Minor"}
        </Badge>
        <span className="tiny muted">
          {issue.category.replace(/_/g, " ")} · {issue.evidence_type.replace(/_/g, " ")}
        </span>
        {!verified && <Badge tone="warn">Needs check</Badge>}
      </div>
      <div style={{ fontSize: 13, fontWeight: 600 }}>{issue.issue}</div>
      <div className="tiny" style={{ marginTop: 3 }}>
        <strong>Fix.</strong> {issue.fix}
      </div>
      <div className="tiny" style={{ marginTop: 2, opacity: 0.85 }}>
        <strong>Evidence.</strong> {issue.proof}
      </div>
      {issue.exact_quote && (
        <div className="tiny" style={{ marginTop: 2, opacity: 0.85 }}>
          <strong>Quote.</strong> “{issue.exact_quote}”
        </div>
      )}
      <div className="tiny" style={{ marginTop: 2, opacity: 0.75 }}>
        {source ? (
          <>
            Source:{" "}
            <a href={source} target="_blank" rel="noopener noreferrer">
              {hostOf(issue.source_url)}
            </a>
            {issue.checked_at ? ` · checked ${fmtDay(issue.checked_at)}` : ""}
          </>
        ) : (
          "No source page recorded — not verified."
        )}
      </div>
    </div>
  );
}

const STEPS = [
  "Inspecting the desktop and mobile site",
  "Checking navigation, layout and content",
  "Updating verified findings and redrafting the email",
];

export function LeadResearchModal({
  lead,
  onClose,
  onReResearch,
}: {
  lead: Lead;
  onClose: () => void;
  onReResearch?: (lead: Lead) => Promise<ReResearchResponse>;
}) {
  const [reResearched, setReResearched] = useState<ResearchResult | null>(null);
  const research = reResearched ?? lead.research;
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const stepTimer = useRef<number | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus({ open: true, onClose, panelRef, closeDisabled: busy });

  useEffect(() => {
    return () => {
      if (stepTimer.current !== null) window.clearInterval(stepTimer.current);
    };
  }, []);

  const runReResearch = useCallback(async () => {
    if (!onReResearch || busy) return;
    setBusy(true);
    setError(null);
    setStep(0);
    // The pipeline is one request; the steps track its real stages so the modal
    // never looks frozen while the live site is being inspected.
    stepTimer.current = window.setInterval(() => {
      setStep((current) => (current < 2 ? current + 1 : current));
    }, 1800);
    try {
      const result = await onReResearch(lead);
      setReResearched(result.research);
      setStep(2);
      const notices = [
        result.persistence_error ? `Research was not saved: ${result.persistence_error}` : null,
        result.redraft_error ? `Email was not redrafted: ${result.redraft_error}` : null,
        result.needs_manual_research && result.manual_research_reason
          ? result.manual_research_reason
          : null,
      ].filter(Boolean);
      setNotice(notices.length > 0 ? notices.join(" ") : null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      if (stepTimer.current !== null) {
        window.clearInterval(stepTimer.current);
        stepTimer.current = null;
      }
      setBusy(false);
    }
  }, [busy, lead, onReResearch]);

  const score = research?.score ?? lead.score;
  const tier = research?.tier ?? lead.score_reason?.tier;
  const emailType = research?.email_type;
  const socials = research?.socials ?? [];
  const issues = verifiedIssues(research);
  const needsCheck = unverifiedIssues(research);
  const sources = research?.contact_source_urls ?? [];
  const websiteHref = safeHref(lead.website);
  const phoneHref = lead.phone ? `tel:${lead.phone.replace(/[^\d+]/g, "")}` : null;
  const mobileShot = research?.mobile_screenshot_url ?? null;
  const desktopShot = research?.desktop_screenshot_url ?? null;

  return (
    <div
      role="presentation"
      onClick={() => { if (!busy) onClose(); }}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(13, 18, 15, 0.44)",
        zIndex: 80,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Prospect research and contact"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(760px, 100%)",
          maxHeight: "90vh",
          overflowY: "auto",
          background: "var(--surface)",
          border: "1px solid var(--line)",
          borderRadius: 14,
          padding: "18px 20px 24px",
          boxShadow: "var(--shadow-lg)",
        }}
      >
        <div className="row" style={{ justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
          <div>
            <div
              className="page-eyebrow"
              style={{ marginBottom: 4 }}
            >
              Research
            </div>
            <h2 style={{ fontSize: 20, margin: 0 }}>
              {prospectDisplayName({
                business: lead.business,
                contactName: lead.contact_name,
                email: lead.email,
                website: lead.website,
              })}
            </h2>
            <div className="tiny muted" style={{ marginTop: 4 }}>
              {[lead.contact_name, lead.role, lead.industry, lead.location].filter(Boolean).join(" · ") ||
                "Research and contact details"}
            </div>
          </div>
          <div className="row" style={{ gap: 8, alignItems: "center" }}>
            {onReResearch && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => void runReResearch()}
                disabled={busy}
                title="Re-inspect the live site and redraft the email from verified findings"
              >
                {busy ? (
                  <Loader2 size={12} className="spin" aria-hidden="true" />
                ) : (
                  <RefreshCw size={12} aria-hidden="true" />
                )}
                {busy ? "Re-researching…" : "Re-research and redraft"}
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm btn-ghost btn-icon"
              onClick={onClose}
              disabled={busy}
              aria-label="Close research details"
              title="Close"
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </div>

        {busy && (
          <div className="card" style={{ marginTop: 12, padding: 12 }} aria-live="polite">
            {STEPS.map((label, index) => (
              <div key={label} className="tiny" style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6 }}>
                {index < step ? (
                  <Check size={13} aria-hidden="true" style={{ color: "var(--ok)", flexShrink: 0 }} />
                ) : index === step ? (
                  <Loader2 size={12} className="spin" aria-hidden="true" />
                ) : (
                  <span style={{ opacity: 0.4 }}>•</span>
                )}
                <span style={{ opacity: index <= step ? 1 : 0.55 }}>{label}</span>
              </div>
            ))}
          </div>
        )}

        {error && (
          <div style={{ marginTop: 12 }}>
            <Banner tone="bad">{error}</Banner>
          </div>
        )}

        {notice && (
          <div style={{ marginTop: 12 }} aria-live="polite">
            <Banner tone="warn">{notice}</Banner>
          </div>
        )}

        <div className="card" style={{ marginTop: 14, padding: 12 }}>
          <h3 style={{ fontSize: 15, margin: "0 0 10px" }}>Contact</h3>
          <div className="stack" style={{ gap: 4 }}>
            <LinkRow label="Name" href={null} text={lead.contact_name || "—"} />
            <LinkRow label="Role" href={null} text={lead.role || "—"} />
            <LinkRow
              label="Email"
              href={lead.email ? `mailto:${lead.email}` : null}
              text={lead.email || "No verified email"}
            />
            <div className="tiny" style={{ marginLeft: 96, display: "flex", gap: 6, flexWrap: "wrap" }}>
              {emailType === "direct" && <Badge tone="ok">Direct inbox</Badge>}
              {emailType === "role_inbox" && <Badge tone="warn">Role inbox</Badge>}
              {research?.mx_verified && <Badge tone="ok">MX verified</Badge>}
              {research?.contact_verification_status && (
                <Badge>{research.contact_verification_status}</Badge>
              )}
            </div>
            <LinkRow label="Phone" href={phoneHref} text={lead.phone || "—"} />
            <LinkRow label="Website" href={websiteHref} text={lead.website ? hostOf(lead.website) : "—"} />
            <LinkRow label="Location" href={null} text={lead.location || "—"} />
            {socials.map((social) => (
              <LinkRow
                key={`${social.platform}-${social.url}`}
                label={social.platform || "Social"}
                href={safeHref(social.url)}
                text={social.url}
              />
            ))}
          </div>
        </div>

        <div className="card" style={{ marginTop: 12, padding: 12 }}>
          <h3 style={{ fontSize: 15, margin: "0 0 6px" }}>Verified problems</h3>
          <div className="tiny muted" style={{ marginBottom: 10, fontVariantNumeric: "tabular-nums" }}>
            Website {(research?.website_status ?? "not checked").replace(/_/g, " ")}
            {typeof score === "number" ? ` · Score ${score} / 100` : ""}
            {tier ? ` · ${tier}` : ""}
          </div>

          {research?.entity_mismatch && (
            <div className="tiny" style={{ marginBottom: 8, color: "var(--bad)" }}>
              {research.entity_mismatch_reason ??
                "The researched site does not appear to belong to this prospect. Check the website on the record."}
            </div>
          )}
          {issues.length > 0 ? (
            <div className="stack" style={{ gap: 8 }}>
              {issues.map((issue, index) => (
                <IssueCard key={`${issue.category}-${index}`} issue={issue} verified />
              ))}
            </div>
          ) : (
            <div className="tiny">
              {busy
                ? "Inspecting the live site now…"
                : "No verifiable problem was found on the site. Nothing is invented to fill the gap."}
            </div>
          )}

          {needsCheck.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <h3 style={{ fontSize: 15, margin: "0 0 4px" }}>Not verified</h3>
              <div className="tiny" style={{ marginBottom: 8 }}>
                These observations have no checked source page behind them yet, so they are not
                used as proof in emails.
              </div>
              <div className="stack" style={{ gap: 8 }}>
                {needsCheck.map((issue, index) => (
                  <IssueCard key={`unverified-${issue.category}-${index}`} issue={issue} verified={false} />
                ))}
              </div>
            </div>
          )}

          {research?.missing_data?.length ? (
            <div className="tiny" style={{ marginTop: 10 }}>
              <strong>Still missing.</strong> {research.missing_data.join(" · ")}
            </div>
          ) : null}

          {(mobileShot || desktopShot) && (
            <div className="row" style={{ gap: 10, marginTop: 10, flexWrap: "wrap" }}>
              {mobileShot && (
                <figure style={{ margin: 0 }}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={mobileShot}
                    alt="Captured mobile view of the prospect site"
                    loading="lazy"
                    style={{ width: 132, border: "1px solid var(--line)", borderRadius: 8 }}
                  />
                  <figcaption className="tiny muted">Mobile</figcaption>
                </figure>
              )}
              {desktopShot && (
                <figure style={{ margin: 0 }}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={desktopShot}
                    alt="Captured desktop view of the prospect site"
                    loading="lazy"
                    style={{ width: 260, border: "1px solid var(--line)", borderRadius: 8 }}
                  />
                  <figcaption className="tiny muted">Desktop</figcaption>
                </figure>
              )}
            </div>
          )}

          {research?.website_facts?.length ? (
            <div className="tiny" style={{ marginTop: 8 }}>
              <strong>Observed on the site.</strong> {research.website_facts.slice(0, 6).join(" · ")}
            </div>
          ) : null}
        </div>

        <div className="card" style={{ marginTop: 12, padding: 12 }}>
          <h3 style={{ fontSize: 15, margin: "0 0 10px" }}>Summary</h3>
          <div className="stack" style={{ gap: 6 }}>
            <div className="tiny">{research?.summary || lead.manual_research || "No research summary recorded."}</div>
            {lead.score_reason?.reasons?.length ? (
              <ul className="tiny" style={{ margin: 0, paddingLeft: 18 }}>
                {lead.score_reason.reasons.slice(0, 6).map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            ) : null}
            {research?.personalized_hook_candidates?.length ? (
              <div className="tiny">
                <strong>Opening lines.</strong> {research.personalized_hook_candidates.slice(0, 3).join(" · ")}
              </div>
            ) : null}
            {research?.recommended_angle ? (
              <div className="tiny"><strong>Angle.</strong> {research.recommended_angle}</div>
            ) : null}
            {sources.length > 0 && (
              <div className="tiny stack" style={{ gap: 2 }}>
                <strong>Contact sources</strong>
                {sources.map((source) => (
                  <div key={`${source.channel}-${source.value}`}>
                    {source.channel}: {source.value} —{" "}
                    <a href={source.sourceUrl} target="_blank" rel="noopener noreferrer">
                      {hostOf(source.sourceUrl)}
                    </a>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
