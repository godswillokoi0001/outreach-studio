"use client";

/**
 * A number, shown as itself.
 *
 * This used to count up from zero, which meant every stat briefly displayed
 * a wrong value (and ignored prefers-reduced-motion). A count that passes
 * through wrong numbers reads as a wrong number, so it lands instantly.
 * The props keep the old shape so callers do not change.
 */
export function CountUp({
  value,
  prefix = "",
  suffix = "",
  decimals = 0,
  className,
}: {
  value: number;
  prefix?: string;
  suffix?: string;
  decimals?: number;
  durationMs?: number;
  className?: string;
}) {
  const target = Number.isFinite(value) ? value : 0;
  const text = target.toLocaleString(undefined, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return (
    <span className={className}>
      {prefix}
      {text}
      {suffix}
    </span>
  );
}
