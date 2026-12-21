"use client";

/**
 * Rock-solid tab bar for phones and desktop.
 *
 * - One row, horizontally scrollable, never wraps and never clips.
 * - Every tab is `shrink-0 whitespace-nowrap min-h-[40px] px-3.5 rounded-full`
 *   so a label and its count pill stay on one line.
 * - Render it ABOVE a card/table container, not inside a constrained header.
 *
 * Tailwind utilities are kept for projects that compile them, and the
 * `mobile-safe-tabs` classes carry the real styling in this app's CSS.
 */
export interface MobileSafeTab<T extends string> {
  value: T;
  label: string;
  count?: number | null;
}

export function MobileSafeTabs<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className,
}: {
  options: MobileSafeTab<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel?: string;
  className?: string;
}) {
  return (
    <div
      className={`mobile-safe-tabs w-full max-w-full overflow-x-auto no-scrollbar flex items-center gap-1.5 py-1 snap-x${
        className ? ` ${className}` : ""
      }`}
      role="tablist"
      aria-label={ariaLabel}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={selected}
            className={`mobile-safe-tab shrink-0 whitespace-nowrap min-h-[40px] px-3.5 rounded-full text-sm font-medium${
              selected ? " active" : ""
            }`}
            onClick={() => onChange(option.value)}
          >
            <span className="mobile-safe-tab-label">{option.label}</span>
            {typeof option.count === "number" && option.count >= 0 ? (
              <span className="mobile-safe-tab-count">{option.count}</span>
            ) : option.count === null ? (
              <span className="mobile-safe-tab-count tab-count-skeleton" aria-hidden="true" />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
