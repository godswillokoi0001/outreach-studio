"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import Link from "next/link";
import { AnimatePresence, motion } from "framer-motion";
import { AlertTriangle, CheckCircle2, Info, RefreshCw, Settings, X } from "lucide-react";
import { formatRetryAfter, type AiProviderNotice } from "@/lib/ai-provider-notice";

export type FeedbackTone = "ok" | "bad" | "info";

export interface ToastInput {
  tone?: FeedbackTone;
  title: string;
  message?: string;
  /** Optional direct action, e.g. "Open Campaign →". */
  href?: string;
  hrefLabel?: string;
}

interface Toast extends ToastInput {
  id: number;
  tone: FeedbackTone;
}

export interface ConfirmInput {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: FeedbackTone;
}

interface ConfirmRequest extends ConfirmInput {
  id: number;
  resolve: (value: boolean) => void;
}

const ToastContext = createContext<{ push: (toast: ToastInput) => void }>({ push: () => {} });
const ConfirmContext = createContext<{ confirm: (input: ConfirmInput) => Promise<boolean> }>({
  confirm: async () => false,
});

const TOAST_EVENT = "os:toast";
const AI_BLOCK_EVENT = "os:ai-provider-blocked";
const AI_DISMISS_KEY = "os:ai-block-dismissed";

export interface AiBlockPopupInput {
  notice: AiProviderNotice;
  /** Re-run the exact step that failed. Resolves when it succeeds. */
  retry?: () => Promise<void>;
}

/**
 * The one unmissable popup for AI billing/quota/cooling blocks. Any module
 * (client fetch layer, batch loops, agent) fires this; the provider renders
 * it once, deduped, with provider rows, the human fix, Retry and Dismiss.
 */
export function showAiProviderBlocked(input: AiBlockPopupInput): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<AiBlockPopupInput>(AI_BLOCK_EVENT, { detail: input }));
}
const TOAST_TTL = 6500;

/**
 * Imperative confirm, usable from event handlers and plain modules without a
 * hook. The mounted provider registers the real implementation.
 */
let confirmHandler: ((input: ConfirmInput) => Promise<boolean>) | null = null;

export function confirmDialog(input: ConfirmInput): Promise<boolean> {
  if (confirmHandler) return confirmHandler(input);
  if (typeof window === "undefined") return Promise.resolve(false);
  return Promise.resolve(window.confirm(input.message ?? input.title));
}

/**
 * Fire a toast from anywhere, including plain modules outside React.
 * The provider listens for this event, so `lib/client.ts` can surface every
 * failed request without importing UI code.
 */
export function toast(input: ToastInput): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<ToastInput>(TOAST_EVENT, { detail: input }));
}

export function useToast() {
  const { push } = useContext(ToastContext);
  return useMemo(
    () => ({
      toast: push,
      success: (title: string, message?: string, action?: { href: string; label?: string }) =>
        push({ tone: "ok", title, message, href: action?.href, hrefLabel: action?.label }),
      error: (title: string, message?: string) => push({ tone: "bad", title, message }),
      info: (title: string, message?: string) => push({ tone: "info", title, message }),
    }),
    [push],
  );
}

export function useConfirm() {
  return useContext(ConfirmContext).confirm;
}

export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [request, setRequest] = useState<ConfirmRequest | null>(null);
  const [aiBlock, setAiBlock] = useState<AiBlockPopupInput | null>(null);
  const [aiRetrying, setAiRetrying] = useState(false);
  const [aiRetryError, setAiRetryError] = useState<string | null>(null);
  const seq = useRef(0);

  const dismiss = useCallback((id: number) => {
    setToasts((current) => current.filter((item) => item.id !== id));
  }, []);

  const dismissAll = useCallback(() => {
    setToasts([]);
  }, []);

  const push = useCallback(
    (input: ToastInput) => {
      seq.current += 1;
      const id = seq.current;
      const next: Toast = { ...input, id, tone: input.tone ?? "info" };
      setToasts((current) => [...current.slice(-3), next]);
      window.setTimeout(() => dismiss(id), TOAST_TTL);
    },
    [dismiss],
  );

  useEffect(() => {
    const onToast = (event: Event) => {
      const detail = (event as CustomEvent<ToastInput>).detail;
      if (detail && typeof detail.title === "string") push(detail);
    };
    window.addEventListener(TOAST_EVENT, onToast);
    return () => window.removeEventListener(TOAST_EVENT, onToast);
  }, [push]);

  useEffect(() => {
    const onAiBlock = (event: Event) => {
      const detail = (event as CustomEvent<AiBlockPopupInput>).detail;
      if (!detail?.notice) return;
      // A batch loop can hit the same wall 50 times: show it once. After a
      // deliberate dismiss, stay quiet for 30 minutes for the same wall.
      try {
        const raw = window.sessionStorage.getItem(AI_DISMISS_KEY);
        if (raw) {
          const dismissed = JSON.parse(raw) as { fingerprint: string; at: number };
          if (
            dismissed.fingerprint === detail.notice.fingerprint &&
            Date.now() - dismissed.at < 30 * 60_000
          ) {
            return;
          }
        }
      } catch {
        /* storage unavailable: still show the popup */
      }
      setAiBlock((current) =>
        current?.notice.fingerprint === detail.notice.fingerprint ? current : detail,
      );
      setAiRetryError(null);
    };
    window.addEventListener(AI_BLOCK_EVENT, onAiBlock);
    return () => window.removeEventListener(AI_BLOCK_EVENT, onAiBlock);
  }, []);

  const dismissAiBlock = useCallback(() => {
    setAiBlock((current) => {
      if (current) {
        try {
          window.sessionStorage.setItem(
            AI_DISMISS_KEY,
            JSON.stringify({ fingerprint: current.notice.fingerprint, at: Date.now() }),
          );
        } catch {
          /* ignore */
        }
      }
      return null;
    });
    setAiRetrying(false);
    setAiRetryError(null);
  }, []);

  const retryAiBlock = useCallback(async () => {
    if (!aiBlock || aiRetrying) return;
    if (!aiBlock.retry) {
      window.location.reload();
      return;
    }
    setAiRetrying(true);
    setAiRetryError(null);
    try {
      await aiBlock.retry();
      setAiBlock(null);
      push({ tone: "ok", title: "AI step retried", message: "It went through this time." });
    } catch (err) {
      setAiRetryError(
        err instanceof Error
          ? err.message
          : "Still blocked. Fix the provider issue above, then retry.",
      );
    } finally {
      setAiRetrying(false);
    }
  }, [aiBlock, aiRetrying, push]);

  const confirmQueue = useRef<ConfirmRequest[]>([]);
  const confirm = useCallback(
    (input: ConfirmInput) =>
      new Promise<boolean>((resolve) => {
        seq.current += 1;
        const next = { ...input, id: seq.current, resolve };
        setRequest((current) => {
          if (current) {
            confirmQueue.current.push(next);
            return current;
          }
          return next;
        });
      }),
    [],
  );

  const settle = useCallback(
    (value: boolean) => {
      setRequest((current) => {
        current?.resolve(value);
        return confirmQueue.current.shift() ?? null;
      });
    },
    [],
  );

  useEffect(() => {
    confirmHandler = confirm;
    return () => {
      if (confirmHandler === confirm) confirmHandler = null;
    };
  }, [confirm]);

  useEffect(() => {
    if (!request) return undefined;
    const onKey = (event: KeyboardEvent) => {
      // Capture + stop: a confirm is the innermost layer, so Escape must
      // answer it — not close the drawer or menu underneath it.
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        settle(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [request, settle]);

  return (
    <ToastContext.Provider value={{ push }}>
      <ConfirmContext.Provider value={{ confirm }}>
        {children}

        <div
          className="toast-stack"
          data-active={toasts.length > 0 ? "true" : "false"}
          role="status"
          aria-live="polite"
        >
          <div className="toast-backdrop" aria-hidden="true" onClick={dismissAll} />
          <AnimatePresence initial={false}>
            {toasts.map((item) => {
              const Icon =
                item.tone === "ok" ? CheckCircle2 : item.tone === "bad" ? AlertTriangle : Info;
              return (
                <motion.div
                  key={item.id}
                  className="toast"
                  data-tone={item.tone}
                  initial={{ opacity: 0, y: 18, scale: 0.92 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 10, scale: 0.96 }}
                  transition={{ type: "spring", stiffness: 330, damping: 26 }}
                >
                  <span className="toast-icon" aria-hidden="true">
                    <Icon size={16} />
                  </span>
                  <div className="toast-body">
                    <strong>{item.title}</strong>
                    {item.message ? <span>{item.message}</span> : null}
                    {item.href ? (
                      <Link
                        href={item.href}
                        style={{ fontWeight: 600, textDecoration: "underline", color: "inherit" }}
                      >
                        {item.hrefLabel ?? "Open →"}
                      </Link>
                    ) : null}
                  </div>
                  <button type="button" aria-label="Dismiss" onClick={() => dismiss(item.id)}>
                    <X size={13} />
                  </button>
                </motion.div>
              );
            })}
          </AnimatePresence>
        </div>

        <AnimatePresence>
          {request && (
            <motion.div
              className="modal-backdrop confirm-backdrop"
              role="presentation"
              onClick={() => settle(false)}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15 }}
            >
              <motion.div
                className="modal confirm-modal"
                role="alertdialog"
                aria-modal="true"
                aria-label={request.title} aria-describedby={request.message ? "confirm-message" : undefined}
                onClick={(event) => event.stopPropagation()}
                initial={{ opacity: 0, y: 16, scale: 0.97 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 10, scale: 0.98 }}
                transition={{ type: "spring", stiffness: 360, damping: 30 }}
              >
                <div className="confirm-head">
                  <span className="confirm-icon" data-tone={request.tone ?? "info"} aria-hidden="true">
                    {request.tone === "ok" ? (
                      <CheckCircle2 size={18} />
                    ) : request.tone === "info" ? (
                      <Info size={18} />
                    ) : (
                      <AlertTriangle size={18} />
                    )}
                  </span>
                  <h2>{request.title}</h2>
                </div>
                {request.message ? <p className="confirm-message" id="confirm-message">{request.message}</p> : null}
                <div className="confirm-actions">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => settle(false)}
                    autoFocus={request.tone === "bad"}
                  >
                    {request.cancelLabel ?? "Cancel"}
                  </button>
                  <button
                    type="button"
                    className={`btn ${request.tone === "bad" ? "btn-danger" : "btn-primary"}`}
                    onClick={() => settle(true)}
                    autoFocus={request.tone !== "bad"}
                  >
                    {request.confirmLabel ?? "Confirm"}
                  </button>
                </div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {aiBlock && (
            <motion.div
              className="modal-backdrop confirm-backdrop ai-block-backdrop"
              role="presentation"
              onClick={dismissAiBlock}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15 }}
            >
              <motion.div
                className="modal confirm-modal ai-block-modal"
                role="alertdialog"
                aria-modal="true"
                aria-label={aiBlock.notice.title}
                aria-describedby="ai-block-summary"
                onClick={(event) => event.stopPropagation()}
                initial={{ opacity: 0, y: 16, scale: 0.97 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 10, scale: 0.98 }}
                transition={{ type: "spring", stiffness: 360, damping: 30 }}
              >
                <div className="confirm-head">
                  <span className="confirm-icon" data-tone="bad" aria-hidden="true">
                    <AlertTriangle size={18} />
                  </span>
                  <h2>{aiBlock.notice.title}</h2>
                  <button
                    type="button"
                    className="ai-block-close"
                    aria-label="Dismiss"
                    onClick={dismissAiBlock}
                  >
                    <X size={15} />
                  </button>
                </div>
                <p className="confirm-message" id="ai-block-summary">
                  {aiBlock.notice.summary}
                </p>
                {aiBlock.notice.providers.length > 0 && (
                  <ul className="ai-block-providers">
                    {aiBlock.notice.providers.map((row) => (
                      <li key={`${row.provider}-${row.state}`}>
                        <strong>{row.provider}</strong>
                        <span>{row.state}</span>
                        <small>{row.action}</small>
                      </li>
                    ))}
                  </ul>
                )}
                <p className="confirm-message">
                  <strong>What to do:</strong> {aiBlock.notice.action}
                  {formatRetryAfter(aiBlock.notice.retryAfterMs)
                    ? ` Soonest automatic recovery: ${formatRetryAfter(aiBlock.notice.retryAfterMs)}.`
                    : ""}
                </p>
                {aiRetryError && (
                  <p className="confirm-message ai-block-retry-error" role="alert">
                    Still blocked: {aiRetryError}
                  </p>
                )}
                <div className="confirm-actions ai-block-actions">
                  <Link href="/admin" className="btn" onClick={dismissAiBlock}>
                    <Settings size={14} /> Admin → Providers
                  </Link>
                  <button type="button" className="btn" onClick={dismissAiBlock}>
                    Dismiss
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void retryAiBlock()}
                    disabled={aiRetrying}
                    autoFocus
                  >
                    <RefreshCw size={14} className={aiRetrying ? "spin" : undefined} />
                    {aiRetrying ? "Retrying…" : "Retry now"}
                  </button>
                </div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>
      </ConfirmContext.Provider>
    </ToastContext.Provider>
  );
}
