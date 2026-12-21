"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Loader2 } from "lucide-react";

/**
 * The app-wide "Rule of 3" toolbar: one primary action (optionally a split
 * button), one secondary action, and one quiet More menu. Everything else
 * belongs inside the More menu so no bar turns into a button pile.
 */

export interface ActionMenuItem {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  title?: string;
  tone?: "danger";
}

function useDismiss(open: boolean, close: () => void) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, close]);
  return wrapRef;
}

export function ActionSplitButton({
  label,
  onClick,
  options,
  disabled,
  busy,
  icon,
  title,
  variant = "primary",
}: {
  label: ReactNode;
  onClick: () => void;
  options: ActionMenuItem[];
  disabled?: boolean;
  busy?: boolean;
  icon?: ReactNode;
  title?: string;
  variant?: "primary" | "default";
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useDismiss(open, () => setOpen(false));
  const menuId = useId();
  const cls = variant === "primary" ? "btn btn-sm btn-primary" : "btn btn-sm";
  const usableOptions = options.filter(Boolean);

  return (
    <div className="action-split action-layer" ref={wrapRef}>
      <button
        type="button"
        className={`${cls} action-split-main`}
        onClick={onClick}
        disabled={disabled || busy}
        title={title}
      >
        {busy ? <Loader2 size={13} className="spin" aria-hidden="true" /> : icon}
        {label}
      </button>
      {usableOptions.length > 0 && (
        <>
          <button
            type="button"
            className={`${cls} action-split-caret`}
            aria-label={`${typeof label === "string" ? label : "Primary action"} options`}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            onClick={() => setOpen((value) => !value)}
            disabled={disabled || busy}
          >
            <ChevronDown size={13} aria-hidden="true" />
          </button>
          {open && (
            <div className="action-menu" role="menu" id={menuId}>
              {usableOptions.map((option) => (
                <button
                  key={option.label}
                  type="button"
                  role="menuitem"
                  className="action-menu-item"
                  data-tone={option.tone}
                  disabled={option.disabled}
                  title={option.title}
                  onClick={() => {
                    setOpen(false);
                    option.onSelect();
                  }}
                >
                  {option.label}
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function MoreActionsMenu({
  items,
  label = "⋯",
}: {
  items: ActionMenuItem[];
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useDismiss(open, () => setOpen(false));
  const menuId = useId();
  const usable = items.filter(Boolean);
  if (usable.length === 0) return null;
  return (
    <div className="action-more action-layer" ref={wrapRef}>
      <button
        type="button"
        className={`btn btn-sm btn-ghost action-more-trigger${label === "⋯" ? " action-more-icon" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label === "⋯" ? "More actions" : label}
        title={label === "⋯" ? "More actions" : label}
        onClick={() => setOpen((value) => !value)}
      >
        {label}
        {label === "⋯" ? null : <ChevronDown size={13} aria-hidden="true" />}
      </button>
      {open && (
        <div className="action-menu" role="menu" id={menuId}>
          {usable.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              className="action-menu-item"
              data-tone={item.tone}
              disabled={item.disabled}
              title={item.title}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function PageActionBar({
  primary,
  secondary,
  more,
  children,
}: {
  primary?: ReactNode;
  secondary?: ReactNode;
  more?: ActionMenuItem[];
  children?: ReactNode;
}) {
  return (
    <div className="page-actions" role="group" aria-label="Page actions">
      {primary}
      {secondary}
      {more && more.length > 0 && <MoreActionsMenu items={more} />}
      {children}
    </div>
  );
}
