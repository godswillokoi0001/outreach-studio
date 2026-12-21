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
 * Questions about one email, answered from its saved research. Suggested
 * edits are previewed first — never applied, approved or sent automatically.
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
    <div className="stack" style={{ gap: 12, minHeight: 0 }}>
      <div className="row" style={{ gap: 7, alignItems: "flex-start" }}>
        <ShieldCheck
          size={15}
          aria-hidden="true"
          style={{ color: "var(--accent-ink)", flex: "0 0 auto", marginTop: 1 }}
        />
        <span className="tiny muted" style={{ lineHeight: 1.55 }}>
          Answers come from the research saved for this email. Nothing here sends or approves
          anything.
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
          padding: "2px",
        }}
      >
        {turns.length === 0 && (
          <div
            className="tiny muted"
            style={{
              padding: "14px",
              borderRadius: "var(--radius)",
              border: "1px dashed var(--line-strong)",
              lineHeight: 1.6,
            }}
          >
            Ask how something was verified, or ask for a cleaner draft. For example:
            &ldquo;How do we know this is the right contact?&rdquo;
          </div>
        )}
        {turns.map((turn, index) => (
          <div
            key={`${turn.role}-${index}`}
            style={{
              alignSelf: turn.role === "user" ? "flex-end" : "flex-start",
              maxWidth: "92%",
              background: turn.role === "user" ? "var(--accent-soft)" : "var(--surface-2)",
              border: `1px solid ${turn.role === "user" ? "transparent" : "var(--line-soft)"}`,
              borderRadius: "var(--radius-lg)",
              padding: "10px 12px",
            }}
          >
            <div style={{ whiteSpace: "pre-wrap", fontSize: 13.5, lineHeight: 1.6 }}>
              {turn.text}
            </div>
            {turn.proposed && (
              <div
                style={{
                  marginTop: 10,
                  border: "1px solid var(--line)",
                  borderRadius: "var(--radius)",
                  padding: 12,
                  background: "var(--surface)",
                }}
              >
                <div className="tiny strong muted" style={{ marginBottom: 6 }}>
                  Suggested draft
                </div>
                <div className="strong" style={{ fontSize: 13.5 }}>
                  {turn.proposed.subject || subject}
                </div>
                <div
                  style={{
                    whiteSpace: "pre-wrap",
                    marginTop: 6,
                    maxHeight: 180,
                    overflowY: "auto",
                    fontSize: 13.5,
                    lineHeight: 1.65,
                  }}
                >
                  {turn.proposed.body}
                </div>
                <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 10 }}>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => onApplyDraft(turn.proposed?.subject || subject, turn.proposed?.body || body)}
                  >
                    <Check size={12} aria-hidden="true" />
                    Use this draft
                  </button>
                  <span className="tiny muted">Nothing changes until you use it.</span>
                </div>
              </div>
            )}
          </div>
        ))}
        {busy && (
          <div className="tiny muted row" style={{ gap: 6, alignItems: "center" }} role="status">
            <Loader2 size={12} className="spin" aria-hidden="true" />
            Looking through the research…
          </div>
        )}
      </div>

      {error && (
        <div className="banner" data-tone="bad" role="alert">
          <div>{error}</div>
        </div>
      )}

      <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
        {REVIEW_CHAT_QUICK_PROMPTS.map((prompt) => (
          <button
            key={prompt}
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={() => void ask(prompt)}
          >
            {prompt}
          </button>
        ))}
      </div>

      <div className="stack" style={{ gap: 6 }}>
        <div className="row" style={{ gap: 8, alignItems: "stretch" }}>
          <textarea
            className="textarea"
            style={{ minHeight: 44, flex: 1, fontSize: 16 }}
            placeholder="Ask about this email, or ask for an edit…"
            aria-label="Ask about this email"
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
            className="btn btn-primary"
            style={{ alignSelf: "flex-end" }}
            disabled={busy || !input.trim()}
            onClick={() => void ask(input)}
          >
            <Send size={13} aria-hidden="true" />
            Ask
          </button>
        </div>
        <span className="tiny muted">Enter to ask · Shift+Enter for a new line</span>
      </div>
    </div>
  );
}
