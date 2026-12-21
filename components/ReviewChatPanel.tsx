"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Loader2, Send, ShieldCheck } from "lucide-react";
import { authedPost, errorMessage } from "@/lib/client";
import { REVIEW_CHAT_QUICK_PROMPTS } from "@/lib/review-chat";

interface ChatTurn {
  role: "user" | "assistant";
  text: string;
  proposed?: { subject: string; body: string } | null;
}

/**
 * Grounded chat for one email. It shows exactly what the backend proved and
 * offers edits as a preview card — never auto-applies or auto-approves.
 */
export function ReviewChatPanel({
  emailId,
  subject,
  body,
  onApplyDraft,
}: {
  emailId: string;
  subject: string;
  body: string;
  onApplyDraft: (subject: string, body: string) => void;
}) {
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: "smooth" });
  }, [turns, busy]);

  const ask = async (question: string) => {
    const text = question.trim();
    if (!text || busy) return;
    setInput("");
    setError(null);
    setTurns((prev) => [...prev, { role: "user", text }]);
    setBusy(true);
    try {
      const res = await authedPost<{
        answer: string;
        proposed_draft?: { subject: string; body: string } | null;
      }>(`/api/emails/${emailId}/review-chat`, { message: text });
      setTurns((prev) => [
        ...prev,
        { role: "assistant", text: res.answer, proposed: res.proposed_draft ?? null },
      ]);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack" style={{ gap: 10, minHeight: 0 }}>
      <div className="row" style={{ gap: 6, alignItems: "center" }}>
        <ShieldCheck size={14} aria-hidden="true" />
        <span className="tiny muted">
          Answers cite the stored research proof for this email only. Nothing is sent or approved here.
        </span>
      </div>

      <div
        ref={listRef}
        aria-live="polite"
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 8,
          maxHeight: 340,
          overflowY: "auto",
          padding: "4px 2px",
        }}
      >
        {turns.length === 0 && (
          <div className="tiny muted" style={{ padding: "10px 2px" }}>
            Ask how a fact was verified, or ask for a cleaner draft. Example: “How did you know this
            contact is the decision-maker?”
          </div>
        )}
        {turns.map((turn, index) => (
          <div
            key={`${turn.role}-${index}`}
            style={{
              alignSelf: turn.role === "user" ? "flex-end" : "flex-start",
              maxWidth: "92%",
              background: turn.role === "user" ? "var(--accent-soft, rgba(15,118,110,0.1))" : "var(--surface-2, #f7f8f8)",
              border: "1px solid var(--line)",
              borderRadius: 10,
              padding: "8px 10px",
            }}
          >
            <div className="tiny" style={{ whiteSpace: "pre-wrap" }}>
              {turn.text}
            </div>
            {turn.proposed && (
              <div
                style={{
                  marginTop: 8,
                  border: "1px solid var(--line)",
                  borderRadius: 8,
                  padding: 8,
                  background: "var(--surface)",
                }}
              >
                <div className="tiny strong">{turn.proposed.subject || subject}</div>
                <div className="tiny" style={{ whiteSpace: "pre-wrap", marginTop: 4, maxHeight: 160, overflowY: "auto" }}>
                  {turn.proposed.body}
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  style={{ marginTop: 8 }}
                  onClick={() => onApplyDraft(turn.proposed?.subject || subject, turn.proposed?.body || body)}
                >
                  <Check size={12} aria-hidden="true" />
                  Apply to Draft
                </button>
              </div>
            )}
          </div>
        ))}
        {busy && (
          <div className="tiny muted row" style={{ gap: 6 }}>
            <Loader2 size={12} className="spin" aria-hidden="true" />
            Checking the stored proof…
          </div>
        )}
      </div>

      {error && (
        <div className="tiny" style={{ color: "var(--bad, #b42318)" }} role="alert">
          {error}
        </div>
      )}

      <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
        {REVIEW_CHAT_QUICK_PROMPTS.map((prompt) => (
          <button
            key={prompt}
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={busy}
            onClick={() => void ask(prompt)}
          >
            {prompt}
          </button>
        ))}
      </div>

      <div className="row" style={{ gap: 6, alignItems: "flex-end" }}>
        <textarea
          className="input"
          style={{ minHeight: 44, resize: "vertical", flex: 1, fontSize: 16 }}
          placeholder="Ask about this email's proof or ask for an edit…"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void ask(input);
            }
          }}
        />
        <button
          type="button"
          className="btn btn-sm btn-primary btn-icon"
          disabled={busy || !input.trim()}
          onClick={() => void ask(input)}
          aria-label="Send question"
        >
          <Send size={13} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
