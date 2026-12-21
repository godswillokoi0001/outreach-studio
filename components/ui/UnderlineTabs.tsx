"use client";

import { MobileSafeTabs } from "./MobileSafeTabs";

export interface UnderlineTab<T extends string> {
  value: T;
  label: string;
  /** null = still loading: renders a neutral skeleton pill, never a fake 0. */
  count?: number | null;
}

/**
 * Single-row underline tabs with quiet tabular counts.
 *
 * One row, horizontally scrollable, crisp 2px indicator under the active tab,
 * and an underlined count that never turns into a coloured pill.
 */
export function UnderlineTabs<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className,
}: {
  options: UnderlineTab<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel?: string;
  className?: string;
}) {
  return (
    <div
      className={`tabs${className ? ` ${className}` : ""}`}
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
            className={`tab${selected ? " active" : ""}`}
            onClick={() => onChange(option.value)}
          >
            <span className="tab-label">{option.label}</span>
            {typeof option.count === "number" && option.count >= 0 ? (
              <span className="tab-count">{option.count}</span>
            ) : option.count === null ? (
              <span className="tab-count tab-count-skeleton" aria-hidden="true" />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Filters that read as a single row of quiet chips. Wraps the mobile-safe tab
 * bar so both control styles behave identically on a phone.
 */
export function FilterPills<T extends string>(props: {
  options: UnderlineTab<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel?: string;
  className?: string;
}) {
  return <MobileSafeTabs {...props} />;
}
