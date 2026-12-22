"use client";

import { MobileSafeTabs } from "./MobileSafeTabs";
import { useTabListKeyboard } from "./useTabListKeyboard";

export interface UnderlineTab<T extends string> {
  value: T;
  label: string;
  /** null = still loading: renders no count pill at all, never a fake 0. */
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
  const { tabProps } = useTabListKeyboard(options, value, onChange);
  return (
    <div
      className={`tabs${className ? ` ${className}` : ""}`}
      role="tablist"
      aria-label={ariaLabel}
    >
      {options.map((option, index) => {
        const selected = option.value === value;
        return (
          <button
            {...tabProps(index)}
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
