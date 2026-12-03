"use client";

import type { ReactNode } from "react";
import { MoreActionsMenu, type ActionMenuItem } from "./PageActionBar";

/**
 * The one header every workspace screen uses.
 *
 * Three controls at most: one primary action, one secondary action, and a
 * quiet overflow menu. Anything else belongs inside the menu, so no page can
 * grow a second or third competing button row.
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
  /** Quiet right-hand context: the next send, today's cap, the account. */
  meta?: ReactNode;
  /** Optional extra band rendered under the title (a search row, a note). */
  children?: ReactNode;
}) {
  const hasActions = Boolean(primary || secondary || (more && more.length > 0));
  return (
    <header className="wk-head relative-layer">
      <div className="wk-head-main">
        {eyebrow && <div className="page-eyebrow">{eyebrow}</div>}
        <h1 className="wk-title">{title}</h1>
        {summary && <p className="wk-summary">{summary}</p>}
        {children}
        {hasActions && (
          <div className="wk-actions action-layer">
            {primary}
            {secondary}
            {more && more.length > 0 && <MoreActionsMenu items={more} />}
          </div>
        )}
      </div>
      {meta && <div className="wk-date">{meta}</div>}
    </header>
  );
}
