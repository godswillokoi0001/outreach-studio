"use client";

import { AlertTriangle, Check, MailX } from "lucide-react";
import type { ReviewQueueItem } from "./types";

/**
 * The review queue.
 *
 * A row answers five questions at a glance: who, which business/campaign, what
 * subject, what state, and is anything wrong. Selection is a separate control
 * so opening an email is always one click.
 */
export function ReviewQueueList({
  items,
  activeId,
  selectedIds,
  onOpen,
  onToggleSelect,
  onSelectAll,
  allSelected,
  busy,
}: {
  items: ReviewQueueItem[];
  activeId: string | null;
  selectedIds: string[];
  onOpen: (item: ReviewQueueItem) => void;
  onToggleSelect: (id: string, checked: boolean) => void;
  onSelectAll: (checked: boolean) => void;
  allSelected: boolean;
  busy: boolean;
}) {
  return (
    <div className="review-queue">
      <div className="review-queue-head">
        <label className="review-select-all">
          <input
            type="checkbox"
            checked={allSelected}
            onChange={(event) => onSelectAll(event.target.checked)}
            disabled={busy || items.length === 0}
            aria-label="Select every email on this page"
          />
          <span>Select page</span>
        </label>
        <span className="review-queue-count">{items.length} on this page</span>
      </div>

      <ul className="review-queue-list" role="list">
        {items.map((item) => {
          const isActive = item.id === activeId;
          const checked = selectedIds.includes(item.id);
          return (
            <li
              key={item.id}
              className="review-row"
              data-active={isActive}
              data-unread={Boolean(item.unread)}
              data-blocking={Boolean(item.blocking)}
            >
              <label className="review-row-check" onClick={(event) => event.stopPropagation()}>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(event) => onToggleSelect(item.id, event.target.checked)}
                  aria-label={`Select ${item.title}`}
                />
              </label>
              <button
                type="button"
                className="review-row-main"
                onClick={() => onOpen(item)}
                aria-current={isActive ? "true" : undefined}
              >
                <span className="review-row-top">
                  <span className="review-row-name">{item.title}</span>
                  {typeof item.score === "number" ? (
                    <span className="review-row-score">{item.score}</span>
                  ) : null}
                  <span className="review-row-status" data-tone={item.statusTone}>
                    {item.statusLabel}
                  </span>
                </span>
                <span className="review-row-subject">{item.subject || "No subject yet"}</span>
                <span className="review-row-meta">
                  {item.email ? (
                    <span className="review-row-email">{item.email}</span>
                  ) : (
                    <span className="review-row-email" data-tone="bad">
                      <MailX size={11} aria-hidden="true" /> No email address
                    </span>
                  )}
                  {item.campaign ? <span className="review-row-dot">·</span> : null}
                  {item.campaign ? <span>{item.campaign}</span> : null}
                  <span className="review-row-dot">·</span>
                  <span>{item.timeLabel}</span>
                </span>
                {item.warning ? (
                  <span className="review-row-warning" data-tone={item.blocking ? "bad" : "warn"}>
                    <AlertTriangle size={11} aria-hidden="true" />
                    {item.warning}
                  </span>
                ) : null}
              </button>
              {item.unread ? <span className="review-row-unread" aria-label="Not reviewed" /> : null}
              {checked ? (
                <span className="review-row-checked" aria-hidden="true">
                  <Check size={11} />
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
