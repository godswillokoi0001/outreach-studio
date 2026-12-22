"use client";

import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { nextNavigableIndex } from "@/lib/keyboard-navigation";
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
  /** Section heading rendered above the first item of each group. */
  section?: string;
  /** Quiet right-aligned context, e.g. a count. */
  hint?: string;
  icon?: ReactNode;
}

function MenuItems({ items, close }: { items: ActionMenuItem[]; close: () => void }) {
  const headings = items.map((item, index) => {
    if (!item.section) return null;
    const previous = items.slice(0, index).reverse().find((entry) => entry.section);
    return previous?.section === item.section ? null : item.section;
  });
  return (
    <>
      {items.map((item, index) => {
        const heading = headings[index];
        return (
          <div key={`${item.label}-${index}`}>
            {heading ? (
              <>
                {index > 0 ? <div className="action-menu-sep" role="separator" /> : null}
                <div className="menu-section-label" role="presentation">{heading}</div>
              </>
            ) : null}
            <button
              type="button"
              role="menuitem"
              className="action-menu-item"
              data-tone={item.tone}
              disabled={item.disabled}
              title={item.title}
              onClick={() => { close(); item.onSelect(); }}
            >
              {item.icon}
              <span>{item.label}</span>
              {item.hint ? <span className="menu-hint">{item.hint}</span> : null}
            </button>
          </div>
        );
      })}
    </>
  );
}

/**
 * Menu behaviour shared by the split button and the More menu: opening
 * moves focus to the first enabled item, arrows/Home/End walk the list
 * (skipping disabled items), Escape closes and returns focus to the
 * trigger, and Tab/outside-click close without trapping the user.
 */
function useMenuKeyboard(open: boolean, setOpen: (open: boolean) => void) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const close = useCallback(() => setOpen(false), [setOpen]);

  useEffect(() => {
    if (!open) return undefined;
    const items = () =>
      Array.from(
        wrapRef.current?.querySelectorAll<HTMLElement>(
          '[role="menuitem"]:not([disabled]):not([aria-disabled="true"])',
        ) ?? [],
      );
    items()[0]?.focus({ preventScroll: true });
    const onDown = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
        triggerRef.current?.focus();
        return;
      }
      if (event.key === "Tab") {
        close();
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
  }, [open, close]);

  const triggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !open) {
      event.preventDefault();
      setOpen(true);
    }
  };

  return { wrapRef, triggerRef, triggerKeyDown };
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
  const { wrapRef, triggerRef, triggerKeyDown } = useMenuKeyboard(open, setOpen);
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
            ref={triggerRef}
            type="button"
            className={`${cls} action-split-caret`}
            onKeyDown={triggerKeyDown}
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
              <MenuItems items={usableOptions} close={() => setOpen(false)} />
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
  const { wrapRef, triggerRef, triggerKeyDown } = useMenuKeyboard(open, setOpen);
  const menuId = useId();
  const usable = items.filter(Boolean);
  if (usable.length === 0) return null;
  return (
    <div className="action-more action-layer" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        onKeyDown={triggerKeyDown}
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
          <MenuItems items={usable} close={() => setOpen(false)} />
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
