"use client";

import { useRef, type KeyboardEvent } from "react";
import { nextNavigableIndex } from "@/lib/keyboard-navigation";

/**
 * Roving-tabindex keyboard support for tab lists: Tab reaches the selected
 * tab once, arrows/Home/End move (and select, per the automatic-activation
 * pattern these filter tabs already follow on click), and the newly focused
 * tab is scrolled into view inside its horizontal strip.
 */
export function useTabListKeyboard<T extends string>(
  options: Array<{ value: T }>,
  value: T,
  onChange: (value: T) => void,
) {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedIndex = Math.max(
    0,
    options.findIndex((option) => option.value === value),
  );

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = nextNavigableIndex(event.key, index, options.length, undefined, "horizontal");
    if (next === null) return;
    event.preventDefault();
    onChange(options[next].value);
    const el = tabRefs.current[next];
    el?.focus();
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  return {
    selectedIndex,
    tabProps: (index: number) => ({
      ref: (el: HTMLButtonElement | null) => {
        tabRefs.current[index] = el;
      },
      tabIndex: index === selectedIndex ? 0 : -1,
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => onKeyDown(event, index),
    }),
  };
}
