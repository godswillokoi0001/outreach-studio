"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { nextNavigableIndex } from "@/lib/keyboard-navigation";

/**
 * Small accessible popover used by the header (notifications, overflow and
 * profile). One button, one panel, closes on outside click, Escape or select.
 */
export function Menu({
  trigger,
  label,
  align = "end",
  className,
  panelClassName,
  children,
}: {
  trigger: ReactNode;
  label: string;
  align?: "start" | "end";
  className?: string;
  panelClassName?: string;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return undefined;
    const items = () =>
      Array.from(
        panelRef.current?.querySelectorAll<HTMLElement>(
          '[role="menuitem"]:not([disabled]):not([aria-disabled="true"])',
        ) ?? [],
      );
    // Keyboard opening lands on the first action; arrows walk the list. Without
    // this the panel is reachable but not usable without a pointer.
    items()[0]?.focus({ preventScroll: true });

    const onDown = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (event.key === "Tab") {
        // Tab leaves the menu: close it instead of leaving an expanded
        // panel floating over the next focus stop.
        setOpen(false);
        return;
      }
      const list = items();
      const index = list.indexOf(document.activeElement as HTMLElement);
      const next = nextNavigableIndex(event.key, index, list.length, undefined, "vertical");
      if (next === null) return;
      event.preventDefault();
      list[next].focus();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  return (
    <div className={`menu-wrap${className ? ` ${className}` : ""}`} ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className="menu-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={label}
        title={label}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event: ReactKeyboardEvent<HTMLButtonElement>) => {
          if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {trigger}
      </button>
      {open ? (
        <div
          ref={panelRef}
          id={panelId}
          className={`menu-panel menu-panel-${align}${panelClassName ? ` ${panelClassName}` : ""}`}
          role="menu"
        >
          {children(() => setOpen(false))}
        </div>
      ) : null}
    </div>
  );
}

export function MenuItem({
  children,
  onClick,
  href,
  tone,
  hint,
  disabled,
}: {
  children: ReactNode;
  onClick?: () => void;
  href?: string;
  tone?: "danger";
  hint?: string;
  disabled?: boolean;
}) {
  if (href) {
    return (
      <Link
        className="menu-item"
        href={href}
        role="menuitem"
        aria-disabled={disabled || undefined}
        tabIndex={disabled ? -1 : undefined}
        onClick={(event) => {
          if (disabled) {
            event.preventDefault();
            return;
          }
          onClick?.();
        }}
      >
        {children}
        {hint ? <em>{hint}</em> : null}
      </Link>
    );
  }
  return (
    <button type="button" className="menu-item" role="menuitem" data-tone={tone} disabled={disabled} onClick={onClick}>
      {children}
      {hint ? <em>{hint}</em> : null}
    </button>
  );
}

export function MenuSeparator() {
  return <div className="menu-sep" role="separator" />;
}

export function MenuSection({ label }: { label: string }) {
  return (
    <>
      <div className="action-menu-sep" role="separator" />
      <div className="menu-section-label" role="presentation">{label}</div>
    </>
  );
}
