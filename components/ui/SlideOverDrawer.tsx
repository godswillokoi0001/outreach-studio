"use client";

import { useRef, type ReactNode } from "react";
import { useDialogFocus } from "./useDialogFocus";
import { AnimatePresence, motion } from "framer-motion";
import { X } from "lucide-react";

/**
 * The universal detail container: email preview, lead research, studio, and
 * follow-up preview. Sticky 56px header, calm reading column, sticky footer.
 *
 * Escape closes, Tab stays inside, focus returns to the trigger, and the page
 * behind stops scrolling.
 */
export function SlideOverDrawer({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  width = 680,
  label,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  /** Reading column width in pixels (max 860). */
  width?: number;
  label?: string;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus({ open, onClose, panelRef });

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="slide-over-backdrop"
          role="presentation"
          onClick={onClose}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16, ease: "easeOut" }}
        >
          <motion.div
            className="slide-over"
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-label={label ?? (typeof title === "string" ? title : "Details")}
            tabIndex={-1}
            style={{ width: `min(${Math.min(Math.max(width, 360), 860)}px, 100%)` }}
            onClick={(event) => event.stopPropagation()}
            initial={{ x: 24, opacity: 0.6 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: 24, opacity: 0 }}
            transition={{ type: "spring", stiffness: 380, damping: 34 }}
          >
            <div className="slide-over-head">
              <div className="slide-over-title">
                <div className="strong" style={{ fontSize: 14 }}>{title}</div>
                {subtitle ? <div className="tiny">{subtitle}</div> : null}
              </div>
              <button
                type="button"
                className="icon-btn btn-icon"
                onClick={onClose}
                aria-label="Close panel"
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
            <div className="slide-over-body">{children}</div>
            {footer ? <div className="slide-over-foot">{footer}</div> : null}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
