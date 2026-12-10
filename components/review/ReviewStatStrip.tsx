"use client";

/**
 * The review's category navigation. Counts double as filters, so a reviewer
 * never has to hunt for "Held" or "Failed" in a menu.
 */

export interface ReviewStatItem {
  value: string;
  label: string;
  count: number;
  /** Bad state (failed) is the only one that is visually loud. */
  tone?: "default" | "warn" | "bad";
}

export function ReviewStatStrip({
  items,
  active,
  onSelect,
}: {
  items: ReviewStatItem[];
  active: string;
  onSelect: (value: string) => void;
}) {
  return (
    <nav className="review-stats" aria-label="Review categories">
      {items.map((item) => (
        <button
          key={item.value}
          type="button"
          className="review-stat"
          data-active={active === item.value}
          data-tone={item.tone ?? "default"}
          aria-current={active === item.value ? "page" : undefined}
          onClick={() => onSelect(item.value)}
        >
          <span className="review-stat-count">{item.count}</span>
          <span className="review-stat-label">{item.label}</span>
        </button>
      ))}
    </nav>
  );
}
