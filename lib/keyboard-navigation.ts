/**
 * Index math for roving-tabindex widgets (tab lists and menus), shared so
 * every tab strip and menu walks the same way: arrows wrap, Home/End jump,
 * and disabled entries are skipped instead of trapping focus.
 */
export function nextNavigableIndex(
  key: string,
  currentIndex: number,
  count: number,
  isDisabled?: (index: number) => boolean,
  orientation: "horizontal" | "vertical" = "horizontal",
): number | null {
  if (count <= 0) return null;
  const forward = orientation === "horizontal" ? "ArrowRight" : "ArrowDown";
  const backward = orientation === "horizontal" ? "ArrowLeft" : "ArrowUp";
  // Accept both arrow pairs in menus/tabs: a horizontal strip on a phone is
  // often driven with up/down by switch devices, and vice versa.
  const isForward = key === forward || key === (orientation === "horizontal" ? "ArrowDown" : "ArrowRight");
  const isBackward = key === backward || key === (orientation === "horizontal" ? "ArrowUp" : "ArrowLeft");
  if (!isForward && !isBackward && key !== "Home" && key !== "End") return null;

  const enabled = (index: number) => !(isDisabled?.(index) ?? false);
  if (key === "Home" || key === "End") {
    const order = key === "Home" ? [...Array(count).keys()] : [...Array(count).keys()].reverse();
    return order.find(enabled) ?? null;
  }
  const step = isForward ? 1 : -1;
  const start = currentIndex >= 0 && currentIndex < count ? currentIndex : step > 0 ? -1 : 0;
  for (let hop = 1; hop <= count; hop += 1) {
    const candidate = (((start + step * hop) % count) + count) % count;
    if (enabled(candidate)) return candidate;
  }
  return null;
}
