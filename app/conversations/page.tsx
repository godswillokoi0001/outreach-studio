"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Lightbulb, Save, Trash2 } from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { Badge, Banner, Card, EmptyState, LoadingState, Pager } from "@/components/ui";
import { UnderlineTabs } from "@/components/ui/UnderlineTabs";
import { WorkspaceHeader } from "@/components/ui/WorkspaceHeader";
import { EmailBodyEditor } from "@/components/EmailBodyEditor";
import { confirmDialog } from "@/components/Feedback";
import { authedPost, errorMessage } from "@/lib/client";
import { copyTextToClipboard } from "@/lib/clipboard";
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
import { classifyReplyContext, replySuggestionNeedsContextRegeneration } from "@/lib/reply-context";
import { clearReplyDraft, loadReplyDrafts, saveReplyDraft } from "@/lib/reply-drafts";
import { fmtDate } from "@/lib/format";
import { stripTrackingPixels } from "@/lib/email-format";
import { decodeDisplayText } from "@/lib/display-text";
import { createLatestRequestGuard } from "@/lib/latest-request";
import type { Lead, Message, Reply } from "@/lib/types";

interface ReplyRow extends Reply {
  stored_classification: string | null;
  context_kind: string | null;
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
  auto_reply: "Auto-reply",
  job_application: "Job application",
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
    case "auto_reply":
      return "warn";
    case "job_application":
      return "info";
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
  const business = decodeDisplayText(reply.business).trim();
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
  const base = decodeDisplayText(reply.subject).trim();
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
  // Unknown is not "nobody is suppressed": if this list fails to load,
  // sending stays disabled until a refresh succeeds.
  const [suppressionLoadFailed, setSuppressionLoadFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [draftStatus, setDraftStatus] = useState<Record<string, "saving" | "saved" | "failed">>({});
  const savedTimers = useRef<Record<string, number>>({});
  const [sending, setSending] = useState<string | null>(null);
  const [subjects, setSubjects] = useState<Record<string, string>>({});
  const [subjectIdeas, setSubjectIdeas] = useState<Record<string, string[]>>({});
  const [subjectBusy, setSubjectBusy] = useState<string | null>(null);
  const [draftBusy, setDraftBusy] = useState<string | null>(null);
  const [savedDraftAt, setSavedDraftAt] = useState<Record<string, string>>({});
  const [savedDraftBody, setSavedDraftBody] = useState<Record<string, string>>({});
  const [suggestionBusy, setSuggestionBusy] = useState<string | null>(null);
  const [suggestionError, setSuggestionError] = useState<Record<string, string>>({});
  const suggestionAttempted = useRef<Set<string>>(new Set());
  const reloadGuard = useRef(createLatestRequestGuard());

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
          if (next[reply.id]) continue;
          try {
            const stored = window.localStorage.getItem(`os:reply-subject:${user.uid}:${reply.id}`);
            if (stored) next[reply.id] = stored;
          } catch { /* ignore */ }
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
      setSavedDraftBody((current) => {
        const next = { ...current };
        for (const reply of replyList) {
          const stored = byId.get(replyDraftMessageId(reply.id));
          if (stored?.status === "draft") next[reply.id] = stored.body ?? "";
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
    const token = reloadGuard.current.begin();
    setLoading(true);
    setError(null);
    try {
      const [r, l, m, suppressions] = await Promise.all([
        listReplies(user.uid),
        listLeads(user.uid),
        listMessages(user.uid),
        listSuppressions(user.uid).catch(() => null),
      ]);
      if (!reloadGuard.current.isCurrent(token)) return;
      setReplies(r);
      setLeads(l);
      setMessages(m);
      setSuppressionLoadFailed(suppressions === null);
      if (suppressions) {
        setSuppressedEmails(suppressions.map((entry) => entry.email.trim().toLowerCase()));
      }
      applyStoredDrafts(r, m);
    } catch (err) {
      if (reloadGuard.current.isCurrent(token)) setError(errorMessage(err));
    } finally {
      if (reloadGuard.current.isCurrent(token)) setLoading(false);
    }
  }, [user.uid, applyStoredDrafts]);

  useEffect(() => {
    let active = true;
    Promise.all([
      listReplies(user.uid),
      listLeads(user.uid),
      listMessages(user.uid),
      listSuppressions(user.uid).catch(() => null),
    ]).then(
      ([r, l, m, suppressions]) => {
        if (!active) return;
        setReplies(r);
        setLeads(l);
        setMessages(m);
        setSuppressionLoadFailed(suppressions === null);
        if (suppressions) {
          setSuppressedEmails(suppressions.map((entry) => entry.email.trim().toLowerCase()));
        }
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
        // Context wins over a stale stored classification immediately, so an
        // automatic reply saved as "objection" never displays as one while
        // its suggestion regenerates below.
        const context = classifyReplyContext({
          subject: r.subject,
          body: r.body ?? r.snippet,
          classification: r.classification,
        });
        return {
          ...r,
          stored_classification: r.classification ?? null,
          context_kind: context?.kind ?? null,
          classification: context?.kind ?? r.classification,
          summary: context?.summary ?? r.summary,
          recommended_action: context?.recommendedAction ?? r.recommended_action,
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

  const maxPage = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, maxPage);
  // safePage clamps rendering and the pager when the list shrinks.
  const paged = useMemo(
    () => filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filtered, safePage],
  );
  // One action at a time across the whole pane: send/save/delete/stop must
  // never race each other on the same (or a different) reply.
  const actionBusy = busy !== null || sending !== null || draftBusy !== null || subjectBusy !== null;

  // The reading pane always shows a real reply, even before the first click.
  const activeReply = useMemo(
    () => paged.find((row) => row.id === activeId) ?? paged[0] ?? null,
    [paged, activeId],
  );

  const toggleHandled = async (reply: ReplyRow) => {
    if (actionBusy) return;
    setBusy(reply.id);
    setError(null);
    setNotice(null);
    try {
      await updateReplyHandled(user.uid, reply.id, !reply.handled);
      setNotice(reply.handled ? "Marked as needing a reply." : "Marked as handled.");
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
    if (actionBusy) return;
    const proceed = await confirmDialog({
      title: "Delete this reply?",
      message:
        "It will be removed from Conversations. The email stays in your Gmail inbox, and syncing will not bring it back. This cannot be undone.",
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
      setNotice("Reply deleted.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const suppressReply = async (reply: ReplyRow) => {
    if (actionBusy) return;
    const proceed = await confirmDialog({
      title: "Stop contact with this prospect?",
      message: "They will be added to the do-not-contact list and never emailed again.",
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
      setNotice(result.message || "Contact stopped. No further emails will be sent.");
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
    const stored = saveReplyDraft(user.uid, replyId, value);
    setDraftStatus((current) => ({ ...current, [replyId]: "saving" }));
    window.clearTimeout(savedTimers.current[replyId]);
    savedTimers.current[replyId] = window.setTimeout(() => {
      // Only claim "saved" when the browser write actually succeeded.
      setDraftStatus((current) => ({ ...current, [replyId]: stored ? "saved" : "failed" }));
    }, 450);
  };

  const changeSubject = (replyId: string, value: string) => {
    setSubjects((current) => ({ ...current, [replyId]: value }));
    try {
      window.localStorage.setItem(`os:reply-subject:${user.uid}:${replyId}`, value);
    } catch { /* browser storage unavailable; Save draft still persists server-side */ }
  };

  const saveDraft = async (reply: ReplyRow) => {
    if (actionBusy) return;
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
      setSavedDraftBody((current) => ({ ...current, [reply.id]: bodyText }));
      setDraftStatus((current) => ({ ...current, [reply.id]: "saved" }));
      setNotice(
        `Draft saved for ${reply.business ?? reply.from_email ?? "this reply"}.`,
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDraftBusy(null);
    }
  };

  const discardDraft = async (reply: ReplyRow) => {
    if (actionBusy) return;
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
      setSavedDraftBody((current) => {
        const next = { ...current };
        delete next[reply.id];
        return next;
      });
      setDraftStatus((current) => {
        const next = { ...current };
        delete next[reply.id];
        return next;
      });
      setNotice("Draft discarded.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDraftBusy(null);
    }
  };

  const suggestSubject = async (reply: ReplyRow) => {
    if (actionBusy) return;
    const bodyText = (drafts[reply.id] ?? reply.draft_reply ?? "").trim();
    if (!bodyText) {
      setError("Write your reply first, then suggest a subject.");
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
    if (actionBusy) return;
    if (suppressionLoadFailed) {
      setError("The do-not-contact list could not be loaded, so sending is paused. Refresh and try again.");
      return;
    }
    if (stoppedReplyIds.has(reply.id)) {
      setError("This prospect asked to stop contact, so this reply cannot be sent.");
      return;
    }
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

      // Gmail has confirmed the send. Bookkeeping failures from here must
      // never look like a failed send, or the user will send a duplicate.
      let bookkeepingError: string | null = null;
      try {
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
        // The saved draft has become the sent message; keeping it would leave
        // a stale copy in the inbox drafts.
        await deleteReplyDraftMessage(user.uid, reply.id);
      } catch (bookErr) {
        bookkeepingError = errorMessage(bookErr);
      }
      setSavedDraftAt((current) => {
        const next = { ...current };
        delete next[reply.id];
        return next;
      });
      setSavedDraftBody((current) => {
        const next = { ...current };
        delete next[reply.id];
        return next;
      });
      setNotice(
        bookkeepingError
          ? `Reply sent to ${to}. Do not send it again — updating the conversation record failed (${bookkeepingError}). Refresh to check its status.`
          : `Reply sent to ${to}.`,
      );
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

  /**
   * Backfill / regenerate the suggested reply. Replies synced before
   * suggestions were generated on sync have draft_reply = null; opening one
   * generates it automatically (AI with provider failover, deterministic
   * fallback server-side) and persists it on the reply row.
   */
  const generateSuggestion = useCallback(
    async (reply: ReplyRow, force = false) => {
      if (suggestionBusy) return;
      setSuggestionBusy(reply.id);
      setSuggestionError((current) => ({ ...current, [reply.id]: "" }));
      try {
        const res = await authedPost<{ suggestedReply: string; source: string; classification?: string; summary?: string | null; recommendedAction?: string | null }>(
          "/api/conversations/suggested-reply",
          { replyId: reply.id, force },
        );
        const text = (res.suggestedReply ?? "").trim();
        if (!text) throw new Error("No suggestion was returned. Try again.");
        setReplies((current) =>
          current.map((r) =>
            r.id === reply.id
              ? {
                  ...r,
                  draft_reply: text,
                  classification: res.classification ?? r.classification,
                  summary: res.summary ?? r.summary,
                  recommended_action: res.recommendedAction ?? r.recommended_action,
                }
              : r,
          ),
        );
        setDrafts((current) =>
          current[reply.id]?.trim() && !force
            ? current
            : { ...current, [reply.id]: text },
        );
        if (force) setNotice("Suggested reply regenerated — edit it before sending.");
      } catch (err) {
        setSuggestionError((current) => ({ ...current, [reply.id]: errorMessage(err) }));
      } finally {
        setSuggestionBusy(null);
      }
    },
    [suggestionBusy],
  );

  const copy = async (text: string) => {
    if (await copyTextToClipboard(text)) {
      setNotice("Suggested reply copied.");
    } else {
      setError("Copy failed. Select the text and copy it manually.");
    }
  };

  // Auto-generate a missing suggestion when a reply is opened — and
  // regenerate a stale pitch when the reply is really an out-of-office /
  // auto-reply / job application stored under another classification.
  useEffect(() => {
    const reply = activeReply;
    if (!reply) return;
    const staleContextPitch = replySuggestionNeedsContextRegeneration({
      subject: reply.subject,
      body: reply.body ?? reply.snippet,
      classification: reply.stored_classification,
      draftReply: reply.draft_reply,
    });
    if (reply.draft_reply?.trim() && !staleContextPitch) return;
    if (suggestionAttempted.current.has(reply.id)) return;
    suggestionAttempted.current.add(reply.id);
    void generateSuggestion(reply, staleContextPitch);
  }, [activeReply, generateSuggestion]);

  return (
    <main className="page">
      <WorkspaceHeader
        eyebrow="Outreach"
        title="Conversations"
        summary="Replies from prospects, ready to answer. Follow-ups stop as soon as someone replies."
      />

      <div className="stack">
        {error && <Banner tone="bad">{error}</Banner>}
        {notice && <Banner tone="ok">{notice}</Banner>}
        {suppressionLoadFailed && (
          <Banner tone="warn">
            <div className="row" style={{ justifyContent: "space-between", width: "100%", gap: 10, flexWrap: "wrap" }}>
              <span>
                The do-not-contact list could not be loaded, so sending replies is paused until it
                can be checked.
              </span>
              <button type="button" className="btn btn-sm" disabled={loading} onClick={() => void reload()}>
                {loading ? "Refreshing…" : "Refresh"}
              </button>
            </div>
          </Banner>
        )}

        <UnderlineTabs
          ariaLabel="Reply filters"
          value={filter}
          onChange={(next) => {
            setFilter(next);
            setPage(1);
          }}
          options={[
            { value: "all", label: "All", count: rows.length },
            { value: "needs_attention", label: "Needs a reply", count: rows.filter((r) => !r.handled).length },
            { value: "positive", label: "Positive", count: rows.filter((r) => POSITIVE_CLASSES.has(r.classification)).length },
            { value: "pricing", label: "Pricing", count: rows.filter((r) => r.classification === "pricing").length },
            { value: "objection", label: "Objections", count: rows.filter((r) => r.classification === "objection").length },
          ] as { value: typeof filter; label: string; count?: number }[]}
        />

        <Card tight>
          {loading && replies.length === 0 ? (
            <LoadingState label="Loading replies…" lines={3} />
          ) : paged.length === 0 ? (
            rows.length === 0 ? (
              <EmptyState
                title="No replies yet"
                actions={
                  <button type="button" className="btn btn-sm" onClick={() => void reload()}>
                    Refresh
                  </button>
                }
              >
                Replies are synced from Gmail automatically. Use Sync in the top bar to check now.
              </EmptyState>
            ) : (
              <EmptyState
                title="No replies in this view"
                actions={
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      setFilter("all");
                      setPage(1);
                    }}
                  >
                    Show all replies
                  </button>
                }
              >
                None of your {rows.length} {rows.length === 1 ? "reply matches" : "replies match"} this filter.
              </EmptyState>
            )
          ) : (
            <div className="inbox" data-view={mobileThread ? "thread" : "list"}>
              <div className="inbox-list" role="list">
                {paged.map((row) => (
                  <button
                    key={row.id}
                    type="button"
                    role="listitem"
                    className="inbox-thread"
                    data-active={activeReply?.id === row.id}
                    aria-current={activeReply?.id === row.id ? "true" : undefined}
                    onClick={() => {
                      setActiveId(row.id);
                      setMobileThread(true);
                    }}
                  >
                    <span className="inbox-thread-top">
                      <span className="inbox-thread-name">{displayNameFor(row)}</span>
                      <span className="inbox-thread-time">{fmtDate(row.received_at)}</span>
                    </span>
                    <span className="inbox-thread-sub">{decodeDisplayText(row.subject) || "(no subject)"}</span>
                    <span className="inbox-thread-snip">
                      {decodeDisplayText(row.summary ?? row.snippet).slice(0, 120) || "(no readable body)"}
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
                    <Pager page={safePage} pageSize={PAGE_SIZE} total={filtered.length} onPage={setPage} />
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
                        ← Back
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

                  {reply.summary && <p style={{ fontSize: 13 }}>{decodeDisplayText(reply.summary)}</p>}
                  <p className="quote" style={{ marginBottom: 10 }}>
                    {decodeDisplayText(stripTrackingPixels(reply.body ?? reply.snippet ?? "")) || "(no readable body)"}
                  </p>

                  {cleanNextStep(reply.recommended_action ?? "") ? (
                    <p className="tiny" style={{ marginBottom: 8 }}>
                      <strong>Next step:</strong> {cleanNextStep(reply.recommended_action ?? "")}
                    </p>
                  ) : null}

                  {(reply.classification === "out_of_office" ||
                    reply.classification === "auto_reply" ||
                    reply.classification === "job_application") && (
                    <Banner tone="warn">
                      {reply.classification === "job_application"
                        ? "This is a job application, not a buying reply. Thank them courteously — do not pitch."
                        : "This is an automated message, not a person replying. Wait for a human response — do not pitch into it."}
                    </Banner>
                  )}
                  <div style={{ marginBottom: 10 }}>
                    <div className="label" style={{ marginBottom: 4 }}>
                      Suggested reply
                    </div>
                    {reply.draft_reply ? (
                      <pre className="pre" style={{ background: "var(--surface)" }}>
                        {reply.draft_reply}
                      </pre>
                    ) : (
                      <p className="tiny" style={{ margin: 0 }}>
                        {suggestionBusy === reply.id
                          ? "Generating a suggested reply…"
                          : suggestionError[reply.id]
                            ? `Could not generate a suggestion: ${suggestionError[reply.id]}`
                            : "No suggestion yet for this reply."}
                      </p>
                    )}
                    <div className="row" style={{ marginTop: 6, gap: 6, flexWrap: "wrap" }}>
                      {reply.draft_reply && (
                        <button
                          className="btn btn-sm"
                          onClick={() => void copy(reply.draft_reply ?? "")}
                          type="button"
                        >
                          Copy reply
                        </button>
                      )}
                      <button
                        className="btn btn-sm btn-ghost"
                        onClick={() => void generateSuggestion(reply, Boolean(reply.draft_reply))}
                        disabled={suggestionBusy === reply.id}
                        type="button"
                      >
                        {suggestionBusy === reply.id
                          ? "Generating…"
                          : reply.draft_reply
                            ? "Regenerate suggestion"
                            : "Generate suggested reply"}
                      </button>
                    </div>
                  </div>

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
                              {decodeDisplayText(message.subject)}
                            </div>
                            <pre className="pre" style={{ background: "var(--surface)", fontSize: 12.4 }}>
                              {decodeDisplayText(stripTrackingPixels(message.body ?? ""))}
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
                        disabled={actionBusy}
                        onChange={(event) => changeSubject(reply.id, event.target.value)}
                        placeholder="Subject line"
                      />
                      <button
                        className="btn btn-sm btn-ghost"
                        onClick={() => void suggestSubject(reply)}
                        disabled={actionBusy}
                        type="button"
                        title="Suggest subject lines from your reply"
                      >
                        <Lightbulb size={12} aria-hidden="true" />
                        {subjectBusy === reply.id ? "Suggesting…" : "Suggest"}
                      </button>
                    </div>
                    {(subjectIdeas[reply.id]?.length ?? 0) > 0 && (
                      <div className="row refine-tones" style={{ marginBottom: 6 }}>
                        {subjectIdeas[reply.id].map((idea) => (
                          <button
                            key={idea}
                            className="btn btn-sm btn-ghost"
                            type="button"
                            disabled={actionBusy}
                            title="Use this subject"
                            onClick={() => changeSubject(reply.id, idea)}
                          >
                            {idea}
                          </button>
                        ))}
                      </div>
                    )}
                    <EmailBodyEditor
                      label="Your reply"
                      kind="reply"
                      minHeight={120}
                      value={drafts[reply.id] ?? reply.draft_reply ?? ""}
                      readOnly={actionBusy}
                      onChange={(value) => changeDraft(reply.id, value)}
                      placeholder="Write your answer…"
                    />
                    <div className="row reply-actions">
                      <button
                        className="btn btn-sm btn-primary"
                        onClick={() => void sendReply(reply)}
                        disabled={actionBusy || suppressionLoadFailed || stoppedReplyIds.has(reply.id)}
                        type="button"
                        title={suppressionLoadFailed ? "Sending is paused until the do-not-contact list loads" : stoppedReplyIds.has(reply.id) ? "This prospect asked to stop contact" : undefined}
                      >
                        {sending === reply.id ? "Sending…" : "Send reply"}
                      </button>
                      <button
                        className="btn btn-sm"
                        onClick={() => void saveDraft(reply)}
                        disabled={actionBusy}
                        type="button"
                        title="Save this draft to finish later"
                      >
                        <Save size={12} aria-hidden="true" />
                        {draftBusy === reply.id ? "Saving…" : "Save draft"}
                      </button>
                      {reply.draft_reply && (
                        <button
                          className="btn btn-sm btn-ghost"
                          onClick={() => changeDraft(reply.id, reply.draft_reply ?? "")}
                          disabled={actionBusy}
                          type="button"
                        >
                          Use suggested reply
                        </button>
                      )}
                      {(savedDraftAt[reply.id] || draftStatus[reply.id]) && (
                        <span
                          className="tiny reply-draft-note"
                          title={
                            savedDraftAt[reply.id]
                              ? `Saved ${new Date(savedDraftAt[reply.id]).toLocaleString()}`
                              : "Saved in this browser"
                          }
                        >
                          {draftStatus[reply.id] === "saving"
                            ? "Saving…"
                            : draftStatus[reply.id] === "failed"
                              ? "Not saved in this browser"
                              : savedDraftAt[reply.id] &&
                                  (drafts[reply.id] ?? reply.draft_reply ?? "").trim() !==
                                    (savedDraftBody[reply.id] ?? "").trim()
                                ? "Unsaved changes"
                                : savedDraftAt[reply.id]
                                  ? "Draft saved"
                                  : "Saved here"}
                        </span>
                      )}
                      {savedDraftAt[reply.id] && (
                        <button
                          className="btn btn-sm btn-ghost"
                          onClick={() => void discardDraft(reply)}
                          disabled={actionBusy}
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
                      disabled={actionBusy}
                      type="button"
                    >
                      {reply.handled ? "Mark as needing a reply" : "Mark handled"}
                    </button>
                    <button
                      className="btn btn-sm btn-danger"
                      onClick={() => void suppressReply(reply)}
                      disabled={actionBusy || stoppedReplyIds.has(reply.id)}
                      type="button"
                    >
                      {stoppedReplyIds.has(reply.id) ? "Stopped" : "Stop contact"}
                    </button>
                    <button
                      className="btn btn-sm btn-ghost"
                      onClick={() => void deleteReplyRecord(reply)}
                      disabled={actionBusy}
                      type="button"
                      title="Delete this reply"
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
            </div>
          )}
        </Card>
      </div>
    </main>
  );
}
