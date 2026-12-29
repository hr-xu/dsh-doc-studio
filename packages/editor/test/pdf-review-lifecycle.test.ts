// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PdfReviewView, type PdfReviewViewProps } from "../src/components/PdfReviewView.js";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MockPageSpec {
  width: number;
  height: number;
  deferRender?: () => { promise: Promise<void>; resolve: () => void };
  deferText?: () => { promise: Promise<void>; resolve: () => void };
}

interface MockDocSpec {
  numPages: number;
  pages?: Record<number, MockPageSpec>;
  renderCalls: Map<number, number>;
  renderCancels: Map<number, number>;
  destroyed: boolean;
}

const activeDocSpecs: MockDocSpec[] = [];
let docCreateIdx = 0;

vi.mock("pdfjs-dist", () => {
  class MockTextLayer {
    private container: HTMLElement;
    private deferPromise: Promise<void> | null;
    constructor(opts: { container: HTMLElement; textContentSource?: { defer?: Promise<void> } }) {
      this.container = opts.container;
      this.deferPromise = opts.textContentSource?.defer ?? null;
    }
    async render(): Promise<void> {
      if (this.deferPromise) await this.deferPromise;
      const span = document.createElement("span");
      span.textContent = "Sample PDF line";
      this.container.appendChild(span);
    }
    cancel(): void {}
  }

  return {
    GlobalWorkerOptions: { workerSrc: "" },
    TextLayer: MockTextLayer,
    setLayerDimensions: () => {},
    getDocument: () => {
      const spec = activeDocSpecs[Math.min(docCreateIdx++, activeDocSpecs.length - 1)]!;
      const docProxy = {
        numPages: spec.numPages,
        destroy: async () => {
          spec.destroyed = true;
        },
        getPage: async (pageNum: number) => {
          const pSpec = spec.pages?.[pageNum] ?? { width: 612, height: 792 };
          return {
            getViewport: ({ scale }: { scale: number }) => ({
              width: pSpec.width * scale,
              height: pSpec.height * scale,
              scale,
            }),
            render: () => {
              spec.renderCalls.set(pageNum, (spec.renderCalls.get(pageNum) ?? 0) + 1);
              let deferred: { promise: Promise<void>; resolve: () => void } | null = null;
              if (pSpec.deferRender) {
                deferred = pSpec.deferRender();
              }
              return {
                promise: deferred ? deferred.promise : Promise.resolve(),
                cancel: () => {
                  spec.renderCancels.set(pageNum, (spec.renderCancels.get(pageNum) ?? 0) + 1);
                },
              };
            },
            getTextContent: async () => ({
              items: [],
              defer: pSpec.deferText ? pSpec.deferText().promise : undefined,
            }),
          };
        },
      };
      return {
        promise: Promise.resolve(docProxy),
        destroy: async () => {
          spec.destroyed = true;
        },
      };
    },
  };
});

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  observed = new Set<Element>();
  disconnected = false;
  constructor(private readonly callback: IntersectionObserverCallback) {
    MockIntersectionObserver.instances.push(this);
  }
  observe(el: Element): void {
    this.observed.add(el);
  }
  unobserve(el: Element): void {
    this.observed.delete(el);
  }
  disconnect(): void {
    this.disconnected = true;
    this.observed.clear();
  }
  emit(entries: Array<{ target: Element; isIntersecting: boolean; intersectionRatio: number }>): void {
    this.callback(
      entries.map(
        (e) =>
          ({
            target: e.target,
            isIntersecting: e.isIntersecting,
            intersectionRatio: e.intersectionRatio,
            boundingClientRect: e.target.getBoundingClientRect(),
            intersectionRect: e.target.getBoundingClientRect(),
            rootBounds: null,
            time: performance.now(),
          }) as IntersectionObserverEntry,
      ),
      this as unknown as IntersectionObserver,
    );
  }
}

function makeDocSpec(numPages: number, pages?: Record<number, MockPageSpec>): MockDocSpec {
  return {
    numPages,
    pages,
    renderCalls: new Map(),
    renderCancels: new Map(),
    destroyed: false,
  };
}

function baseProps(overrides: Partial<PdfReviewViewProps> = {}): PdfReviewViewProps {
  return {
    pdfUrl: "http://127.0.0.1/api/doc-studio/tex/pdf?v=1",
    pdfVersion: "v1",
    workerUrl: null,
    compiling: false,
    compileResult: null,
    project: null,
    engine: "auto",
    rootFile: "main.tex",
    onEngineChange: () => {},
    onRootChange: () => {},
    onRecompile: () => {},
    threads: [],
    marks: [],
    activeId: null,
    threadPdfBoxes: new Map(),
    markPdfBoxes: new Map(),
    flashTarget: null,
    ...overrides,
  };
}

async function flush(ms = 35): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

describe("PdfReviewView real component lifecycle & budget enforcement", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;
  const origIO = globalThis.IntersectionObserver;
  const origRO = globalThis.ResizeObserver;
  const origFetch = globalThis.fetch;
  const origGetContext = HTMLCanvasElement.prototype.getContext;

  beforeEach(() => {
    activeDocSpecs.length = 0;
    docCreateIdx = 0;
    MockIntersectionObserver.instances = [];
    (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = MockIntersectionObserver;
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    globalThis.fetch = vi.fn(async () => new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), { status: 200 })) as typeof fetch;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      drawImage: vi.fn(),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
    globalThis.IntersectionObserver = origIO;
    globalThis.ResizeObserver = origRO;
    globalThis.fetch = origFetch;
    HTMLCanvasElement.prototype.getContext = origGetContext;
    vi.restoreAllMocks();
  });

  it("actually zeroes evicted off-screen Canvas backing stores to match LRU residency limits", async () => {
    activeDocSpecs.push(makeDocSpec(6));
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        createElement(
          PdfReviewView,
          baseProps({
            residencyConfig: { maxResidentPages: 2, maxResidentBytes: 128 * 1024 * 1024, maxTextPages: 2 },
          }),
        ),
      );
    });
    await flush(50);

    const getCanvas = (page: number) =>
      host!.querySelector<HTMLCanvasElement>(`.ds-pdf-page[data-page="${page}"] canvas`)!;
    expect(getCanvas(1).width).toBeGreaterThan(0);
    expect(getCanvas(2).width).toBeGreaterThan(0);

    // Move viewport to pages 4 & 5 so pages 1 & 2 fall off-screen and exceed maxResidentPages=2.
    const io = MockIntersectionObserver.instances[MockIntersectionObserver.instances.length - 1]!;
    const pageEl = (p: number) => host!.querySelector<HTMLElement>(`.ds-pdf-page[data-page="${p}"]`)!;
    await act(async () => {
      io.emit([
        { target: pageEl(1), isIntersecting: false, intersectionRatio: 0 },
        { target: pageEl(2), isIntersecting: false, intersectionRatio: 0 },
        { target: pageEl(4), isIntersecting: true, intersectionRatio: 0.9 },
        { target: pageEl(5), isIntersecting: true, intersectionRatio: 0.5 },
      ]);
    });
    await flush(60);

    expect(getCanvas(4).width).toBeGreaterThan(0);
    expect(getCanvas(5).width).toBeGreaterThan(0);
    // Evicted pages 1 & 2 must actually clear their DOM canvas backing store to 0x0.
    expect(getCanvas(1).width).toBe(0);
    expect(getCanvas(1).height).toBe(0);
    expect(getCanvas(2).width).toBe(0);
    expect(getCanvas(2).height).toBe(0);
  });

  it("raises priority without cancelling an in-flight render task when a preloading page scrolls into view", async () => {
    let resolvePage3: (() => void) | null = null;
    const spec = makeDocSpec(6, {
      3: {
        width: 612,
        height: 792,
        deferRender: () => {
          let resolve!: () => void;
          const promise = new Promise<void>((r) => {
            resolve = r;
          });
          resolvePage3 = resolve;
          return { promise, resolve };
        },
      },
    });
    activeDocSpecs.push(spec);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(createElement(PdfReviewView, baseProps()));
    });
    await flush(50);

    // Page 3 started rendering as a directional preload (priority 45) and is still in flight.
    expect(spec.renderCalls.get(3)).toBe(1);
    expect(spec.renderCancels.get(3) ?? 0).toBe(0);
    expect(resolvePage3).toBeTruthy();

    // Scroll page 3 into the viewport (priority jumps from 45 -> 85).
    const io = MockIntersectionObserver.instances[MockIntersectionObserver.instances.length - 1]!;
    const pageEl = (p: number) => host!.querySelector<HTMLElement>(`.ds-pdf-page[data-page="${p}"]`)!;
    await act(async () => {
      io.emit([
        { target: pageEl(1), isIntersecting: false, intersectionRatio: 0 },
        { target: pageEl(2), isIntersecting: true, intersectionRatio: 0.4 },
        { target: pageEl(3), isIntersecting: true, intersectionRatio: 0.9 },
      ]);
    });
    await flush(25);

    // The in-flight render for page 3 must NOT have been cancelled or restarted!
    expect(spec.renderCancels.get(3) ?? 0).toBe(0);
    expect(spec.renderCalls.get(3)).toBe(1);

    await act(async () => {
      resolvePage3!();
    });
    await flush(30);
    const canvas3 = host.querySelector<HTMLCanvasElement>('.ds-pdf-page[data-page="3"] canvas')!;
    expect(canvas3.width).toBeGreaterThan(0);
  });

  it("isolates same-page-count recompiles: clears stale capsule, drops v1 page-size batch, and re-observes v2 nodes", async () => {
    // v1 has 4 pages, with page 2 reporting an anomalous 750x950 size (triggers 120ms batched flush).
    const v1 = makeDocSpec(4, { 2: { width: 750, height: 950 } });
    // v2 also has 4 pages, all standard 612x792.
    const v2 = makeDocSpec(4);
    activeDocSpecs.push(v1, v2);

    const onPageSizes = vi.fn();
    const onTextAction = vi.fn();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(createElement(PdfReviewView, baseProps({ onPageSizes, onTextAction })));
    });
    await flush(45);

    // Open a text-selection capsule on v1 page 1.
    const page1El = host.querySelector<HTMLElement>('.ds-pdf-page[data-page="1"]')!;
    const textSpan = page1El.querySelector(".textLayer span")!;
    expect(textSpan).toBeTruthy();
    const fakeRect = { left: 20, top: 80, right: 120, bottom: 100, width: 100, height: 20, x: 20, y: 80, toJSON: () => ({}) } as DOMRect;
    vi.spyOn(page1El, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 612, bottom: 792, width: 612, height: 792, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "Sample PDF line",
      getRangeAt: () => ({
        commonAncestorContainer: textSpan,
        getClientRects: () => [fakeRect],
        getBoundingClientRect: () => fakeRect,
      }),
      removeAllRanges: () => {},
    } as unknown as Selection);

    const scroller = host.querySelector<HTMLElement>(".ds-pdf-scroller")!;
    await act(async () => {
      scroller.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    expect(host.querySelector(".ds-capsule")).toBeTruthy();

    // Recompile to v2 (same 4 pages) BEFORE v1's 120ms batched size flush fires.
    const v1PageNode = page1El;
    onPageSizes.mockClear();
    await act(async () => {
      root!.render(
        createElement(
          PdfReviewView,
          baseProps({
            pdfUrl: "http://127.0.0.1/api/doc-studio/tex/pdf?v=2",
            pdfVersion: "v2",
            onPageSizes,
            onTextAction,
          }),
        ),
      );
    });
    // Wait >150ms so any leaked v1 120ms size flush would have fired.
    await flush(180);

    // 1) Old v1 capsule must be cleared on recompile.
    expect(host.querySelector(".ds-capsule")).toBeNull();

    // 2) Stale v1 page-2 size (750x950) must NOT leak into v2.
    const lastSizesCall = onPageSizes.mock.calls[onPageSizes.mock.calls.length - 1]?.[0] as
      | Record<string, { width: number; height: number }>
      | undefined;
    expect(lastSizesCall?.["2"]).toEqual({ width: 612, height: 792 });

    // 3) New v2 page DOM nodes are mounted & observed by the active IntersectionObserver.
    const v2Page1Node = host.querySelector<HTMLElement>('.ds-pdf-page[data-page="1"]')!;
    const v2Page4Node = host.querySelector<HTMLElement>('.ds-pdf-page[data-page="4"]')!;
    expect(v2Page1Node).not.toBe(v1PageNode);
    const activeIO = MockIntersectionObserver.instances[MockIntersectionObserver.instances.length - 1]!;
    expect(activeIO.disconnected).toBe(false);
    expect(activeIO.observed.has(v2Page1Node)).toBe(true);
    expect(activeIO.observed.has(v2Page4Node)).toBe(true);

    // Scrolling to page 4 on v2 renders page 4 cleanly.
    await act(async () => {
      activeIO.emit([
        { target: v2Page1Node, isIntersecting: false, intersectionRatio: 0 },
        { target: v2Page4Node, isIntersecting: true, intersectionRatio: 0.95 },
      ]);
    });
    await flush(45);
    expect(v2.renderCalls.get(4)).toBeGreaterThanOrEqual(1);
    expect(host.querySelector<HTMLCanvasElement>('.ds-pdf-page[data-page="4"] canvas')!.width).toBeGreaterThan(0);
  });

  it("blocks oversized preload allocation and marks stale TextLayer during zoom transitions", async () => {
    let textCallCount = 0;
    let resolveZoomText: (() => void) | null = null;
    const spec = makeDocSpec(4, {
      1: {
        width: 612,
        height: 792,
        deferText: () => {
          textCallCount += 1;
          if (textCallCount <= 1) return { promise: Promise.resolve(), resolve: () => {} };
          let resolve!: () => void;
          const promise = new Promise<void>((r) => {
            resolve = r;
          });
          resolveZoomText = resolve;
          return { promise, resolve };
        },
      },
      3: { width: 1400, height: 1800 }, // huge mixed-size preload page exceeding tight byte budget
    });
    activeDocSpecs.push(spec);

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    // Budget fits ~2 normal pages (~5 MiB) but cannot fit an extra huge mixed-size preload page 3.
    await act(async () => {
      root!.render(
        createElement(
          PdfReviewView,
          baseProps({
            residencyConfig: { maxResidentPages: 4, maxResidentBytes: 6 * 1024 * 1024, maxTextPages: 2 },
          }),
        ),
      );
    });
    await flush(60);

    // Page 1 & 2 rendered, while oversized preload page 3 was blocked pre-allocation so its canvas stays 0x0.
    expect(host.querySelector<HTMLCanvasElement>('.ds-pdf-page[data-page="1"] canvas')!.width).toBeGreaterThan(0);
    expect(host.querySelector<HTMLCanvasElement>('.ds-pdf-page[data-page="3"] canvas')!.width).toBe(0);

    const textLayer1 = host.querySelector<HTMLElement>('.ds-pdf-page[data-page="1"] .textLayer')!;
    expect(textLayer1.dataset.stale).toBeUndefined();

    // Click zoom "+" -> TextLayer for page 1 immediately marks data-stale="true" until new scale finishes.
    const zoomInBtn = host.querySelector<HTMLButtonElement>('button[title="放大"]')!;
    await act(async () => {
      zoomInBtn.click();
    });
    await flush(30);
    expect(textLayer1.dataset.stale).toBe("true");
    expect(resolveZoomText).toBeTruthy();

    await act(async () => {
      resolveZoomText!();
    });
    await flush(30);
    expect(textLayer1.dataset.stale).toBeUndefined();
  });

  it("blocks stale rootFile double-click jumps and preserves active pdfDoc when reload fails", async () => {
    const v1 = makeDocSpec(2);
    activeDocSpecs.push(v1);
    const onJumpToSource = vi.fn();

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(createElement(PdfReviewView, baseProps({ rootFile: "main-A.tex", onJumpToSource })));
    });
    await flush(45);

    // Switch rootFile to main-B.tex while the new PDF fetch fails (500).
    globalThis.fetch = vi.fn(async () => new Response("err", { status: 500 })) as typeof fetch;
    await act(async () => {
      root!.render(
        createElement(
          PdfReviewView,
          baseProps({
            pdfUrl: "http://127.0.0.1/api/doc-studio/tex/pdf?root=main-B.tex&v=1",
            rootFile: "main-B.tex",
            onJumpToSource,
          }),
        ),
      );
    });
    await flush(45);

    // Old pdfDoc must NOT be destroyed when replacement fetch fails.
    expect(v1.destroyed).toBe(false);

    // Double-clicking the still-displayed main-A.tex page must NOT dispatch jump for main-B.tex.
    const page1El = host.querySelector<HTMLElement>('.ds-pdf-page[data-page="1"]')!;
    vi.spyOn(page1El, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 612, bottom: 792, width: 612, height: 792, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    await act(async () => {
      page1El.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, clientX: 100, clientY: 100 }));
    });
    expect(onJumpToSource).not.toHaveBeenCalled();
  });
});
