"use client";

import { useEffect, useRef, type RefObject } from "react";

/** Open dialogs, innermost last. Only the top one answers Escape/Tab. */
const dialogStack: symbol[] = [];

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/**
 * The one keyboard contract for every dialog, drawer and sheet:
 * initial focus lands inside, Tab stays inside, Escape closes, focus
 * returns to the control that opened it, and the page behind stops
 * scrolling.
 *
 * Escape is heard in the bubble phase on purpose: a nested menu or modal
 * (which listens in the capture phase and stops propagation) gets first
 * refusal, so one Escape closes only the innermost layer.
 *
 * `closeDisabled` is for work already in flight (a send, a Gatekeeper
 * fix): Escape must not tear the dialog down mid-operation.
 */
export function useDialogFocus({
  open,
  onClose,
  panelRef,
  closeDisabled = false,
}: {
  open: boolean;
  onClose: () => void;
  panelRef: RefObject<HTMLElement | null>;
  closeDisabled?: boolean;
}) {
  const closeRef = useRef(onClose);
  const disabledRef = useRef(closeDisabled);
  useEffect(() => {
    closeRef.current = onClose;
    disabledRef.current = closeDisabled;
  });

  useEffect(() => {
    if (!open) return undefined;
    const token = Symbol("dialog");
    dialogStack.push(token);
    const restore = document.activeElement as HTMLElement | null;
    const node = panelRef.current;
    const focusables = () =>
      Array.from(node?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []).filter(
        (el) => el.offsetParent !== null || el === document.activeElement,
      );
    // Land on the panel itself when it is focusable so a screen reader
    // announces the dialog label first; Tab then walks its controls.
    if (node && node.tabIndex >= -1 && node.hasAttribute("tabindex")) node.focus();
    else (focusables()[0] ?? node)?.focus();

    const onKey = (event: KeyboardEvent) => {
      if (dialogStack[dialogStack.length - 1] !== token) return;
      if (event.key === "Escape") {
        if (event.defaultPrevented || disabledRef.current) return;
        event.preventDefault();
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
      if (event.shiftKey && (active === first || active === node || !node?.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      const index = dialogStack.indexOf(token);
      if (index >= 0) dialogStack.splice(index, 1);
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      restore?.focus?.();
    };
    // panelRef identity is stable; re-running on open only is the contract.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
}
