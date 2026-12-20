import { measureElement, type Virtualizer } from "@tanstack/react-virtual";

/**
 * The height of a row in a virtual list whose pane may be hidden.
 *
 * The feed stays mounted behind a thread or a profile, hidden with `display: none`, and a hidden
 * row reports a height of 0. In WebKit the list took those zeros for the rows' real heights and
 * moved its scroll position by them: until December 2026, Back on Linux came out seven to eleven
 * notes away from where the reader was. (In Chromium it came back to the same place.) While the pane
 * has no height, a row is as tall as the list already has it.
 */
export function rowHeight<P extends HTMLElement>(pane: P | null, row: Element, entry: ResizeObserverEntry | undefined, list: Virtualizer<P, Element>): number {
  if (pane && pane.clientHeight > 0) return measureElement(row, entry, list);
  const index = list.indexFromElement(row);
  return list.measurementsCache[index]?.size ?? list.options.estimateSize(index);
}
