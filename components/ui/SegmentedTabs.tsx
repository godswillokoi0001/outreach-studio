"use client";

import { MobileSafeTabs } from "./MobileSafeTabs";

/**
 * Single-row, horizontally scrollable chip tabs (Instagram / YouTube pattern).
 * Used anywhere the desktop layout would wrap filters onto three lines.
 */
export function SegmentedTabs<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
}: {
  options: { value: T; label: string; count?: number }[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel?: string;
}) {
  return (
    <MobileSafeTabs
      options={options}
      value={value}
      onChange={onChange}
      ariaLabel={ariaLabel}
    />
  );
}
