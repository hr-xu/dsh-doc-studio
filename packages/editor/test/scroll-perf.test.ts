// @vitest-environment jsdom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  BoundedLruCache,
  clampPdfDpr,
  estimatePdfCanvasBytes,
  katexHtmlCache,
  markdownLivePreview,
  mermaidSvgCache,
  PdfPriorityQueue,
  PdfResidencyManager,
  ReadOnlyView,
  renderKatex,
  scopeSvgIds,
  shortHashKey,
  widgetMetricsCache,
} from "../src/index.js";
import { buildInlineMathDecorations, getSharedViewportMath } from "../src/extensions/math-preview.js";
import { buildInlineLivePreview } from "../src/extensions/md-live-preview.js";
import type { CommentThread } from "../src/types.js";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof globalThis.ResizeObserver === "undefined") {
  class NoopResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = NoopResizeObserver;
}

describe("PDF residency LRU, byte budget, and priority queues", () => {
  it("keeps hot pages resident across back-and-forth scrolling and evicts LRU non-protected pages", () => {
    const mgr = new PdfResidencyManager({ maxResidentPages: 4, maxResidentBytes: 40 * 1024 * 1024, maxTextPages: 2 });
    mgr.reset(1);

    // Render pages 1..4 (8 MiB each = 32 MiB total -> all fit)
    for (let p = 1; p <= 4; p++) {
      expect(mgr.recordCanvas(p, 8 * 1024 * 1024, 1, new Set([p]))).toEqual([]);
    }
    expect(mgr.residentCanvasPages).toEqual(new Set([1, 2, 3, 4]));

    // Touch page 1 as visible so page 2 becomes the oldest LRU candidate
    mgr.touchVisible([1]);
    const evicted = mgr.recordCanvas(5, 8 * 1024 * 1024, 1, new Set([5, 1]));
    expect(evicted).toEqual([2]);
    expect(mgr.residentCanvasPages).toEqual(new Set([1, 3, 4, 5]));

    // Byte budget triggers eviction even below page-count cap
    const byteEvicted = mgr.recordCanvas(6, 20 * 1024 * 1024, 1, new Set([6]));
    expect(byteEvicted.length).toBeGreaterThanOrEqual(2);
    expect(mgr.residentCanvasBytes).toBeLessThanOrEqual(40 * 1024 * 1024);

    // Protected pages (visible or holding selection) are never evicted
    const mgr2 = new PdfResidencyManager({ maxResidentPages: 1, maxResidentBytes: 1 });
    mgr2.reset(1);
    expect(mgr2.recordCanvas(1, 10_000, 1, new Set([1]))).toEqual([]);
    expect(mgr2.recordCanvas(2, 10_000, 1, new Set([1, 2]))).toEqual([]);
    expect(mgr2.residentCanvasPages).toEqual(new Set([1, 2]));
  });

  it("caps single-page DPR strictly within the 8M pixel budget even for oversized pages", () => {
    // 595x842 @ 100% scale, DPR 2 -> ~2M pixels -> keeps full DPR 2
    expect(clampPdfDpr(595, 842, 1.0, 2)).toBe(2);
    // 595x842 @ 240% scale, DPR 2 -> clamped strictly <= 8M pixels
    const clamped = clampPdfDpr(595, 842, 2.4, 2);
    expect(clamped).toBeLessThan(2);
    expect(estimatePdfCanvasBytes(595, 842, 2.4, clamped)).toBeLessThanOrEqual(8_000_000 * 4);

    // Oversized poster page 3000x4000 pt @ 200% scale must drop below 0.75 to enforce 8M pixel ceiling
    const posterDpr = clampPdfDpr(3000, 4000, 2.0, 2);
    expect(posterDpr).toBeLessThan(0.75);
    expect(estimatePdfCanvasBytes(3000, 4000, 2.0, posterDpr)).toBeLessThanOrEqual(8_000_000 * 4);

    // Astronomical page size must still respect strict pixel cap without any hard lower DPR floor
    const giantDpr = clampPdfDpr(100_000, 100_000, 2.0, 2);
    expect(estimatePdfCanvasBytes(100_000, 100_000, 2.0, giantDpr)).toBeLessThanOrEqual(8_000_000 * 4);
  });

  it("reserves Canvas + double-buffer budget pre-allocation, evicting LRU pages or falling back to single buffer", () => {
    const MB = 1024 * 1024;
    const mgr = new PdfResidencyManager({ maxResidentPages: 4, maxResidentBytes: 64 * MB });
    mgr.reset(1);

    // Pages 1 & 2 resident at 24 MiB each (48 MiB total)
    expect(mgr.recordCanvas(1, 24 * MB, 1, new Set([1]))).toEqual([]);
    expect(mgr.recordCanvas(2, 24 * MB, 1, new Set([2]))).toEqual([]);

    // Reserving page 3 (24 MiB) when only page 2 is protected proactively evicts page 1 BEFORE draw.
    const r3 = mgr.reserveCanvas(3, 24 * MB, false, 1, new Set([2, 3]));
    expect(r3.allowed).toBe(true);
    expect(r3.evicted).toEqual([1]);
    expect(mgr.committedCanvasBytes).toBe(48 * MB);

    // While page 3 is still in flight (48 MiB committed), reserving a 24 MiB double-buffer on protected page 2
    // would hit 72 MiB > 64 MiB -> falls back cleanly to single-buffer instead of exceeding budget!
    const r2 = mgr.reserveCanvas(2, 24 * MB, true, 1, new Set([2, 3]));
    expect(r2.allowed).toBe(true);
    expect(r2.allowDoubleBuffer).toBe(false);
    expect(mgr.committedCanvasBytes).toBeLessThanOrEqual(64 * MB);

    // Releasing reservations drops in-flight accounting cleanly.
    mgr.releaseReservation(3, 1);
    mgr.releaseReservation(2, 1);
    expect(mgr.committedCanvasBytes).toBe(24 * MB);
  });

  it("caps directional preload when high-zoom page bytes approach the residency budget", () => {
    const mgr = new PdfResidencyManager({ maxResidentPages: 8, maxResidentBytes: 128 * 1024 * 1024 });
    // At ~30.5 MiB/page, max 4 pages fit in 128 MiB -> 2 visible + at most 2 preload (not 3).
    const planHighZoom = mgr.planWindow({
      visiblePages: new Set([5, 6]),
      pageCount: 20,
      direction: 1,
      fastScrolling: false,
      estimatedPageBytes: 30.5 * 1024 * 1024,
    });
    expect(planHighZoom.renderPages.size).toBe(4);
    expect(planHighZoom.renderPages).toEqual(new Set([5, 6, 7, 8]));

    // At 64 MiB/page with 2 visible pages, 0 preload pages fit.
    const planHuge = mgr.planWindow({
      visiblePages: new Set([5, 6]),
      pageCount: 20,
      direction: 1,
      fastScrolling: false,
      estimatedPageBytes: 64 * 1024 * 1024,
    });
    expect(planHuge.renderPages).toEqual(new Set([5, 6]));
  });

  it("plans directional preload during normal reading and pauses TextLayer + preload during fast scroll", () => {
    const mgr = new PdfResidencyManager();
    const down = mgr.planWindow({
      visiblePages: new Set([5, 6]),
      pageCount: 20,
      direction: 1,
      fastScrolling: false,
      targetPage: 10,
    });
    expect(down.priorities.get(10)).toBe(100);
    expect(down.renderPages).toEqual(new Set([4, 5, 6, 7, 8, 10]));
    expect(down.textRenderPages).toEqual(new Set([5, 6, 10]));

    const up = mgr.planWindow({
      visiblePages: new Set([5, 6]),
      pageCount: 20,
      direction: -1,
      fastScrolling: false,
    });
    expect(up.renderPages).toEqual(new Set([3, 4, 5, 6, 7]));

    const fast = mgr.planWindow({
      visiblePages: new Set([12]),
      pageCount: 20,
      direction: 1,
      fastScrolling: true,
    });
    expect(fast.renderPages).toEqual(new Set([12]));
    expect(fast.textRenderPages.size).toBe(0);
  });

  it("executes PdfPriorityQueue tasks in explicit priority order, deduplicates keys, and respects pause", async () => {
    const q = new PdfPriorityQueue(1);
    const ran: string[] = [];
    q.setPaused(true);
    q.enqueue("low", 10, async () => { ran.push("low"); });
    q.enqueue("mid", 50, async () => { ran.push("mid-old"); });
    q.enqueue("mid", 60, async () => { ran.push("mid-new"); });
    q.enqueue("high", 100, async () => { ran.push("high"); });
    q.enqueue("stale", 90, async () => { ran.push("stale"); });
    expect(q.dropWhere((k) => k === "stale")).toBe(1);
    expect(ran).toEqual([]);

    q.setPaused(false);
    await new Promise((r) => setTimeout(r, 25));
    expect(ran).toEqual(["high", "mid-new", "low"]);

    // Same-commit microtask batching: even without pausing, higher priority enqueued later runs first.
    const batchQ = new PdfPriorityQueue(1);
    const batchRan: string[] = [];
    batchQ.enqueue("preload-p1", 20, async () => { batchRan.push("preload-p1"); });
    batchQ.enqueue("visible-p5", 85, async () => { batchRan.push("visible-p5"); });
    batchQ.enqueue("jump-p10", 100, async () => { batchRan.push("jump-p10"); });
    await new Promise((r) => setTimeout(r, 25));
    expect(batchRan).toEqual(["jump-p10", "visible-p5", "preload-p1"]);
  });
});

describe("Editor widget caches, SVG scoping, and shared viewport math scan", () => {
  it("caches KaTeX HTML across repeated renders and isolates macro definitions", () => {
    katexHtmlCache.clear();
    katexHtmlCache.resetStats();

    const macrosA = { "\\vecx": "\\mathbf{x}" };
    const macrosB = { "\\vecx": "\\mathcal{X}" };
    const first = renderKatex("\\vecx + 1", false, macrosA);
    for (let i = 0; i < 19; i++) {
      expect(renderKatex("\\vecx + 1", false, macrosA)).toBe(first);
    }
    const statsAfterA = katexHtmlCache.stats();
    expect(statsAfterA.misses).toBe(1);
    expect(statsAfterA.hits).toBe(19);

    const second = renderKatex("\\vecx + 1", false, macrosB);
    expect(second).not.toBe(first);
    expect(katexHtmlCache.stats().misses).toBe(2);
  });

  it("enforces entry and byte limits in BoundedLruCache and scopes duplicate SVG IDs", () => {
    const cache = new BoundedLruCache<string>(3, 100);
    cache.set("a", "1", 40);
    cache.set("b", "2", 40);
    expect(cache.get("a")).toBe("1"); // promote `a`
    cache.set("c", "3", 40); // exceeds 100 bytes -> evicts `b`, keeps `a` and `c`
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe("1");
    expect(cache.get("c")).toBe("3");

    const svg =
      '<svg id="ds-mermaid-1" aria-labelledby="title-1">' +
      "<style>#ds-mermaid-1{font-family:sans-serif;fill:#fff;}#ds-mermaid-1 .node:hover rect{fill:#ececff;stroke:url('#grad');}</style>" +
      '<title id="title-1">Chart</title>' +
      '<defs><linearGradient id="grad"/><marker id="arrow"><path/></marker></defs>' +
      '<path marker-end="url(#arrow)" href="#arrow"/></svg>';
    const s1 = scopeSvgIds(svg, "m1");
    const s2 = scopeSvgIds(svg, "m2");
    expect(s1).toContain('id="m1-ds-mermaid-1"');
    expect(s1).toContain('aria-labelledby="m1-title-1"');
    expect(s1).toContain("#m1-ds-mermaid-1{font-family:sans-serif;fill:#fff;}");
    expect(s1).toContain("#m1-ds-mermaid-1 .node:hover rect{fill:#ececff;stroke:url('#m1-grad');}");
    expect(s1).toContain('id="m1-arrow"');
    expect(s1).toContain("url(#m1-arrow)");
    expect(s1).toContain('href="#m1-arrow"');
    expect(s2).toContain('id="m2-ds-mermaid-1"');
    expect(s2).toContain("#m2-ds-mermaid-1{");
    expect(s1).not.toBe(s2);

    // BoundedLruCache charges key footprint so oversized keys cannot evade byte budgets.
    const smallCache = new BoundedLruCache<number>(10, 1024);
    smallCache.set("x".repeat(2000), 1, 64);
    expect(smallCache.size).toBe(0);
    const compact = shortHashKey("img", "data:image/png;base64," + "A".repeat(50_000));
    expect(compact.length).toBeLessThan(40);
    expect(shortHashKey("img", "data:image/png;base64," + "A".repeat(50_000))).toBe(compact);
  });

  it("clears stale placeholder aspectRatio when a same-path image reloads with new natural dimensions", () => {
    widgetMetricsCache.clear();
    const src = "https://example.test/figure.png";
    const key = shortHashKey("img", `${src}\x00\x00`);
    widgetMetricsCache.set(key, { height: 200, naturalWidth: 800, naturalHeight: 400 }, 128);

    const mount = document.createElement("div");
    document.body.appendChild(mount);
    const view = new EditorView({
      parent: mount,
      state: EditorState.create({
        doc: `![diagram](${src})\n\nTrailing paragraph`,
        selection: { anchor: `![diagram](${src})\n\nTrailing paragraph`.length },
        extensions: [markdownLivePreview()],
      }),
    });
    try {
      const img = mount.querySelector("img.ds-image") as HTMLImageElement | null;
      expect(img).toBeTruthy();
      expect(img!.style.aspectRatio).toContain("800 / 400");
      Object.defineProperty(img!, "naturalWidth", { configurable: true, value: 400 });
      Object.defineProperty(img!, "naturalHeight", { configurable: true, value: 800 });
      img!.dispatchEvent(new Event("load"));
      expect(img!.style.aspectRatio).toBe("");
      expect(widgetMetricsCache.get(key)).toMatchObject({ naturalWidth: 400, naturalHeight: 800 });
    } finally {
      view.destroy();
      mount.remove();
    }
  });

  it("shares viewport math scan results between md-live-preview and math-preview on identical slices", () => {
    const doc = "# Heading\n\nHere is $a^2 + b^2 = c^2$ and $E = mc^2$.\n";
    const state = EditorState.create({
      doc,
      selection: { anchor: 0 },
      extensions: [markdown({ base: markdownLanguage })],
    });
    const ranges = [{ from: 0, to: doc.length }];
    const spans1 = getSharedViewportMath(state, 0, doc.length, "md");
    const spans2 = getSharedViewportMath(state, 0, doc.length, "md");
    expect(spans1).toBe(spans2); // exact cached array reference
    expect(spans1).toHaveLength(2);

    // Both plugins execute cleanly using the shared cache
    const liveDecos = buildInlineLivePreview(state, ranges);
    const mathDecos = buildInlineMathDecorations(state, "md", ranges);
    expect(liveDecos.size).toBeGreaterThan(0);
    expect(mathDecos.size).toBeGreaterThan(0);
  });
});

describe("ReadOnlyView zero scroll anchor measurement when unconsumed", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
    vi.restoreAllMocks();
  });

  it("performs zero document.createRange() measurements during scroll when onMeasureAnchors is omitted", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    const content = "# Title\n\nParagraph one with annotated phrase here.\n\nParagraph two.\n";
    const threads: CommentThread[] = [
      {
        id: "c_1",
        file: "note.md",
        scope: "selection",
        status: "open",
        anchor: { exact: "annotated phrase", prefix: "with ", suffix: " here.", hintLine: 3 },
        resolvedRange: { from: content.indexOf("annotated phrase"), to: content.indexOf("annotated phrase") + "annotated phrase".length, startLine: 3, endLine: 3 },
        messages: [{ id: "m_1", author: "user", role: "human", body: "Tighten", createdAt: "2026-12-29T00:00:00Z" }],
        createdAt: "2026-12-29T00:00:00Z",
      },
    ];

    const onHeight = vi.fn();
    await act(async () => {
      root!.render(createElement(ReadOnlyView, { file: "note.md", content, threads, onHeight }));
    });

    const createRangeSpy = vi.spyOn(document, "createRange");
    const scroller = host.querySelector(".ds-readonly-host") as HTMLElement;
    expect(scroller).toBeTruthy();

    await act(async () => {
      for (let i = 0; i < 20; i++) {
        scroller.scrollTop = i * 30;
        scroller.dispatchEvent(new Event("scroll"));
      }
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(createRangeSpy).not.toHaveBeenCalled();
  });

  it("scopes cached Mermaid SVGs with distinct root IDs and matching <style> selectors in ReadOnlyView", async () => {
    mermaidSvgCache.clear();
    const diagram = "graph TD\n  A --> B\n";
    const rawSvg =
      '<svg id="ds-mermaid-9"><style>#ds-mermaid-9 .node rect{fill:#ececff;}</style>' +
      '<g class="node"><rect width="10" height="10"/></g></svg>';
    mermaidSvgCache.set(`neutral\x00${diagram}`, rawSvg, rawSvg.length * 2);

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    const content = `\`\`\`mermaid\n${diagram}\`\`\`\n\n\`\`\`mermaid\n${diagram}\`\`\`\n`;
    await act(async () => {
      root!.render(createElement(ReadOnlyView, { file: "doc.md", content }));
      await new Promise((r) => setTimeout(r, 20));
    });

    const svgs = Array.from(host.querySelectorAll(".ds-mermaid-svg svg"));
    expect(svgs).toHaveLength(2);
    const id0 = svgs[0]!.getAttribute("id")!;
    const id1 = svgs[1]!.getAttribute("id")!;
    expect(id0).toBeTruthy();
    expect(id1).toBeTruthy();
    expect(id0).not.toBe(id1);
    expect(svgs[0]!.querySelector("style")?.textContent).toContain(`#${id0} .node rect`);
    expect(svgs[1]!.querySelector("style")?.textContent).toContain(`#${id1} .node rect`);
  });
});
