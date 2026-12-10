"use client";

import { useState, type ReactNode } from "react";
import {
  AlertTriangle,
  CalendarClock,
  Check,
  ExternalLink,
  Lightbulb,
  Loader2,
  Mail,
  RotateCcw,
  Save,
  Send,
  ShieldAlert,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { EmailBodyEditor } from "@/components/EmailBodyEditor";
import { Badge, Banner } from "@/components/ui";
import type { ReviewEmailDetail } from "./types";

/**
 * The email workspace.
 *
 * Three zones, top to bottom: who/what this email is, the writing surface, and
 * one action bar where Save, Approve, Schedule, Send and Reject are clearly
 * different. Research evidence, Gatekeeper reasons and AI help live in a
 * context column so the writing surface stays readable.
 */
export function EmailDetailPanel({
  detail,
  subject,
  body,
  busy,
  pane,
  onPaneChange,
  onSubjectChange,
  onBodyChange,
  subjectIdeas,
  subjectBusy,
  onSuggestSubject,
  primaryAction,
  footerHtml,
  aiPanel,
  onApprove,
  onSave,
  onReject,
  onSchedule,
  onCancelSchedule,
  onSend,
  onRevert,
  onRewrite,
  onDelete,
  onResearch,
  onFixFailed,
  onReconnectGoogle,
  onClose,
}: {
  detail: ReviewEmailDetail;
  subject: string;
  body: string;
  busy: string | null;
  pane: "draft" | "assist";
  onPaneChange: (pane: "draft" | "assist") => void;
  onSubjectChange: (value: string) => void;
  onBodyChange: (value: string) => void;
  subjectIdeas: string[];
  subjectBusy: boolean;
  onSuggestSubject: () => void;
  primaryAction: "send" | "schedule";
  footerHtml: string;
  aiPanel?: ReactNode;
  onApprove: () => void;
  onSave: () => void;
  onReject: () => void;
  onSchedule: () => void;
  onCancelSchedule: () => void;
  onSend: () => void;
  onRevert: () => void;
  onRewrite: () => void;
  onDelete: () => void;
  onResearch: () => void;
  onFixFailed: () => void;
  onReconnectGoogle: () => void;
  onClose: () => void;
}) {
  const [view, setView] = useState<"write" | "preview">("write");
  const unsaved = subject !== detail.originalSubject || body !== detail.originalBody;
  const readOnly = detail.status === "sent" || detail.status === "sending";
  const canApprove = detail.status === "pending_approval" && Boolean(detail.email);
  const canSend = Boolean(detail.email) && detail.status !== "sent" && detail.status !== "sending";
  const canSchedule =
    Boolean(detail.email) &&
    (detail.status === "approved" || detail.status === "scheduled" || detail.status === "cancelled");
  const actionBusy = busy !== null;

  return (
    <section className="review-detail" aria-label={`Email workspace for ${detail.title}`}>
      <header className="review-detail-head">
        <div className="review-detail-identity">
          <div className="review-detail-title">
            <h2>{detail.title}</h2>
            <Badge tone={detail.statusTone}>{detail.statusLabel}</Badge>
            {detail.held ? <Badge tone="warn">Held by Gatekeeper</Badge> : null}
            {detail.failure?.unfixable ? <Badge tone="bad">Cannot be fixed</Badge> : null}
            {detail.service ? <Badge tone="info">{detail.service}</Badge> : null}
            {detail.angle ? <Badge tone="gold">{detail.angle}</Badge> : null}
          </div>
          <div className="review-meta">
            <span>
              <Mail size={12} aria-hidden="true" />
              {detail.email ?? "No email address"}
            </span>
            {detail.contactName ? <span>{detail.contactName}</span> : null}
            {detail.business && detail.business !== detail.title ? <span>{detail.business}</span> : null}
            {detail.campaign ? <span>{detail.campaign}</span> : null}
            <span>{detail.kindLabel}</span>
            <span>{detail.timeLabel}</span>
          </div>
          {detail.scheduledLabel ? (
            <div className="review-scheduled-note">
              <CalendarClock size={12} aria-hidden="true" />
              {detail.scheduledLabel}
            </div>
          ) : null}
        </div>
        <div className="review-detail-utils">
          <button type="button" className="btn btn-sm btn-ghost" onClick={onResearch}>
            <ExternalLink size={12} aria-hidden="true" />
            Research
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost icon-only"
            onClick={onClose}
            aria-label="Close email workspace"
            title="Close"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="review-warnings">
        {!detail.email ? (
          <Banner tone="warn">
            This prospect has no email address, so this draft cannot be sent. Find a contact in Leads
            first.
          </Banner>
        ) : null}
        {detail.failure ? (
          <div className="review-failure" data-unfixable={detail.failure.unfixable}>
            <div className="review-failure-head">
              <AlertTriangle size={14} aria-hidden="true" />
              <strong>{detail.failure.reason}</strong>
            </div>
            <p>{detail.failure.action}</p>
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              {detail.failure.category === "gmail_auth" ? (
                <button type="button" className="btn btn-sm btn-primary" onClick={onReconnectGoogle} disabled={actionBusy}>
                  Reconnect Google
                </button>
              ) : (
                <button type="button" className="btn btn-sm btn-primary" onClick={onFixFailed} disabled={actionBusy}>
                  {busy === `fix:${detail.id}` ? "Fixing…" : "Fix & Re-run"}
                </button>
              )}
              <button type="button" className="btn btn-sm btn-danger" onClick={onDelete} disabled={actionBusy}>
                <Trash2 size={12} aria-hidden="true" />
                Delete
              </button>
            </div>
          </div>
        ) : null}
      </div>

      <div className="review-detail-body">
        <div className="review-compose">
          <div className="review-pane-tabs" role="tablist" aria-label="Email editing mode">
            <button
              type="button"
              role="tab"
              aria-selected={pane === "draft"}
              className="review-pane-tab"
              data-active={pane === "draft"}
              onClick={() => onPaneChange("draft")}
            >
              Draft
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={pane === "assist"}
              className="review-pane-tab"
              data-active={pane === "assist"}
              onClick={() => onPaneChange("assist")}
            >
              AI assist
            </button>
            {unsaved ? <span className="review-unsaved-dot">Unsaved edits</span> : null}
          </div>

          {pane === "assist" ? (
            <div className="review-assist-pane">{aiPanel}</div>
          ) : (
            <>
              <div className="review-subject">
                <div className="review-subject-row">
                  <input
                    className="input review-subject-input"
                    aria-label="Email subject"
                    placeholder="Subject"
                    value={subject}
                    readOnly={readOnly}
                    onChange={(event) => onSubjectChange(event.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={onSuggestSubject}
                    disabled={subjectBusy || actionBusy || readOnly}
                    title="Ask AI for subject lines based on this email"
                  >
                    <Lightbulb size={12} aria-hidden="true" />
                    {subjectBusy ? "Thinking…" : "Suggest"}
                  </button>
                </div>
                {subjectIdeas.length > 0 ? (
                  <div className="review-subject-ideas">
                    {subjectIdeas.slice(0, 4).map((idea) => (
                      <button
                        key={idea}
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => onSubjectChange(idea)}
                        title="Use this subject"
                      >
                        {idea}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              <div className="review-view-switch" role="tablist" aria-label="Write or preview">
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === "write"}
                  data-active={view === "write"}
                  onClick={() => setView("write")}
                >
                  Write
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === "preview"}
                  data-active={view === "preview"}
                  onClick={() => setView("preview")}
                >
                  Preview
                </button>
              </div>

              {view === "write" ? (
                <EmailBodyEditor value={body} onChange={onBodyChange} minHeight={300} />
              ) : (
                <div className="review-preview">
                  <div className="review-preview-subject">{subject || "(no subject)"}</div>
                  <div className="review-preview-meta">
                    To {detail.email ?? "(no address)"}
                    {detail.contactName ? ` · ${detail.contactName}` : ""}
                  </div>
                  <div className="review-preview-body">
                    {body.trim()
                      ? body.split(/\n{2,}/).map((paragraph, index) => (
                          <p key={index}>{paragraph}</p>
                        ))
                      : "(no body)"}
                  </div>
                  {footerHtml.trim() ? (
                    <div className="review-preview-footer" dangerouslySetInnerHTML={{ __html: footerHtml }} />
                  ) : null}
                </div>
              )}
            </>
          )}
        </div>

        <aside className="review-context" aria-label="Context and evidence">
          <section className="review-context-block">
            <h3>Research evidence</h3>
            {detail.evidence ? (
              <>
                <div className="review-evidence-status">
                  <Badge tone={detail.evidence.status === "verified" ? "ok" : "warn"}>
                    {detail.evidence.status === "verified" ? "Verified" : "Limited public info"}
                  </Badge>
                  {detail.evidence.checkedAt ? (
                    <span className="tiny muted">{detail.evidence.checkedAt}</span>
                  ) : null}
                </div>
                {detail.evidence.hooks.length > 0 ? (
                  <ul className="review-evidence-list">
                    {detail.evidence.hooks.slice(0, 4).map((hook) => (
                      <li key={hook}>{hook}</li>
                    ))}
                  </ul>
                ) : null}
                {detail.evidence.issues.length > 0 ? (
                  <ul className="review-evidence-list" data-kind="issue">
                    {detail.evidence.issues.slice(0, 4).map((issue, index) => (
                      <li key={`${issue.issue}-${index}`}>
                        <strong>{issue.category ?? "Website issue"}:</strong> {issue.issue}
                        {issue.proof ? <span className="tiny muted"> — {issue.proof}</span> : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {detail.evidence.hooks.length === 0 && detail.evidence.issues.length === 0 ? (
                  <p className="tiny muted">
                    {detail.evidence.manualReason ?? "No verifiable public evidence was found yet."}
                  </p>
                ) : null}
              </>
            ) : (
              <p className="tiny muted">No research record is attached to this prospect yet.</p>
            )}
          </section>

          {detail.held ? (
            <section className="review-context-block" data-tone="warn">
              <h3>
                <ShieldAlert size={13} aria-hidden="true" /> Why this is held
              </h3>
              {detail.gatekeeperReasons.length > 0 ? (
                <ul className="review-evidence-list" data-kind="warn">
                  {detail.gatekeeperReasons.slice(0, 5).map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              ) : (
                <p className="tiny muted">The Gatekeeper stopped this email before it could send.</p>
              )}
              <p className="tiny muted">
                Use AI assist to repair the copy, then Approve or Schedule again.
              </p>
            </section>
          ) : null}

          {detail.rationale ? (
            <details className="review-context-block">
              <summary>Why the AI wrote this</summary>
              <p className="tiny" style={{ whiteSpace: "pre-wrap" }}>
                {detail.rationale}
              </p>
            </details>
          ) : null}

          <details className="review-context-block">
            <summary>Original version</summary>
            <div className="review-original">
              <div className="tiny strong">{detail.originalSubject || "(no subject)"}</div>
              <div className="tiny" style={{ whiteSpace: "pre-wrap" }}>
                {detail.originalBody || "(no original body stored)"}
              </div>
            </div>
          </details>
        </aside>
      </div>

      <footer className="review-actionbar">
        <div className="review-actionbar-status">
          {unsaved ? (
            <span className="review-unsaved">Unsaved edits</span>
          ) : (
            <span className="tiny muted">Everything is saved.</span>
          )}
        </div>
        <div className="review-actionbar-actions">
          {canApprove ? (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={onApprove}
              disabled={actionBusy}
            >
              {busy === `approve:${detail.id}` ? (
                <>
                  <Loader2 size={12} className="spin" aria-hidden="true" />
                  Approving…
                </>
              ) : (
                <>
                  <Check size={12} aria-hidden="true" />
                  Approve &amp; save
                </>
              )}
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-sm"
            onClick={onSave}
            disabled={actionBusy || readOnly || !unsaved}
            title="Save changes without changing the status"
          >
            <Save size={12} aria-hidden="true" />
            {busy === `save:${detail.id}` ? "Saving…" : "Save"}
          </button>
          {detail.status === "approved" ? (
            <button
              type="button"
              className={primaryAction === "send" ? "btn btn-sm btn-primary" : "btn btn-sm"}
              onClick={onSend}
              disabled={actionBusy || !canSend}
            >
              <Send size={12} aria-hidden="true" />
              {busy === `send:${detail.id}` ? "Sending…" : primaryAction === "send" ? "Send now" : "Force send"}
            </button>
          ) : null}
          {detail.status === "scheduled" ? (
            <button type="button" className="btn btn-sm" onClick={onSend} disabled={actionBusy || !canSend}>
              <Send size={12} aria-hidden="true" />
              {busy === `send:${detail.id}` ? "Sending…" : "Send now"}
            </button>
          ) : null}
          {detail.status === "cancelled" ? (
            <>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={onRevert}
                disabled={actionBusy}
              >
                <Undo2 size={12} aria-hidden="true" />
                Move to Approved
              </button>
              <button type="button" className="btn btn-sm" onClick={onSend} disabled={actionBusy || !canSend}>
                <Send size={12} aria-hidden="true" />
                Send now
              </button>
            </>
          ) : null}
          <button
            type="button"
            className={primaryAction === "schedule" && detail.status === "approved" ? "btn btn-sm btn-primary" : "btn btn-sm"}
            onClick={onSchedule}
            disabled={actionBusy || !canSchedule}
            title="Queue this email for the prospect's next prime window"
          >
            <CalendarClock size={12} aria-hidden="true" />
            {busy === "schedule" ? "Scheduling…" : "Schedule"}
          </button>
          {detail.status === "scheduled" ? (
            <button type="button" className="btn btn-sm" onClick={onCancelSchedule} disabled={actionBusy}>
              <Undo2 size={12} aria-hidden="true" />
              Cancel schedule
            </button>
          ) : null}
          {detail.status === "approved" ? (
            <button type="button" className="btn btn-sm" onClick={onRevert} disabled={actionBusy}>
              <Undo2 size={12} aria-hidden="true" />
              Revert approval
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={onRewrite}
            disabled={actionBusy || readOnly}
            title="Rewrite this email with AI"
          >
            <RotateCcw size={12} aria-hidden="true" />
            {busy === "regenerate" ? "Rewriting…" : "Rewrite"}
          </button>
          {detail.status !== "sent" && detail.status !== "sending" ? (
            <>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={onReject}
                disabled={actionBusy}
                title="Reject this email so it never sends"
              >
                Reject
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost icon-only"
                onClick={onDelete}
                disabled={actionBusy}
                aria-label="Delete this email"
                title="Delete"
              >
                <Trash2 size={13} aria-hidden="true" />
              </button>
            </>
          ) : null}
        </div>
      </footer>
    </section>
  );
}
