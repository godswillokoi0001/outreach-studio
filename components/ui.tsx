"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { AlertTriangle, Loader2, X } from "lucide-react";
import { CountUp } from "./motion/CountUp";

export function Card({
  id,
  title,
  sub,
  actions,
  children,
  tight,
  className,
}: {
  id?: string;
  title?: string;
  sub?: string;
  actions?: ReactNode;
  children?: ReactNode;
  tight?: boolean;
  className?: string;
}) {
  return (
    <section id={id} className={`card${tight ? " tight" : ""}${className ? ` ${className}` : ""}`}>
      {(title || actions) && (
        <header className="card-head" style={tight ? { padding: "16px 18px 0", marginBottom: 12 } : undefined}>
          <div>
            {title && <h2 className="card-title">{title}</h2>}
            {sub && <div className="card-sub">{sub}</div>}
          </div>
          {actions && <div className="row-end row">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function Stat({ label, value, note, accent }: { label: string; value: ReactNode; note?: string; accent?: boolean }) {
  return (
    <motion.div
      className={`stat${accent ? " accent" : ""}`}
      whileHover={{ y: -3 }}
      whileTap={{ scale: 0.995 }}
      transition={{ type: "spring", stiffness: 340, damping: 24 }}
    >
      <div className="stat-label">{label}</div>
      <div className="stat-value">{typeof value === "number" ? <CountUp value={value} /> : value}</div>
      {note && <div className="stat-note">{note}</div>}
    </motion.div>
  );
}

export function Badge({ tone, children }: { tone?: string; children: ReactNode }) {
  return (
    <span className="badge" data-tone={tone}>
      {children}
    </span>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="label">{label}</span>
      {children}
      {hint && <span className="hint">{hint}</span>}
    </label>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      {children}
    </div>
  );
}

export function Banner({ tone, children }: { tone?: string; children: ReactNode }) {
  return (
    <div className="banner" data-tone={tone} role="status">
      <div>{children}</div>
    </div>
  );
}

export function Modal({
  open,
  onClose,
  title,
  children,
  large,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  large?: boolean;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  // Callers usually pass an inline closure; keep the latest one without
  // re-running the focus setup on every parent render.
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });

  // Keyboard contract for every dialog in the app: Escape closes, Tab stays
  // inside, and focus returns to the control that opened it.
  useEffect(() => {
    if (!open) return undefined;
    restoreRef.current = document.activeElement as HTMLElement | null;
    const node = dialogRef.current;
    const selector =
      'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const focusables = () => Array.from(node?.querySelectorAll<HTMLElement>(selector) ?? []);
    (focusables()[0] ?? node)?.focus();

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) {
        event.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !node?.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = overflow;
      restoreRef.current?.focus?.();
    };
  }, [open]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="modal-backdrop"
          onClick={onClose}
          role="presentation"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18, ease: "easeOut" }}
        >
          <motion.div
            className={`modal${large ? " modal-lg" : ""}`}
            onClick={(event) => event.stopPropagation()}
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-label={title}
            tabIndex={-1}
            initial={{ opacity: 0, y: 18, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 12, scale: 0.98 }}
            transition={{ type: "spring", stiffness: 340, damping: 30 }}
          >
            <div className="row modal-head">
              <h2>{title}</h2>
              <div className="row-end">
                <button
                  className="btn btn-ghost btn-sm icon-only"
                  onClick={onClose}
                  type="button"
                  aria-label="Close dialog"
                  title="Close"
                >
                  <X size={15} aria-hidden="true" />
                </button>
              </div>
            </div>
            <div className="modal-body">
              {children}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

export function Pager({
  page,
  pageSize,
  total,
  onPage,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  // A pager over an empty list is noise ("0 of 0 · 1 / 1"). The empty state
  // already explains the view.
  if (total === 0) return null;
  return (
    <div className="pager">
      <span>
        {total === 0 ? "0" : `${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, total)}`} of {total}
      </span>
      <button className="btn btn-sm" disabled={page <= 1} onClick={() => onPage(page - 1)} type="button">
        Previous
      </button>
      <span className="num">
        {page} / {pages}
      </span>
      <button className="btn btn-sm" disabled={page >= pages} onClick={() => onPage(page + 1)} type="button">
        Next
      </button>
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  hint,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  label: string;
  hint?: string;
}) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span>
        <span className="label" style={{ display: "block" }}>{label}</span>
        {hint && <span className="hint">{hint}</span>}
      </span>
    </label>
  );
}

/**
 * The one empty pattern: say why this view is empty, then offer the next step.
 * Never a bare "Nothing here" that leaves the person with no move.
 */
export function EmptyState({
  title,
  children,
  icon,
  actions,
}: {
  title: string;
  children?: ReactNode;
  icon?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="state" role="status">
      {icon ? (
        <div className="state-icon" aria-hidden="true">
          {icon}
        </div>
      ) : null}
      <div className="state-title">{title}</div>
      {children ? <div className="state-body">{children}</div> : null}
      {actions ? <div className="state-actions">{actions}</div> : null}
    </div>
  );
}

/** The one loading pattern: a quiet label with the place it will fill. */
export function LoadingState({ label = "Loading…", lines = 0 }: { label?: string; lines?: number }) {
  return (
    <div className="state-load" role="status" aria-live="polite">
      <Loader2 size={14} className="spin" aria-hidden="true" />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div>{label}</div>
        {lines > 0 ? (
          <div className="stack" style={{ gap: 6, marginTop: 8 }}>
            {Array.from({ length: lines }).map((_, index) => (
              <div
                key={index}
                className="skeleton"
                style={{ height: 10, maxWidth: `${100 - index * 8}%` }}
                aria-hidden="true"
              />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The one error pattern: the reason in plain words, then one retry. Destructive
 * or repeated action stays out of the banner so a failure never becomes a wall.
 */
export function ErrorBanner({
  children,
  onRetry,
  retryLabel = "Retry",
  retrying,
}: {
  children: ReactNode;
  onRetry?: () => void;
  retryLabel?: string;
  retrying?: boolean;
}) {
  return (
    <div className="error-banner" role="alert">
      <AlertTriangle size={15} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
      <div className="error-banner-text">{children}</div>
      {onRetry ? (
        <div className="error-banner-actions">
          <button type="button" className="btn btn-sm" onClick={onRetry} disabled={retrying}>
            {retrying ? "Retrying…" : retryLabel}
          </button>
        </div>
      ) : null}
    </div>
  );
}
