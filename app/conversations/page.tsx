"use client";

import { BrandLoader } from "@/components/BrandLoader";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Lightbulb, Save, Trash2 } from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { Badge, Banner, Card, Empty, Pager } from "@/components/ui";
import { UnderlineTabs } from "@/components/ui/UnderlineTabs";
import { WorkspaceHeader } from "@/components/ui/WorkspaceHeader";
import { EmailBodyEditor } from "@/components/EmailBodyEditor";
import { confirmDialog } from "@/components/Feedback";
import { authedPost, errorMessage } from "@/lib/client";
import {
  deleteReplies,
  deleteReplyDraftMessage,
  getSettings,
  listLeads,
  listMessages,
  listReplies,
  listSuppressions,
  recordOutgoingReply,
  replyDraftMessageId,
  saveReplyDraftMessage,
  updateLeadFields,
  updateReplyHandled,
} from "@/lib/store";
import { createRfcMessageId } from "@/lib/outreach-utils";
import { isBounceOrDaemonMessage } from "@/lib/gmail-bounce";
import { clearReplyDraft, loadReplyDrafts, saveReplyDraft } from "@/lib/reply-drafts";
import { fmtDate } from "@/lib/format";
import { stripTrackingPixels } from "@/lib/email-format";
import type { Lead, Message, Reply } from "@/lib/types";

interface ReplyRow extends Reply {
  business: string | null;
  industry: string | null;
  campaign_id: string | null;
}

const CLASS_LABELS: Record<string, string> = {
  interested: "Interested",
  more_info: "Wants more info",
  pricing: "Asking about pricing",
  objection: "Objection",
  not_interested: "Not interested",
  referral: "Referral",
  out_of_office: "Out of office",
  unsubscribe: "Asked to stop",
  bounce: "Bounced",
  other: "Other",
};

const POSITIVE_CLASSES = new Set(["interested", "more_info", "pricing"]);

function classTone(classification: string | null): string | undefined {
  switch (classification) {
    case "interested":
    case "more_info":
    case "pricing":
      return "ok";
    case "referral":
      return "info";
    case "objection":
    case "out_of_office":
      return "warn";
    case "not_interested":
    case "unsubscribe":
    case "bounce":
      return "bad";
    default:
      return undefined;
  }
}

const PAGE_SIZE = 15;

// Business names that came back from a listing lookup are not a name a person
// recognises. Never show them as the sender.
const PLACEHOLDER_NAMES =
  /^(verified google listing|google listing|verified listing|google business profile|business listing|unknown sender|unknown|n\/a|none|-|—)$/i;

function displayNameFor(reply: ReplyRow): string {
  const business = (reply.business ?? "").trim();
  if (business && !PLACEHOLDER_NAMES.test(business)) return business;
  const email = (reply.from_email ?? "").trim();
  const domain = email.includes("@") ? email.split("@")[1] : "";
  const root = domain.split(".").slice(0, -1).join(" ").replace(/[-_]+/g, " ").trim();
  if (root) return root.replace(/\b[a-z]/g, (c) => c.toUpperCase());
  return business || email || "Unknown sender";
}

// Strip operator-only stage codes ("[R4 · PAUSE]") out of human guidance.
function cleanNextStep(text: string): string {
  return text
    .replace(/\[[^\]]*·[^\]]*\]/g, " ")
    .replace(/\b[Rr]\d+\s*[·-]\s*(PAUSE|STOP|HOLD|WAIT)\b/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function suggestedSubject(reply: ReplyRow): string {
  const base = reply.subject?.trim() ?? "";
  return /^re:/i.test(base) ? base : `Re: ${base || "your message"}`;
}

export default function ConversationsPage() {
  const { user, workspaceToken, reconnectWorkspace } = useAuth();
  const [filter, setFilter] = useState("all");
  const [page, setPage] = useState(1);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [mobileThread, setMobileThread] = useState(false);

  const [replies, setReplies] = useState<Reply[]>([]);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [suppressedEmails, setSuppressedEmails] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [draftStatus, setDraftStatus] = useState<Record<string, "saving" | "saved">>({});
  const savedTimers = useRef<Record<string, number>>({});
  const [sending, setSending] = useState<string | null>(null);
  const [subjects, setSubjects] = useState<Record<string, string>>({});
  const [subjectIdeas, setSubjectIdeas] = useState<Record<string, string[]>>({});
  const [subjectBusy, setSubjectBusy] = useState<string | null>(null);
  const [draftBusy, setDraftBusy] = useState<string | null>(null);
  const [savedDraftAt, setSavedDraftAt] = useState<Record<string, string>>({});

  /**
   * Pick up drafts saved from any device: a reply draft is a message row with
   * status "draft" whose id is derived from the reply, so no extra lookup
   * table is needed. Text the user is typing right now always wins.
   */
  const applyStoredDrafts = useCallback(
    (replyList: Reply[], messageList: Message[]) => {
      const byId = new Map(messageList.map((m) => [m.id, m]));
      setDrafts((current) => {
        const next: Record<string, string> = { ...loadReplyDrafts(user.uid), ...current };
        for (const reply of replyList) {
          if (next[reply.id]?.trim()) continue;
          const stored = byId.get(replyDraftMessageId(reply.id));
          if (stored?.status === "draft" && stored.body) next[reply.id] = stored.body;
        }
        return next;
      });
      setSubjects((current) => {
        const next = { ...current };
        for (const reply of replyList) {
          if (next[reply.id]?.trim()) continue;
          const stored = byId.get(replyDraftMessageId(reply.id));
          if (stored?.status === "draft" && stored.subject) next[reply.id] = stored.subject;
        }
        return next;
      });
      setSavedDraftAt((current) => {
        const next = { ...current };
        for (const reply of replyList) {
          const stored = byId.get(replyDraftMessageId(reply.id));
          if (stored?.status === "draft") next[reply.id] = stored.updated_at;
        }
        return next;
      });
    },
    [user.uid],
  );

  useEffect(() => {
    const timers = savedTimers.current;
    return () => {
      for (const id of Object.values(timers)) window.clearTimeout(id);
    };
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [r, l, m, suppressions] = await Promise.all([
        listReplies(user.uid),
        listLeads(user.uid),
        listMessages(user.uid),
        listSuppressions(user.uid).catch(() => []),
      ]);
      setReplies(r);
      setLeads(l);
      setMessages(m);
      setSuppressedEmails(suppressions.map((entry) => entry.email.trim().toLowerCase()));
      applyStoredDrafts(r, m);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [user.uid, applyStoredDrafts]);

  useEffect(() => {
    let active = true;
    Promise.all([
      listReplies(user.uid),
      listLeads(user.uid),
      listMessages(user.uid),
      listSuppressions(user.uid).catch(() => []),
    ]).then(
      ([r, l, m, suppressions]) => {
        if (!active) return;
        setReplies(r);
        setLeads(l);
        setMessages(m);
        setSuppressedEmails(suppressions.map((entry) => entry.email.trim().toLowerCase()));
        applyStoredDrafts(r, m);
        setLoading(false);
      },
      (err) => {
        if (!active) return;
        setError(errorMessage(err));
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [user.uid, applyStoredDrafts]);

  // Purge any legacy false bounce rows from Conversations and move them to Failed.
  useEffect(() => {
    let active = true;
    authedPost<{ purgedReplies?: number }>("/api/emails/sync-bounces", {}, { silent: true, attachWorkspace: true })
      .then((res) => {
        if (active && (res?.purgedReplies ?? 0) > 0) void reload();
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [user.uid, reload]);

  const rows: ReplyRow[] = useMemo(() => {
    const leadMap = new Map(leads.map((l) => [l.id, l]));
    return replies
      .filter((r) => {
        if (String(r.classification ?? "").toLowerCase() === "bounce") return false;
        return !isBounceOrDaemonMessage({
          from: r.from_email,
          subject: r.subject,
          snippet: r.snippet,
          body: r.body,
        });
      })
      .map((r) => {
        const lead = r.lead_id ? leadMap.get(r.lead_id) : undefined;
        return {
          ...r,
          business: lead?.business ?? null,
          industry: lead?.industry ?? null,
          campaign_id: lead?.campaign_id ?? null,
        };
      });
  }, [replies, leads]);

  /**
   * A prospect is stopped when the lead itself is suppressed/opted out, or the
   * address is on the suppression list. Read from the database, so the badge
   * survives a full page refresh instead of reverting.
   */
  const stoppedReplyIds = useMemo(() => {
    const leadById = new Map(leads.map((lead) => [lead.id, lead]));
    const suppressed = new Set(suppressedEmails);
    return new Set(
      rows
        .filter((reply) => {
          const lead = reply.lead_id ? leadById.get(reply.lead_id) : undefined;
          if (lead && (lead.status === "suppressed" || lead.status === "unsubscribed")) return true;
          const email = (reply.from_email || lead?.email || "").trim().toLowerCase();
          return Boolean(email) && suppressed.has(email);
        })
        .map((reply) => reply.id),
    );
  }, [rows, leads, suppressedEmails]);

  const threads = useMemo(() => {
    const map: Record<string, Message[]> = {};
    for (const m of messages) {
      if (m.status !== "sent") continue;
      map[m.lead_id] = map[m.lead_id] ?? [];
      map[m.lead_id].push(m);
    }
    return map;
  }, [messages]);

  const filtered = useMemo(() => {
    return rows.filter((r) => {
      if (filter === "needs_attention") return !r.handled;
      if (filter === "positive") return POSITIVE_CLASSES.has(r.classification);
      if (filter === "pricing") return r.classification === "pricing";
      if (filter === "objection") return r.classification === "objection";
      if (filter === "unsubscribe") return r.classification === "unsubscribe";
      return true;
    });
  }, [rows, filter]);

  const paged = useMemo(
    () => filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    [filtered, page],
  );

  // The reading pane always shows a real reply, even before the first click.
  const activeReply = useMemo(
    () => paged.find((row) => row.id === activeId) ?? paged[0] ?? null,
    [paged, activeId],
  );

  const toggleHandled = async (reply: ReplyRow) => {
    setBusy(reply.id);
    setError(null);
    setNotice(null);
    try {
      await updateReplyHandled(user.uid, reply.id, !reply.handled);
      setNotice(reply.handled ? "Marked as not handled." : "Marked as handled.");
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  /**
   * Remove a synced reply record. The Gmail message is untouched, and the inbox
   * sync remembers the dismissal, so the next sync does not import it again.
   */
  const deleteReplyRecord = async (reply: ReplyRow) => {
    const proceed = await confirmDialog({
      title: "Delete this reply record?",
      message:
        "It disappears from Conversations and stops counting as an unread reply. The email itself stays in your Gmail inbox, and syncing will not bring this reply back. This cannot be undone.",
      confirmLabel: "Delete reply",
      tone: "bad",
    });
    if (!proceed) return;
    setBusy(reply.id);
    setError(null);
    setNotice(null);
    try {
      await deleteReplies(user.uid, [{ id: reply.id, gmail_id: reply.gmail_id }]);
      clearReplyDraft(user.uid, reply.id);
      setDrafts((current) => ({ ...current, [reply.id]: "" }));
      await reload();
      setNotice("Reply deleted from your workspace.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const suppressReply = async (reply: ReplyRow) => {
    const proceed = await confirmDialog({
      title: "Stop all contact with this prospect?",
      message: "They are added to the suppression list and will never be emailed again.",
      confirmLabel: "Stop contact",
      tone: "bad",
    });
    if (!proceed) return;
    setBusy(reply.id);
    setError(null);
    setNotice(null);
    try {
      // One atomic, verified server operation: lead status, suppression list and
      // every unsent draft/approved/scheduled message. A success note is only
      // shown after the API confirms rows actually changed.
      const result = await authedPost<{
        ok: boolean;
        stopped: boolean;
        leads: number;
        cancelled: number;
        suppressions: number;
        message: string;
      }>("/api/leads/stop-contact", {
        leadId: reply.lead_id ?? undefined,
        replyId: reply.id,
        threadId: reply.thread_id ?? undefined,
        email: reply.from_email ?? undefined,
      });
      if (!result.ok || !result.stopped) {
        throw new Error("The server did not confirm that contact was stopped.");
      }
      setNotice(result.message || "Prospect stopped. No further emails will be sent.");
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  // Refresh as soon as the background reply sync finishes.
  useEffect(() => {
    const onRefresh = () => void reload();
    window.addEventListener("os:data-refreshed", onRefresh);
    return () => window.removeEventListener("os:data-refreshed", onRefresh);
  }, [reload]);

  /**
   * Every keystroke is mirrored to this browser straight away, so an unfinished
   * answer is never lost by navigating away. The label just confirms the write.
   */
  const changeDraft = (replyId: string, value: string) => {
    setDrafts((current) => ({ ...current, [replyId]: value }));
    saveReplyDraft(user.uid, replyId, value);
    setDraftStatus((current) => ({ ...current, [replyId]: "saving" }));
    window.clearTimeout(savedTimers.current[replyId]);
    savedTimers.current[replyId] = window.setTimeout(() => {
      setDraftStatus((current) => ({ ...current, [replyId]: "saved" }));
    }, 450);
  };

  const saveDraft = async (reply: ReplyRow) => {
    const bodyText = (drafts[reply.id] ?? reply.draft_reply ?? "").trim();
    if (!bodyText) {
      setError("Write a reply before saving it as a draft.");
      return;
    }
    setDraftBusy(reply.id);
    setError(null);
    setNotice(null);
    try {
      const subjectValue = (subjects[reply.id] ?? "").trim() || suggestedSubject(reply);
      await saveReplyDraftMessage(user.uid, {
        replyId: reply.id,
        lead_id: reply.lead_id ?? "",
        campaign_id: reply.campaign_id,
        subject: subjectValue,
        body: bodyText,
      });
      setSubjects((current) => ({ ...current, [reply.id]: subjectValue }));
      setSavedDraftAt((current) => ({ ...current, [reply.id]: new Date().toISOString() }));
      setNotice(
        `Draft saved for ${reply.business ?? reply.from_email ?? "this reply"}. Open it again on any device to continue.`,
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDraftBusy(null);
    }
  };

  const discardDraft = async (reply: ReplyRow) => {
    setDraftBusy(reply.id);
    setError(null);
    try {
      await deleteReplyDraftMessage(user.uid, reply.id);
      clearReplyDraft(user.uid, reply.id);
      setDrafts((current) => ({ ...current, [reply.id]: "" }));
      setSubjects((current) => ({ ...current, [reply.id]: "" }));
      setSavedDraftAt((current) => {
        const next = { ...current };
        delete next[reply.id];
        return next;
      });
      setNotice("Draft discarded. The suggested reply is still here if you want it.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDraftBusy(null);
    }
  };

  const suggestSubject = async (reply: ReplyRow) => {
    const bodyText = (drafts[reply.id] ?? reply.draft_reply ?? "").trim();
    if (!bodyText) {
      setError("Write the reply first — subjects come from what you actually say.");
      return;
    }
    setSubjectBusy(reply.id);
    setError(null);
    try {
      const res = await authedPost<{ subjects: string[] }>("/api/ai/subject", {
        kind: "reply",
        body: bodyText.slice(0, 6000),
        originalSubject: reply.subject ?? "",
        business: reply.business ?? "",
      });
      setSubjectIdeas((current) => ({ ...current, [reply.id]: res.subjects ?? [] }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubjectBusy(null);
    }
  };

  const sendReply = async (reply: ReplyRow) => {
    const body = (drafts[reply.id] ?? reply.draft_reply ?? "").trim();
    if (!body) {
      setError("Write a reply before sending it.");
      return;
    }
    setSending(reply.id);
    setError(null);
    setNotice(null);
    try {
      if (!workspaceToken) {
        const ok = await reconnectWorkspace();
        if (!ok) throw new Error("Connect Google before replying.");
      }
      const lead = reply.lead_id ? leads.find((l) => l.id === reply.lead_id) : undefined;
      const to = reply.from_email || lead?.email || "";
      if (!to) throw new Error("This reply has no address to answer.");

      const [settings, profile] = await Promise.all([
        getSettings(user.uid),
        authedPost<{ emailAddress: string }>(
          "/api/workspace/gmail",
          { action: "profile" },
          { requireWorkspace: true },
        ),
      ]);
      const senderEmail = settings.sender_email?.trim() || profile.emailAddress;
      const subject = (subjects[reply.id] ?? "").trim() || suggestedSubject(reply);
      const rfcMessageId = createRfcMessageId(`reply-${reply.id}`, senderEmail);

      const sent = await authedPost<{ id: string; threadId: string }>(
        "/api/workspace/gmail",
        {
          action: "send",
          email: {
            to,
            from: senderEmail,
            fromName: settings.sender_name || settings.sender_company || senderEmail,
            subject,
            body,
            rfcMessageId,
            threadId: reply.thread_id ?? null,
            tracking: { enabled: false },
          },
        },
        { requireWorkspace: true },
      );

      await recordOutgoingReply(user.uid, {
        lead_id: reply.lead_id ?? "",
        campaign_id: reply.campaign_id,
        subject,
        body,
        gmail_id: sent.id,
        thread_id: sent.threadId ?? reply.thread_id ?? null,
      });
      if (reply.lead_id) {
        await updateLeadFields(user.uid, reply.lead_id, { status: "replied" });
      }
      await updateReplyHandled(user.uid, reply.id, true);
      // The saved draft has become the sent message; keeping it would leave a
      // stale copy in the inbox drafts.
      try {
        await deleteReplyDraftMessage(user.uid, reply.id);
      } catch {
        /* sending already succeeded; a leftover draft row is harmless */
      }
      setSavedDraftAt((current) => {
        const next = { ...current };
        delete next[reply.id];
        return next;
      });
      setNotice(`Reply sent to ${to}. Follow-ups for this prospect stay stopped.`);
      clearReplyDraft(user.uid, reply.id);
      setDrafts((current) => ({ ...current, [reply.id]: "" }));
      setDraftStatus((current) => ({ ...current, [reply.id]: "saved" }));
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSending(null);
    }
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice("Suggested reply copied to your clipboard.");
    } catch {
      setError("Could not copy automatically. Select the text and copy it manually.");
    }
  };

  return (
    <main className="page">
      <WorkspaceHeader
        eyebrow="Outreach"
        title="Inbox"
        summary="Replies, classified and ready to answer. Follow-ups stop the moment someone replies."
        meta={
          rows.length > 0 ? (
            <>
              <strong>
                {rows.length} {rows.length === 1 ? "reply" : "replies"}
              </strong>
              {(() => {
                const waiting = rows.filter((row) => !row.handled).length;
                if (waiting === 0) return "All answered";
                return waiting === 1 ? "1 still needs an answer" : `${waiting} still need an answer`;
              })()}
            </>
          ) : null
        }
      />

      <div className="stack">
        {error && <Banner tone="bad">{error}</Banner>}
        {notice && <Banner tone="ok">{notice}</Banner>}

        <UnderlineTabs
          ariaLabel="Reply filters"
          value={filter}
          onChange={(next) => {
            setFilter(next);
            setPage(1);
          }}
          options={[
            { value: "all", label: "All replies" },
            { value: "needs_attention", label: "Needs attention" },
            { value: "positive", label: "Positive" },
            { value: "pricing", label: "Pricing" },
            { value: "objection", label: "Objections" },
          ] as { value: typeof filter; label: string; count?: number }[]}
        />

        <Card tight>
          {loading && replies.length === 0 ? (
            <div style={{ padding: 18 }}>
              <BrandLoader />
            </div>
          ) : paged.length === 0 ? (
            <div style={{ padding: 18 }}>
              <Empty title="No replies yet">
                Replies sync automatically when the app loads. You can also press &ldquo;Sync&rdquo; in the top bar.
                Replies are matched by sender address and classified automatically.
              </Empty>
            </div>
          ) : (
            <div className="inbox" data-view={mobileThread ? "thread" : "list"} data-with-context={activeReply ? "true" : "false"}>
              <div className="inbox-list" role="list">
                {paged.map((row) => (
                  <button
                    key={row.id}
                    type="button"
                    role="listitem"
                    className="inbox-thread"
                    data-active={activeReply?.id === row.id}
                    onClick={() => {
                      setActiveId(row.id);
                      setMobileThread(true);
                    }}
                  >
                    <span className="inbox-thread-top">
                      <span className="inbox-thread-name">{displayNameFor(row)}</span>
                      <span className="inbox-thread-time">{fmtDate(row.received_at)}</span>
                    </span>
                    <span className="inbox-thread-sub">{row.subject ?? "(no subject)"}</span>
                    <span className="inbox-thread-snip">
                      {(row.summary ?? row.snippet ?? "").slice(0, 120) || "(no readable body)"}
                    </span>
                    <span className="inbox-thread-flags">
                      <Badge tone={stoppedReplyIds.has(row.id) ? "bad" : classTone(row.classification)}>
                        {stoppedReplyIds.has(row.id)
                          ? "Stopped"
                          : CLASS_LABELS[row.classification ?? "other"] ?? "Other"}
                      </Badge>
                    </span>
                  </button>
                ))}
                {Math.ceil(filtered.length / PAGE_SIZE) > 1 && (
                  <div className="inbox-list-foot">
                    <Pager page={page} pageSize={PAGE_SIZE} total={filtered.length} onPage={setPage} />
                  </div>
                )}
              </div>
              <div className="inbox-pane">
                {activeReply && (
                  <>
                    <div className="inbox-pane-head">
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost mobile-only"
                        onClick={() => setMobileThread(false)}
                      >
                        ← Back to threads
                      </button>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="strong truncate">{displayNameFor(activeReply)}</div>
                        <div className="tiny truncate">
                          {activeReply.from_email} · {fmtDate(activeReply.received_at)}
                        </div>
                      </div>
                    </div>
                    <div className="inbox-pane-body">
              {paged.filter((reply) => reply.id === activeReply.id).map((reply) => (
                <div key={reply.id} className="inbox-message">

                  {reply.summary && <p style={{ fontSize: 13 }}>{reply.summary}</p>}
                  <p className="quote" style={{ marginBottom: 10 }}>
                    {stripTrackingPixels(reply.body ?? reply.snippet ?? "").slice(0, 600) || "(no readable body)"}
                  </p>

                  {cleanNextStep(reply.recommended_action ?? "") ? (
                    <p className="tiny" style={{ marginBottom: 8 }}>
                      <strong>Next step:</strong> {cleanNextStep(reply.recommended_action ?? "")}
                    </p>
                  ) : null}

                  {reply.draft_reply && (
                    <div style={{ marginBottom: 10 }}>
                      <div className="label" style={{ marginBottom: 4 }}>
                        Suggested reply
                      </div>
                      <pre className="pre" style={{ background: "var(--surface)" }}>
                        {reply.draft_reply}
                      </pre>
                      <div className="row" style={{ marginTop: 6 }}>
                        <button
                          className="btn btn-sm"
                          onClick={() => void copy(reply.draft_reply ?? "")}
                          type="button"
                        >
                          Copy reply
                        </button>
                      </div>
                    </div>
                  )}

                  {reply.lead_id && (threads[reply.lead_id]?.length ?? 0) > 0 && (
                    <details style={{ marginBottom: 8 }}>
                      <summary className="tiny" style={{ cursor: "pointer" }}>
                        Show emails sent to this prospect
                      </summary>
                      <div className="stack" style={{ gap: 8, marginTop: 8 }}>
                        {threads[reply.lead_id].map((message) => (
                          <div key={message.id}>
                            <div className="tiny">
                              {fmtDate(message.sent_at)} ·{" "}
                              {message.kind === "followup"
                                ? "Follow-up"
                                : message.kind === "reply"
                                  ? "Your reply"
                                  : "Initial"}
                              :{" "}
                              {message.subject}
                            </div>
                            <pre className="pre" style={{ background: "var(--surface)", fontSize: 12.4 }}>
                              {stripTrackingPixels(message.body ?? "")}
                            </pre>
                          </div>
                        ))}
                      </div>
                    </details>
                  )}

                  <div style={{ marginBottom: 10 }}>
                    <div className="row reply-subject-row">
                      <span className="label" style={{ marginBottom: 0 }}>
                        Subject
                      </span>
                      <input
                        className="input"
                        aria-label="Reply subject"
                        value={subjects[reply.id] ?? suggestedSubject(reply)}
                        onChange={(event) =>
                          setSubjects((current) => ({ ...current, [reply.id]: event.target.value }))
                        }
                        placeholder="Subject line"
                      />
                      <button
                        className="btn btn-sm btn-ghost"
                        onClick={() => void suggestSubject(reply)}
                        disabled={subjectBusy === reply.id || sending !== null}
                        type="button"
                        title="Ask AI for subject lines based on this reply"
                      >
                        <Lightbulb size={12} aria-hidden="true" />
                        {subjectBusy === reply.id ? "Thinking…" : "Suggest"}
                      </button>
                    </div>
                    {(subjectIdeas[reply.id]?.length ?? 0) > 0 && (
                      <div className="row refine-tones" style={{ marginBottom: 6 }}>
                        {subjectIdeas[reply.id].map((idea) => (
                          <button
                            key={idea}
                            className="btn btn-sm btn-ghost"
                            type="button"
                            title="Use this subject"
                            onClick={() => setSubjects((current) => ({ ...current, [reply.id]: idea }))}
                          >
                            {idea}
                          </button>
                        ))}
                      </div>
                    )}
                    <EmailBodyEditor
                      label="Send a reply from here"
                      kind="reply"
                      minHeight={120}
                      value={drafts[reply.id] ?? reply.draft_reply ?? ""}
                      onChange={(value) => changeDraft(reply.id, value)}
                      placeholder="Write your answer…"
                    />
                    <div className="row reply-actions">
                      <button
                        className="btn btn-sm btn-primary"
                        onClick={() => void sendReply(reply)}
                        disabled={sending !== null}
                        type="button"
                      >
                        {sending === reply.id ? "Sending…" : "Send reply"}
                      </button>
                      <button
                        className="btn btn-sm"
                        onClick={() => void saveDraft(reply)}
                        disabled={draftBusy === reply.id || sending !== null}
                        type="button"
                        title="Save this reply so you can finish it later, on any device"
                      >
                        <Save size={12} aria-hidden="true" />
                        {draftBusy === reply.id ? "Saving…" : "Save draft"}
                      </button>
                      {reply.draft_reply && (
                        <button
                          className="btn btn-sm btn-ghost"
                          onClick={() => changeDraft(reply.id, reply.draft_reply ?? "")}
                          disabled={sending !== null}
                          type="button"
                        >
                          Reset to suggestion
                        </button>
                      )}
                      {(savedDraftAt[reply.id] || draftStatus[reply.id]) && (
                        <span
                          className="tiny reply-draft-note"
                          title={
                            savedDraftAt[reply.id]
                              ? `Saved ${new Date(savedDraftAt[reply.id]).toLocaleString()}`
                              : "Saved in this browser, so it survives reloads and page changes"
                          }
                        >
                          {draftStatus[reply.id] === "saving"
                            ? "Saving…"
                            : savedDraftAt[reply.id]
                              ? "Draft saved"
                              : "Saved here"}
                        </span>
                      )}
                      {savedDraftAt[reply.id] && (
                        <button
                          className="btn btn-sm btn-ghost"
                          onClick={() => void discardDraft(reply)}
                          disabled={draftBusy === reply.id || sending !== null}
                          type="button"
                          title="Delete the saved draft"
                        >
                          Discard draft
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="row">
                    <button
                      className="btn btn-sm"
                      onClick={() => void toggleHandled(reply)}
                      disabled={busy === reply.id}
                      type="button"
                    >
                      {reply.handled ? "Mark unhandled" : "Mark handled"}
                    </button>
                    <button
                      className="btn btn-sm btn-danger"
                      onClick={() => void suppressReply(reply)}
                      disabled={busy === reply.id || stoppedReplyIds.has(reply.id)}
                      type="button"
                    >
                      {stoppedReplyIds.has(reply.id) ? "Stopped" : "Stop contact"}
                    </button>
                    <button
                      className="btn btn-sm btn-ghost"
                      onClick={() => void deleteReplyRecord(reply)}
                      disabled={busy === reply.id}
                      type="button"
                      title="Delete this reply from your workspace"
                    >
                      <Trash2 size={12} aria-hidden="true" /> Delete
                    </button>
                  </div>
                </div>
              ))}
                    </div>
                  </>
                )}
              </div>

              {activeReply ? (
                <aside className="inbox-context" aria-label="Prospect context">
                  <div>
                    <div className="inbox-context-label">Prospect</div>
                    <div className="inbox-context-row">
                      <strong>{displayNameFor(activeReply)}</strong>
                      <span>{activeReply.from_email ?? "No email recorded"}</span>
                    </div>
                  </div>
                  <div>
                    <div className="inbox-context-label">Classification</div>
                    <div className="inbox-context-row">
                      <span>
                        <Badge tone={stoppedReplyIds.has(activeReply.id) ? "bad" : classTone(activeReply.classification)}>
                          {stoppedReplyIds.has(activeReply.id)
                            ? "Stopped"
                            : CLASS_LABELS[activeReply.classification ?? "other"] ?? "Other"}
                        </Badge>
                      </span>
                      <span>{activeReply.handled ? "Marked handled" : "Still needs an answer"}</span>
                    </div>
                  </div>
                  <div>
                    <div className="inbox-context-label">Details</div>
                    <div className="inbox-context-row">
                      <strong>Received</strong>
                      <span>{fmtDate(activeReply.received_at)}</span>
                    </div>
                    {activeReply.industry ? (
                      <div className="inbox-context-row" style={{ marginTop: 8 }}>
                        <strong>Industry</strong>
                        <span>{activeReply.industry}</span>
                      </div>
                    ) : null}
                    <div className="inbox-context-row" style={{ marginTop: 8 }}>
                      <strong>Emails in thread</strong>
                      <span>{activeReply.lead_id ? threads[activeReply.lead_id]?.length ?? 0 : 0} recorded</span>
                    </div>
                  </div>
                  <div style={{ marginTop: "auto", display: "flex", flexDirection: "column", gap: 6 }}>
                    <Link
                      href={`/leads?q=${encodeURIComponent(activeReply.from_email ?? activeReply.business ?? "")}`}
                      className="btn btn-sm"
                    >
                      Open prospect
                    </Link>
                    <Link href="/campaigns" className="btn btn-sm btn-ghost">
                      View campaign
                    </Link>
                  </div>
                </aside>
              ) : null}
            </div>
          )}
        </Card>
      </div>
    </main>
  );
}
