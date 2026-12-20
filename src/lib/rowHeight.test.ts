import { describe, expect, it, vi } from "vitest";
import type { Virtualizer } from "@tanstack/react-virtual";
import { rowHeight } from "./rowHeight";

const pane = (clientHeight: number) => ({ clientHeight }) as HTMLElement;
const entry = (blockSize: number) => ({ borderBoxSize: [{ blockSize, inlineSize: 600 }] }) as unknown as ResizeObserverEntry;
const row = document.createElement("div");
const list = (sizes: number[], index: number) => ({
  indexFromElement: () => index,
  measurementsCache: sizes.map((size) => ({ size })),
  options: { estimateSize: vi.fn(() => 140) },
}) as unknown as Virtualizer<HTMLElement, Element>;

describe("the height of a row in a pane that may be hidden", () => {
  it("is measured while the pane is on screen", () => {
    expect(rowHeight(pane(900), row, entry(421), list([300, 250], 1))).toBe(421);
  });

  it("stays what the list has while the pane is hidden, not the 0 a hidden row reports", () => {
    expect(rowHeight(pane(0), row, entry(0), list([300, 250], 1))).toBe(250);
  });

  it("stays what the list has when there is no pane", () => {
    expect(rowHeight(null, row, entry(0), list([300, 250], 0))).toBe(300);
  });

  it("is the estimate when the list does not have the row yet", () => {
    expect(rowHeight(pane(0), row, entry(0), list([], 3))).toBe(140);
  });
});
