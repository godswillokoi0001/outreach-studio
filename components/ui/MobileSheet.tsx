"use client";

import { useRef, type ReactNode } from "react";
import { useDialogFocus } from "./useDialogFocus";
import { ArrowLeft, X } from "lucide-react";

/**
 * Full-height native sheet. On a phone it covers the screen (with a sticky
 * header); on a wide screen it stays a comfortable centred dialog.
 */
export function MobileSheet({
  open,
  onClose,
  title,
  children,
  footer,
  backLabel,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  backLabel?: string;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus({ open, onClose, panelRef });

  if (!open) return null;

  return (
    <div className="m-sheet-backdrop" role="presentation" onClick={onClose}>
      <div
        ref={panelRef}
        tabIndex={-1}
        className="m-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="m-sheet-head">
          <button type="button" className="m-back" onClick={onClose} aria-label={backLabel ?? "Back"}>
            <ArrowLeft size={20} />
          </button>
          <span className="m-sheet-title">{title}</span>
          <button
            type="button"
            className="m-icon-btn btn-icon"
            style={{ marginLeft: "auto" }}
            onClick={onClose}
            aria-label="Close"
          >
            <X size={20} />
          </button>
        </div>
        <div className="m-sheet-body">{children}</div>
        {footer}
      </div>
    </div>
  );
}
