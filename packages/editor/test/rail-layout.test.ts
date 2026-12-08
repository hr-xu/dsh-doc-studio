import { describe, expect, it } from "vitest";
import { layoutRail } from "../src/components/rail-layout.js";

const heights = new Map([["a", 50], ["b", 50], ["c", 50]]);
const items = [
  { id: "a", y: 100, above: false },
  { id: "b", y: 300, above: false },
  { id: "c", y: 900, above: false },
];

describe("rail layout · cards travel with the document scroll", () => {
  it("subtracts scrollTop from every anchor so cards follow the text", () => {
    const at0 = layoutRail({ items, heights, activeId: null, scrollTop: 0, viewportHeight: 600 });
    expect(at0.tops.get("a")).toBe(100);
    expect(at0.tops.get("b")).toBe(300);
    const at80 = layoutRail({ items, heights, activeId: null, scrollTop: 80, viewportHeight: 600 });
    expect(at80.tops.get("a")).toBe(20);
    expect(at80.tops.get("b")).toBe(220);
  });

  it("a card leaves the viewport with its sentence and waits below until the text is reached", () => {
    // Anchor a at 100; scrolling 250 puts its top at -150, above its own height → hidden.
    const scrolled = layoutRail({ items, heights, activeId: null, scrollTop: 250, viewportHeight: 600, reach: 0 });
    expect(scrolled.visible.has("a")).toBe(false);
    expect(scrolled.visible.has("b")).toBe(true);
    expect(scrolled.tops.get("b")).toBe(50);
    // c (raw 650) is still below the 600px viewport.
    expect(scrolled.visible.has("c")).toBe(false);
    // Scrolling further: b leaves with its sentence, c comes into view.
    const more = layoutRail({ items, heights, activeId: null, scrollTop: 400, viewportHeight: 600, reach: 0 });
    expect(more.visible.has("b")).toBe(false);
    expect(more.visible.has("c")).toBe(true);
    expect(more.tops.get("c")).toBe(500);
  });

  it("an anchor under the floating header stays visible just below it until it leaves", () => {
    const r = layoutRail({ items, heights, activeId: null, scrollTop: 90, minTop: 40, viewportHeight: 600 });
    // a's raw top is 10 (under the 40px header) → pinned at 40 and still visible.
    expect(r.tops.get("a")).toBe(40);
    expect(r.visible.has("a")).toBe(true);
    const gone = layoutRail({ items, heights, activeId: null, scrollTop: 160, minTop: 40, viewportHeight: 600 });
    expect(gone.visible.has("a")).toBe(false);
  });

  it("keeps anti-overlap and pins the active card to its anchor while scrolled", () => {
    const close = [
      { id: "a", y: 100, above: false },
      { id: "b", y: 120, above: false },
    ];
    const r = layoutRail({ items: close, heights, activeId: "b", scrollTop: 50, gap: 10 });
    expect(r.tops.get("b")).toBe(70);
    expect(r.tops.get("a")!).toBeLessThanOrEqual(70 - 50 - 10);
    const plain = layoutRail({ items: close, heights, activeId: null, scrollTop: 50, gap: 10 });
    expect(plain.tops.get("a")).toBe(50);
    expect(plain.tops.get("b")).toBe(50 + 50 + 10);
  });
});
