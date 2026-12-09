"use client";

import type { ReactNode } from "react";
import { MoreActionsMenu, type ActionMenuItem } from "./PageActionBar";

/**
 * The header every workspace screen uses.
 *
 * Left: where you are and what this screen is for. Right: the page's own
 * context (counts, the next send) above at most three actions — one primary,
 * one secondary, and a quiet overflow. Nothing else competes with the title.
 */
export function WorkspaceHeader({
  eyebrow,
  title,
  summary,
  primary,
  secondary,
  more,
  meta,
  children,
}: {
  eyebrow?: ReactNode;
  title: ReactNode;
  summary?: ReactNode;
  primary?: ReactNode;
  secondary?: ReactNode;
  more?: ActionMenuItem[];
  /** Quiet right-hand context: counts, the next send, the account. */
  meta?: ReactNode;
  /** Optional extra band under the title (a search row, a note). */
  children?: ReactNode;
}) {
  const hasActions = Boolean(primary || secondary || (more && more.length > 0));
  // One quiet action behind an overflow menu would leave a lone "⋯" on a phone,
  // so surface it as a labelled action instead.
  const soloAction = !primary && !secondary && more?.length === 1 ? more[0] : null;
  return (
    <header className="pg-head relative-layer">
      <div className="pg-head-main">
        {eyebrow ? <div className="pg-eyebrow">{eyebrow}</div> : null}
        <h1 className="pg-title">{title}</h1>
        {summary ? <p className="pg-summary">{summary}</p> : null}
        {children}
      </div>
      {(meta || hasActions) && (
        <div className="pg-head-side">
          {meta ? <div className="pg-meta">{meta}</div> : null}
          {hasActions ? (
            <div className="pg-actions action-layer">
              {primary}
              {secondary}
              {soloAction ? (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  data-tone={soloAction.tone}
                  disabled={soloAction.disabled}
                  title={soloAction.title}
                  onClick={soloAction.onSelect}
                >
                  <span className="truncate">{soloAction.label}</span>
                </button>
              ) : (
                more && more.length > 0 && <MoreActionsMenu items={more} />
              )}
            </div>
          ) : null}
        </div>
      )}
    </header>
  );
}
