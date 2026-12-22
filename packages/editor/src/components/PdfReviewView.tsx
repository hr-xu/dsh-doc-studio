/**
 * LaTeX PDF Review surface powered by lazy-loaded Mozilla `pdfjs-dist` v6.
 *
 *  - Zero cost for `.md` files: `pdfjs-dist` is imported dynamically only when mounted.
 *  - Virtualized per-page rendering via `IntersectionObserver` (HiDPI Canvas + native
 *    selectable TextLayer + annotation overlay layer).
 *  - Supports text selection capsule (`批注 | 标记 | 改写 ⌘K | 提问`), region box-selection
 *    for figures/tables/equations, double-click SyncTeX inverse jump, forward SyncTeX flash,
 *    and non-flashing error recovery (keeps the last-good PDF visible on compile error).
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CommentThread,
  Mark,
  PdfRect,
  TexCompileResponse,
  TexDiagnostic,
  TexEngineChoice,
  TexForwardSyncHit,
  TexProjectInfo,
} from "../types.js";
import { isAgentHandledThread } from "../thread-state.js";

type PdfJsModule = typeof import("pdfjs-dist");
type PdfDocumentProxy = import("pdfjs-dist").PDFDocumentProxy;
type PdfPageProxy = import("pdfjs-dist").PDFPageProxy;

let pdfjsPromise: Promise<PdfJsModule> | null = null;
const resolvedWorkerUrlCache = new Map<string, Promise<string>>();

/**
 * Resolve `workerUrl` through authenticated `fetch(..., { credentials: "include" })` into a
 * same-origin `blob:` module URL.
 *
 * In DSH Desktop (Electron `dsh-app://` custom protocol or cookie-authenticated localhost),
 * `new Worker(httpUrl, { type: "module" })` can fail with 401/scheme errors, causing PDF.js
 * to permanently fall back to its main-thread `#setupFakeWorker()` which freezes the entire
 * Electron UI for 10+ seconds. A same-origin `blob:` worker spawns on a real OS thread every time.
 */
async function resolveBlobWorkerUrl(workerUrl: string): Promise<string> {
  const existing = resolvedWorkerUrlCache.get(workerUrl);
  if (existing) return existing;
  const pending = (async () => {
    try {
      const res = await fetch(workerUrl, { credentials: "include" });
      if (res.ok) {
        const code = await res.text();
        if (code.length > 1000) {
          return URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
        }
      }
    } catch {
      // Fall back to the raw URL (e.g. offline/mock environments)
    }
    return workerUrl;
  })();
  resolvedWorkerUrlCache.set(workerUrl, pending);
  return pending;
}

async function loadPdfJs(workerUrl: string | null): Promise<PdfJsModule> {
  if (!pdfjsPromise) {
    pdfjsPromise = import("pdfjs-dist");
  }
  const mod = await pdfjsPromise;
  if (workerUrl) {
    const resolved = await resolveBlobWorkerUrl(workerUrl);
    if (mod.GlobalWorkerOptions.workerSrc !== resolved) {
      mod.GlobalWorkerOptions.workerSrc = resolved;
    }
  } else if (!mod.GlobalWorkerOptions.workerSrc) {
    try {
      mod.GlobalWorkerOptions.workerSrc = new URL(
        "pdfjs-dist/build/pdf.worker.min.mjs",
        import.meta.url,
      ).href;
    } catch {
      // Leave default when bundler has no static worker URL
    }
  }
  return mod;
}

/**
 * Concurrency-limited LIFO render queue (max 2 concurrent page renders) so scrolling fast
 * across a 20+ page paper never blasts 6 simultaneous Retina canvas + TextLayer renders.
 */
class PdfRenderQueue {
  private running = 0;
  private readonly pending: Array<{ run: () => Promise<void>; cancelled: boolean }> = [];
  constructor(private readonly maxConcurrency = 2) {}

  enqueue(fn: () => Promise<void>): () => void {
    const task = { run: fn, cancelled: false };
    this.pending.push(task);
    this.pump();
    return () => {
      task.cancelled = true;
      const idx = this.pending.indexOf(task);
      if (idx !== -1) this.pending.splice(idx, 1);
    };
  }

  private pump(): void {
    while (this.running < this.maxConcurrency && this.pending.length > 0) {
      // Pop from the end (LIFO) so the page the user just scrolled to renders first
      const next = this.pending.pop()!;
      if (next.cancelled) continue;
      this.running += 1;
      void next
        .run()
        .catch(() => {})
        .finally(() => {
          this.running -= 1;
          this.pump();
        });
    }
  }
}

const EMPTY_OVERLAYS: readonly PageOverlayItem[] = [];
const EMPTY_RECTS: readonly PdfRect[] = [];

function sameIntSet(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

export interface PdfSelectionPayload {
  page: number;
  x: number;
  y: number;
  rects: PdfRect[];
  selectedText: string;
  pageSize: { width: number; height: number };
  panelTop: number;
}

export interface PdfRegionPayload {
  page: number;
  rect: PdfRect;
  pageSize: { width: number; height: number };
  panelTop: number;
}

export interface PdfReviewViewProps {
  pdfUrl: string | null;
  pdfVersion: string | null;
  workerUrl: string | null;
  compiling: boolean;
  pdfStale?: boolean;
  compileMode?: "manual" | "auto";
  compileResult: TexCompileResponse | null;
  project: TexProjectInfo | null;
  engine: TexEngineChoice;
  rootFile: string;
  onEngineChange(engine: TexEngineChoice): void;
  onRootChange(rootFile: string): void;
  onRecompile(): void;
  onCancelCompile?(): void;
  onCompileModeChange?(mode: "manual" | "auto"): void;
  threads: readonly CommentThread[];
  marks: readonly Mark[];
  activeId: string | null;
  threadPdfBoxes: ReadonlyMap<string, TexForwardSyncHit[]>;
  markPdfBoxes: ReadonlyMap<string, TexForwardSyncHit[]>;
  flashTarget: { page: number; rects: PdfRect[]; seq: number } | null;
  onPageSizes?(sizes: Record<string, { width: number; height: number }>): void;
  onJumpToSource?(page: number, x: number, y: number, pageSize: { width: number; height: number }): void;
  onTextAction?(action: "comment" | "mark" | "edit" | "ask", payload: PdfSelectionPayload): void;
  onRegionComment?(payload: PdfRegionPayload): void;
  onSelectThread?(id: string, panelTop: number): void;
  onOpenMark?(id: string): void;
  onJumpError?(diag: TexDiagnostic): void;
  onAskAiFixErrors?(errors: TexDiagnostic[]): void;
}

interface PdfCapsuleState {
  top: number;
  left: number;
  payload: PdfSelectionPayload;
}

interface PageMeta {
  page: number;
  width: number;
  height: number;
}

interface PageOverlayItem {
  id: string;
  kind: "comment" | "mark";
  rects: PdfRect[];
  statusClass: string;
  region?: boolean;
  title?: string;
}

interface DragRegionState {
  page: number;
  startX: number;
  startY: number;
  curX: number;
  curY: number;
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

const PdfPageView = memo(function PdfPageView({
  pdfjs,
  doc,
  renderQueue,
  meta,
  scale,
  visible,
  overlays,
  flashRects,
  flashSeq,
  dragRect,
  onSelectOverlay,
  onPageDoubleClick,
  onRegionPointerDown,
  onActualPageSize,
}: {
  pdfjs: PdfJsModule;
  doc: PdfDocumentProxy;
  renderQueue: PdfRenderQueue;
  meta: PageMeta;
  scale: number;
  visible: boolean;
  overlays: readonly PageOverlayItem[];
  flashRects: readonly PdfRect[];
  flashSeq: number;
  dragRect: PdfRect | null;
  onSelectOverlay(item: PageOverlayItem, clientY: number): void;
  onPageDoubleClick(page: number, xNorm: number, yNorm: number): void;
  onRegionPointerDown(page: number, e: React.MouseEvent<HTMLDivElement>): void;
  onActualPageSize(page: number, width: number, height: number): void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const pageWrapRef = useRef<HTMLDivElement>(null);
  const renderedKeyRef = useRef<string>("");

  const cssW = Math.max(1, Math.round(meta.width * scale));
  const cssH = Math.max(1, Math.round(meta.height * scale));

  useEffect(() => {
    const canvas = canvasRef.current;
    const textEl = textLayerRef.current;
    if (!visible) {
      // Immediately evict off-screen GPU canvas backing store & TextLayer DOM nodes so
      // scrolling a 20–50 page paper keeps GPU memory & DOM span counts strictly O(1).
      renderedKeyRef.current = "";
      if (canvas && (canvas.width !== 0 || canvas.height !== 0)) {
        canvas.width = 0;
        canvas.height = 0;
        canvas.style.width = "";
        canvas.style.height = "";
      }
      if (textEl && textEl.childNodes.length > 0) {
        textEl.replaceChildren();
      }
      return;
    }

    const renderKey = `${meta.page}@${scale.toFixed(3)}`;
    if (renderedKeyRef.current === renderKey && canvas && canvas.width > 0) return;

    let cancelled = false;
    let renderTask: { cancel(): void; promise: Promise<void> } | null = null;
    let textLayerInst: { cancel(): void; render(): Promise<void> } | null = null;
    let textTimer: ReturnType<typeof setTimeout> | null = null;

    const cancelQueue = renderQueue.enqueue(async () => {
      if (cancelled) return;
      try {
        const pageProxy: PdfPageProxy = await doc.getPage(meta.page);
        if (cancelled) return;
        const unitVp = pageProxy.getViewport({ scale: 1 });
        if (Math.abs(unitVp.width - meta.width) > 1.5 || Math.abs(unitVp.height - meta.height) > 1.5) {
          onActualPageSize(meta.page, unitVp.width, unitVp.height);
        }
        const viewport = pageProxy.getViewport({ scale });
        // Cap DPR at 2 (crisp Retina on HiDPI screens while cutting GPU pixel memory vs 2.5x)
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const curCanvas = canvasRef.current;
        if (curCanvas) {
          const ctx = curCanvas.getContext("2d", { alpha: false });
          if (ctx) {
            curCanvas.width = Math.max(1, Math.floor(viewport.width * dpr));
            curCanvas.height = Math.max(1, Math.floor(viewport.height * dpr));
            curCanvas.style.width = `${viewport.width}px`;
            curCanvas.style.height = `${viewport.height}px`;
            const task = pageProxy.render({
              canvasContext: ctx,
              canvas: curCanvas,
              viewport,
              transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
            });
            renderTask = task;
            await task.promise;
            if (!cancelled) renderedKeyRef.current = renderKey;
          }
        }
        if (cancelled) return;

        // Defer TextLayer DOM construction briefly so fast scrolling never churns thousands of spans
        textTimer = setTimeout(() => {
          textTimer = null;
          if (cancelled) return;
          void (async () => {
            try {
              const curTextEl = textLayerRef.current;
              if (!curTextEl || cancelled) return;
              const textContent = await pageProxy.getTextContent();
              if (cancelled || !textLayerRef.current) return;
              curTextEl.replaceChildren();
              curTextEl.style.setProperty("--total-scale-factor", String(viewport.scale));
              curTextEl.style.setProperty("--scale-round-x", "1px");
              curTextEl.style.setProperty("--scale-round-y", "1px");
              if (typeof pdfjs.setLayerDimensions === "function") {
                pdfjs.setLayerDimensions(curTextEl, viewport);
              }
              const layer = new pdfjs.TextLayer({
                textContentSource: textContent,
                container: curTextEl,
                viewport,
              });
              textLayerInst = layer;
              await layer.render();
            } catch {
              // Ignore expected render cancellations on rapid scroll/zoom
            }
          })();
        }, 120);
      } catch {
        // Ignore expected render cancellations on rapid zoom/scroll/recompile
      }
    });

    return () => {
      cancelled = true;
      cancelQueue();
      if (textTimer !== null) clearTimeout(textTimer);
      try { renderTask?.cancel(); } catch { /* ignore */ }
      try { textLayerInst?.cancel(); } catch { /* ignore */ }
    };
  }, [pdfjs, doc, renderQueue, meta.page, meta.width, meta.height, scale, visible, onActualPageSize]);

  return (
    <div
      ref={pageWrapRef}
      className="ds-pdf-page"
      data-page={meta.page}
      style={{ width: cssW, height: cssH }}
      onMouseDown={(e) => onRegionPointerDown(meta.page, e)}
      onDoubleClick={(e) => {
        const box = pageWrapRef.current?.getBoundingClientRect();
        if (!box || box.width <= 0 || box.height <= 0) return;
        const xNorm = clamp01((e.clientX - box.left) / box.width);
        const yNorm = clamp01((e.clientY - box.top) / box.height);
        onPageDoubleClick(meta.page, xNorm, yNorm);
      }}
    >
      <canvas ref={canvasRef} className="ds-pdf-canvas" width={0} height={0} />
      <div ref={textLayerRef} className="textLayer" />
      <div className="ds-pdf-overlay">
        {overlays.map((item) =>
          item.rects.map((r, idx) => (
            <div
              key={`${item.kind}-${item.id}-${idx}`}
              className={`ds-pdf-hl ${item.statusClass}${item.region ? " ds-pdf-hl-region" : ""}`}
              title={item.title}
              style={{
                left: `${r.x * 100}%`,
                top: `${r.y * 100}%`,
                width: `${r.w * 100}%`,
                height: `${r.h * 100}%`,
              }}
              onClick={(e) => {
                e.stopPropagation();
                onSelectOverlay(item, e.clientY);
              }}
            />
          )),
        )}
        {dragRect && (
          <div
            className="ds-pdf-drag-box"
            style={{
              left: `${dragRect.x * 100}%`,
              top: `${dragRect.y * 100}%`,
              width: `${dragRect.w * 100}%`,
              height: `${dragRect.h * 100}%`,
            }}
          />
        )}
        {flashRects.map((r, idx) => (
          <div
            key={`flash-${flashSeq}-${idx}`}
            className="ds-pdf-flash"
            style={{
              left: `${r.x * 100}%`,
              top: `${r.y * 100}%`,
              width: `${r.w * 100}%`,
              height: `${r.h * 100}%`,
            }}
          />
        ))}
      </div>
      <span className="ds-pdf-page-num">{meta.page}</span>
    </div>
  );
});

export function PdfReviewView({
  pdfUrl,
  pdfVersion,
  workerUrl,
  compiling,
  pdfStale = false,
  compileMode = "manual",
  compileResult,
  project,
  engine,
  rootFile,
  onEngineChange,
  onRootChange,
  onRecompile,
  onCancelCompile,
  onCompileModeChange,
  threads,
  marks,
  activeId,
  threadPdfBoxes,
  markPdfBoxes,
  flashTarget,
  onPageSizes,
  onJumpToSource,
  onTextAction,
  onRegionComment,
  onSelectThread,
  onOpenMark,
  onJumpError,
  onAskAiFixErrors,
}: PdfReviewViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [pdfjs, setPdfjs] = useState<PdfJsModule | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PdfDocumentProxy | null>(null);
  const [pages, setPages] = useState<PageMeta[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [zoomMode, setZoomMode] = useState<"fit" | "fixed">("fit");
  const [fixedScale, setFixedScale] = useState(1.15);
  const [containerWidth, setContainerWidth] = useState(720);
  const [visiblePages, setVisiblePages] = useState<Set<number>>(() => new Set([1, 2]));
  const [currentPage, setCurrentPage] = useState(1);
  const [regionMode, setRegionMode] = useState(false);
  const [darkPaper, setDarkPaper] = useState(false);
  const [errorsExpanded, setErrorsExpanded] = useState(false);
  const [capsule, setCapsule] = useState<PdfCapsuleState | null>(null);
  const [dragRegion, setDragRegion] = useState<DragRegionState | null>(null);

  const onPageSizesRef = useRef(onPageSizes);
  onPageSizesRef.current = onPageSizes;
  const onSelectThreadRef = useRef(onSelectThread);
  onSelectThreadRef.current = onSelectThread;
  const onOpenMarkRef = useRef(onOpenMark);
  onOpenMarkRef.current = onOpenMark;
  const onJumpToSourceRef = useRef(onJumpToSource);
  onJumpToSourceRef.current = onJumpToSource;
  const threadPdfBoxesRef = useRef(threadPdfBoxes);
  threadPdfBoxesRef.current = threadPdfBoxes;
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const pageMapRef = useRef<Map<number, PageMeta>>(new Map());
  const renderQueueRef = useRef<PdfRenderQueue>(new PdfRenderQueue(2));
  const currentPageRef = useRef(1);
  currentPageRef.current = currentPage;
  const intersectingPagesRef = useRef<Set<number>>(new Set());

  const handleSelectOverlay = useCallback((item: PageOverlayItem, clientY: number) => {
    const hostTop = hostRef.current?.getBoundingClientRect().top ?? 0;
    const panelTop = Math.max(8, clientY - hostTop - 12);
    if (item.kind === "comment") onSelectThreadRef.current?.(item.id, panelTop);
    else onOpenMarkRef.current?.(item.id);
  }, []);

  const handlePageDoubleClick = useCallback((p: number, x: number, y: number) => {
    const meta = pageMapRef.current.get(p) ?? { page: p, width: 612, height: 792 };
    onJumpToSourceRef.current?.(p, x, y, { width: meta.width, height: meta.height });
  }, []);

  const handleActualPageSize = useCallback((pageNum: number, width: number, height: number) => {
    const prev = pageMapRef.current.get(pageNum);
    if (prev && Math.abs(prev.width - width) <= 1.5 && Math.abs(prev.height - height) <= 1.5) return;
    pageMapRef.current.set(pageNum, { page: pageNum, width, height });
    setPages((list) => list.map((m) => (m.page === pageNum ? { page: pageNum, width, height } : m)));
    const sizesRecord: Record<string, { width: number; height: number }> = {};
    for (const [p, m] of pageMapRef.current) sizesRecord[String(p)] = { width: m.width, height: m.height };
    onPageSizesRef.current?.(sizesRecord);
  }, []);

  // Track scroller width for responsive fit-width zoom (debounced + jitter-filtered to avoid
  // redrawing every canvas when scrollbars appear or pane resizes by a few pixels).
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let timer = 0;
    const applyWidth = () => {
      const w = el.clientWidth;
      if (w > 100) {
        setContainerWidth((prev) => (Math.abs(prev - w) >= 8 ? w : prev));
      }
    };
    if (el.clientWidth > 100) setContainerWidth(el.clientWidth);
    const ro = new ResizeObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(applyWidth, 120);
    });
    ro.observe(el);
    return () => {
      window.clearTimeout(timer);
      ro.disconnect();
    };
  }, []);

  // Load PDF document via authenticated fetch + real Blob Web Worker (O(1) initial page open).
  useEffect(() => {
    if (!pdfUrl) {
      setPdfDoc(null);
      setPages([]);
      return;
    }
    let cancelled = false;
    const ac = new AbortController();
    let loadingTask: { destroy(): Promise<void>; promise: Promise<PdfDocumentProxy> } | null = null;
    let loadedDoc: PdfDocumentProxy | null = null;
    const savedScrollTop = scrollerRef.current?.scrollTop ?? 0;

    void (async () => {
      try {
        const [mod, res] = await Promise.all([
          loadPdfJs(workerUrl),
          fetch(pdfUrl, { credentials: "include", signal: ac.signal }),
        ]);
        if (cancelled) return;
        if (!res.ok) throw new Error(`PDF 加载失败（HTTP ${res.status}）`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (cancelled) return;
        setPdfjs(mod);
        const task = mod.getDocument({
          data: bytes,
          useSystemFonts: true,
        });
        loadingTask = task;
        const doc = await task.promise;
        if (cancelled) {
          void (doc as { destroy?: () => Promise<void> }).destroy?.();
          return;
        }
        loadedDoc = doc;
        // O(1) instant open: probe page 1 only and seed remaining pages with page 1 dimensions
        // (lazy per-page correction runs when a differently-sized page enters the viewport).
        const firstPage = await doc.getPage(1);
        if (cancelled) return;
        const firstVp = firstPage.getViewport({ scale: 1 });
        const metas: PageMeta[] = [];
        const sizesRecord: Record<string, { width: number; height: number }> = {};
        const pMap = new Map<number, PageMeta>();
        for (let p = 1; p <= doc.numPages; p++) {
          const meta = { page: p, width: firstVp.width, height: firstVp.height };
          metas.push(meta);
          pMap.set(p, meta);
          sizesRecord[String(p)] = { width: firstVp.width, height: firstVp.height };
        }
        pageMapRef.current = pMap;
        intersectingPagesRef.current.clear();
        setLoadError(null);
        setPdfDoc(doc);
        setPages(metas);
        setVisiblePages(new Set(metas.slice(0, 2).map((m) => m.page)));
        onPageSizesRef.current?.(sizesRecord);
        if (savedScrollTop > 0) {
          requestAnimationFrame(() => {
            if (scrollerRef.current) scrollerRef.current.scrollTop = savedScrollTop;
          });
        }
      } catch (err) {
        if (!cancelled && !(err instanceof DOMException && err.name === "AbortError")) {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      }
    })();

    return () => {
      cancelled = true;
      ac.abort();
      void loadingTask?.destroy().catch(() => {});
      void (loadedDoc as { destroy?: () => Promise<void> } | null)?.destroy?.().catch(() => {});
    };
  }, [pdfUrl, pdfVersion, workerUrl]);

  // Auto-open error drawer when a real compile fails with errors; collapse when compile succeeds
  useEffect(() => {
    if (!compileResult) return;
    if (compileResult.toolchain === "existing-pdf") {
      setErrorsExpanded(false);
    } else if (!compileResult.compiled && compileResult.errors.length > 0) {
      setErrorsExpanded(true);
    } else if (compileResult.compiled) {
      setErrorsExpanded(false);
    }
  }, [compileResult]);

  // IntersectionObserver for strict bounded virtualization (at most intersecting + ±1 buffer)
  // with zero React re-renders when visible page membership has not changed.
  const pageCount = pages.length;
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || pageCount === 0 || typeof IntersectionObserver === "undefined") return;
    const intersecting = intersectingPagesRef.current;
    const io = new IntersectionObserver(
      (entries) => {
        let bestPage = -1;
        let bestRatio = 0;
        for (const entry of entries) {
          const p = Number((entry.target as HTMLElement).dataset.page);
          if (!Number.isFinite(p)) continue;
          if (entry.isIntersecting) {
            intersecting.add(p);
            if (entry.intersectionRatio > bestRatio) {
              bestRatio = entry.intersectionRatio;
              bestPage = p;
            }
          } else {
            intersecting.delete(p);
          }
        }
        if (bestPage > 0 && bestPage !== currentPageRef.current) {
          setCurrentPage(bestPage);
        }
        const next = new Set<number>();
        if (intersecting.size > 0) {
          let minP = Infinity;
          let maxP = -Infinity;
          for (const p of intersecting) {
            next.add(p);
            if (p < minP) minP = p;
            if (p > maxP) maxP = p;
          }
          if (minP > 1) next.add(minP - 1);
          if (maxP < pageCount) next.add(maxP + 1);
        } else {
          next.add(Math.max(1, Math.min(pageCount, currentPageRef.current)));
        }
        setVisiblePages((prev) => (sameIntSet(prev, next) ? prev : next));
      },
      { root: scroller, rootMargin: "160px 0px", threshold: [0, 0.25] },
    );
    for (const el of Array.from(scroller.querySelectorAll<HTMLElement>(".ds-pdf-page[data-page]"))) {
      io.observe(el);
    }
    return () => io.disconnect();
  }, [pageCount]);

  // Scroll to page when `flashTarget` triggers (source -> PDF forward sync)
  useEffect(() => {
    if (!flashTarget || !scrollerRef.current) return;
    const pageEl = scrollerRef.current.querySelector<HTMLElement>(`.ds-pdf-page[data-page="${flashTarget.page}"]`);
    if (pageEl) {
      pageEl.scrollIntoView({ block: "center", behavior: "smooth" });
      setCurrentPage(flashTarget.page);
    }
  }, [flashTarget]);

  // Scroll to page ONLY when `activeId` itself changes (never fight user scrolling on unrelated re-renders)
  useEffect(() => {
    if (!activeId || !scrollerRef.current) return;
    const hits = threadPdfBoxesRef.current.get(activeId);
    const activeThread = threadsRef.current.find((t) => t.id === activeId);
    const page = hits?.[0]?.page ?? activeThread?.anchor?.pdfHint?.page;
    if (!page) return;
    const pageEl = scrollerRef.current.querySelector<HTMLElement>(`.ds-pdf-page[data-page="${page}"]`);
    pageEl?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [activeId]);

  const effectiveScale = useMemo(() => {
    if (zoomMode === "fixed") return fixedScale;
    const baseWidth = pages[0]?.width ?? 612;
    return Math.max(0.55, Math.min(2.2, (containerWidth - 40) / baseWidth));
  }, [zoomMode, fixedScale, pages, containerWidth]);

  // Group all comment & mark overlays by 1-based page number
  const overlaysByPage = useMemo(() => {
    const map = new Map<number, PageOverlayItem[]>();
    const push = (page: number, item: PageOverlayItem) => {
      let arr = map.get(page);
      if (!arr) {
        arr = [];
        map.set(page, arr);
      }
      arr.push(item);
    };

    for (const t of threads) {
      if (t.scope !== "selection") continue;
      const handled = isAgentHandledThread(t);
      const statusClass =
        t.id === activeId
          ? "ds-pdf-hl-active"
          : t.status === "resolved"
            ? "ds-pdf-hl-resolved"
            : handled
              ? "ds-pdf-hl-handled"
              : "ds-pdf-hl-open";
      const hint = t.anchor?.pdfHint;
      const syncHits = threadPdfBoxes.get(t.id);
      const title = `${t.file}${t.resolvedRange ? ` · L${t.resolvedRange.startLine}` : ""}: ${t.messages[0]?.body.slice(0, 60) ?? ""}`;

      const useHint =
        Boolean(hint && hint.rects.length > 0) &&
        (!syncHits ||
          syncHits.length === 0 ||
          (syncHits.some((h) => h.page === hint!.page) &&
            (hint!.pdfVersion ? hint!.pdfVersion === pdfVersion : hint!.kind === "region")));

      if (useHint && hint) {
        push(hint.page, { id: t.id, kind: "comment", rects: hint.rects, statusClass, region: hint.kind === "region", title });
      } else if (syncHits && syncHits.length > 0) {
        for (const hit of syncHits) {
          push(hit.page, { id: t.id, kind: "comment", rects: hit.rects, statusClass, region: hint?.kind === "region", title });
        }
      }
    }

    for (const m of marks) {
      const hint = m.anchor.pdfHint;
      const syncHits = markPdfBoxes.get(m.id);
      const statusClass = `ds-pdf-mark-${m.kind}`;
      const title = m.note ? `${m.file}: ${m.note}` : m.file;
      const useHint =
        Boolean(hint && hint.rects.length > 0) &&
        (!syncHits ||
          syncHits.length === 0 ||
          (syncHits.some((h) => h.page === hint!.page) &&
            (hint!.pdfVersion ? hint!.pdfVersion === pdfVersion : hint!.kind === "region")));
      if (useHint && hint) {
        push(hint.page, { id: m.id, kind: "mark", rects: hint.rects, statusClass, title });
      } else if (syncHits && syncHits.length > 0) {
        for (const hit of syncHits) {
          push(hit.page, { id: m.id, kind: "mark", rects: hit.rects, statusClass, title });
        }
      }
    }
    return map;
  }, [threads, marks, activeId, threadPdfBoxes, markPdfBoxes, pdfVersion]);

  // Text selection mouseup → show floating `.ds-capsule`
  const handleScrollerMouseUp = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if ((e.target as HTMLElement).closest?.(".ds-capsule")) return;
      if (dragRegion) {
        const scroller = scrollerRef.current;
        const pageEl = scroller?.querySelector<HTMLElement>(`.ds-pdf-page[data-page="${dragRegion.page}"]`);
        const box = pageEl?.getBoundingClientRect();
        const hostBox = hostRef.current?.getBoundingClientRect();
        const x = Math.min(dragRegion.startX, dragRegion.curX);
        const y = Math.min(dragRegion.startY, dragRegion.curY);
        const w = Math.abs(dragRegion.curX - dragRegion.startX);
        const h = Math.abs(dragRegion.curY - dragRegion.startY);
        const page = dragRegion.page;
        setDragRegion(null);
        if (box && w * box.width >= 12 && h * box.height >= 12) {
          const meta = pageMapRef.current.get(page) ?? { page, width: 612, height: 792 };
          const panelTop = hostBox ? Math.max(8, box.top + y * box.height - hostBox.top) : 8;
          onRegionComment?.({
            page,
            rect: { x, y, w, h },
            pageSize: { width: meta.width, height: meta.height },
            panelTop,
          });
          setRegionMode(false);
        }
        return;
      }

      const sel = window.getSelection();
      const text = sel?.toString().trim() ?? "";
      if (!sel || sel.isCollapsed || text.length === 0 || sel.rangeCount === 0) {
        setCapsule(null);
        return;
      }
      const range = sel.getRangeAt(0);
      const anchorEl =
        range.commonAncestorContainer instanceof Element
          ? range.commonAncestorContainer
          : range.commonAncestorContainer.parentElement;
      const pageEl = anchorEl?.closest?.(".ds-pdf-page[data-page]") as HTMLElement | null;
      const scroller = scrollerRef.current;
      const host = hostRef.current;
      if (!pageEl || !scroller || !host) {
        setCapsule(null);
        return;
      }
      const pageNum = Number(pageEl.dataset.page);
      const pageBox = pageEl.getBoundingClientRect();
      const scrollerBox = scroller.getBoundingClientRect();
      const hostBox = host.getBoundingClientRect();
      if (pageBox.width <= 0 || pageBox.height <= 0) return;

      const rawRects = Array.from(range.getClientRects()).filter((r) => r.width > 1 && r.height > 1);
      const normRects: PdfRect[] = rawRects.map((r) => ({
        x: clamp01((r.left - pageBox.left) / pageBox.width),
        y: clamp01((r.top - pageBox.top) / pageBox.height),
        w: clamp01(r.width / pageBox.width),
        h: clamp01(r.height / pageBox.height),
      }));
      if (normRects.length === 0) {
        setCapsule(null);
        return;
      }
      const first = normRects[0]!;
      const bound = range.getBoundingClientRect();
      const visibleTop = bound.top - scrollerBox.top;
      const contentTop = visibleTop + scroller.scrollTop;
      const meta = pageMapRef.current.get(pageNum) ?? { page: pageNum, width: 612, height: 792 };

      setCapsule({
        top: visibleTop >= 44 ? contentTop - 34 : contentTop + bound.height + 6,
        left: Math.max(8, Math.min(bound.left - scrollerBox.left + scroller.scrollLeft, scroller.clientWidth - 260)),
        payload: {
          page: pageNum,
          x: clamp01(first.x + first.w / 2),
          y: clamp01(first.y + first.h / 2),
          rects: normRects,
          selectedText: text,
          pageSize: { width: meta.width, height: meta.height },
          panelTop: Math.max(8, bound.top - hostBox.top),
        },
      });
    },
    [dragRegion, onRegionComment],
  );

  const handleRegionPointerDown = useCallback(
    (page: number, e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      if (!regionMode && !e.altKey) return;
      const pageEl = e.currentTarget;
      const box = pageEl.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return;
      e.preventDefault();
      setCapsule(null);
      const x = clamp01((e.clientX - box.left) / box.width);
      const y = clamp01((e.clientY - box.top) / box.height);
      setDragRegion({ page, startX: x, startY: y, curX: x, curY: y });
    },
    [regionMode],
  );

  const handleScrollerMouseMove = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!dragRegion || !scrollerRef.current) return;
      const pageEl = scrollerRef.current.querySelector<HTMLElement>(`.ds-pdf-page[data-page="${dragRegion.page}"]`);
      const box = pageEl?.getBoundingClientRect();
      if (!box || box.width <= 0 || box.height <= 0) return;
      const x = clamp01((e.clientX - box.left) / box.width);
      const y = clamp01((e.clientY - box.top) / box.height);
      setDragRegion((prev) => (prev ? { ...prev, curX: x, curY: y } : null));
    },
    [dragRegion],
  );

  const jumpToPage = (targetPage: number) => {
    const clamped = Math.max(1, Math.min(pages.length, targetPage));
    const el = scrollerRef.current?.querySelector<HTMLElement>(`.ds-pdf-page[data-page="${clamped}"]`);
    el?.scrollIntoView({ block: "start", behavior: "smooth" });
    setCurrentPage(clamped);
  };

  const errorCount = compileResult?.errors.length ?? 0;

  return (
    <div ref={hostRef} className={`ds-pdf-host${darkPaper ? " ds-pdf-dark-paper" : ""}`}>
      <div className="ds-pdf-bar" role="toolbar" aria-label="PDF 审阅控制栏">
        <span className="ds-pdf-bar-group">
          <button type="button" className="ds-btn" disabled={currentPage <= 1} onClick={() => jumpToPage(currentPage - 1)} title="上一页" aria-label="上一页">‹</button>
          <span className="ds-pdf-page-ind">{pages.length > 0 ? `${currentPage} / ${pages.length}` : "—"}</span>
          <button type="button" className="ds-btn" disabled={currentPage >= pages.length} onClick={() => jumpToPage(currentPage + 1)} title="下一页" aria-label="下一页">›</button>
        </span>

        <span className="ds-pdf-bar-group">
          <button
            type="button"
            className="ds-btn"
            onClick={() => {
              setZoomMode("fixed");
              setFixedScale((s) => Math.max(0.55, Math.round((s - 0.15) * 100) / 100));
            }}
            title="缩小"
          >
            −
          </button>
          <span className="ds-pdf-zoom-ind">{Math.round(effectiveScale * 100)}%</span>
          <button
            type="button"
            className="ds-btn"
            onClick={() => {
              setZoomMode("fixed");
              setFixedScale((s) => Math.min(2.4, Math.round((s + 0.15) * 100) / 100));
            }}
            title="放大"
          >
            +
          </button>
          <button
            type="button"
            className={`ds-btn${zoomMode === "fit" ? " ds-on" : ""}`}
            onClick={() => setZoomMode("fit")}
            title="适应窗口宽度"
          >
            适宽
          </button>
        </span>

        <button
          type="button"
          className={`ds-btn${regionMode ? " ds-on" : ""}`}
          onClick={() => {
            setRegionMode((v) => !v);
            setCapsule(null);
          }}
          title="在 PDF 上拉矩形框批注图表或公式（也可按住 Option/Alt 直接拖框）"
        >
          框选图/表
        </button>

        <button
          type="button"
          className={`ds-btn${darkPaper ? " ds-on" : ""}`}
          onClick={() => setDarkPaper((v) => !v)}
          title="切换护眼暗底纸张滤镜"
        >
          暗底
        </button>

        <span className="ds-spacer" />

        {project && project.candidateRoots.length > 1 && (
          <select
            className="ds-pdf-select"
            aria-label="主文件"
            title="编译主文件"
            value={rootFile}
            onChange={(e) => onRootChange(e.target.value)}
          >
            {project.candidateRoots.map((r) => (
              <option key={r} value={r}>
                主文件: {r}
              </option>
            ))}
          </select>
        )}

        <select
          className="ds-pdf-select"
          aria-label="编译引擎"
          title="LaTeX 编译引擎"
          value={engine}
          onChange={(e) => onEngineChange(e.target.value as TexEngineChoice)}
        >
          <option value="auto">自动 ({project?.detectedEngine ?? "pdflatex"})</option>
          <option value="pdflatex">pdflatex</option>
          <option value="xelatex">xelatex</option>
          <option value="lualatex">lualatex</option>
          <option value="tectonic">tectonic</option>
        </select>

        {compiling ? (
          <span className="ds-pdf-status ds-pdf-status-busy">后台编译中…</span>
        ) : compileResult?.toolchain === "existing-pdf" ? (
          <span className="ds-pdf-status" title="本机未检测到 LaTeX 编译器，当前展示已有 PDF（只读预览）">
            已有 PDF（无编译器）
          </span>
        ) : compileResult && !compileResult.compiled ? (
          <button
            type="button"
            className="ds-pdf-status ds-pdf-status-err"
            onClick={() => setErrorsExpanded((v) => !v)}
            title="点击展开或收起编译错误详情"
          >
            {errorCount > 0 ? `${errorCount} 个错误` : "编译失败"} {errorsExpanded ? "▴" : "▾"}
          </button>
        ) : pdfStale && pdfUrl ? (
          <span className="ds-pdf-status ds-pdf-status-stale" title="源码已变更，点击顶栏「编译」更新 PDF（⌘B）">
            源码已更新
          </span>
        ) : compileResult?.compiled ? (
          <span className="ds-pdf-status ds-pdf-status-ok" title={`引擎: ${compileResult.engine} · 耗时 ${compileResult.durationMs}ms`}>
            ✓ {(compileResult.durationMs / 1000).toFixed(1)}s
          </span>
        ) : null}

        {onCompileModeChange && (
          <button
            type="button"
            className={`ds-btn${compileMode === "auto" ? " ds-on" : ""}`}
            onClick={() => onCompileModeChange(compileMode === "auto" ? "manual" : "auto")}
            title={compileMode === "auto" ? "当前：保存时自动编译（点击切回手动）" : "当前：手动编译（点击开启保存时自动编译）"}
          >
            {compileMode === "auto" ? "保存自动" : "手动"}
          </button>
        )}
      </div>

      {errorsExpanded && compileResult && !compileResult.compiled && compileResult.toolchain !== "existing-pdf" && (
        <div className="ds-pdf-errors" role="alert">
          <div className="ds-pdf-errors-head">
            <span>{pdfUrl ? "编译未通过（已保留上一份可读 PDF）" : "编译未通过"}</span>
            <span className="ds-spacer" />
            {onAskAiFixErrors && compileResult.errors.length > 0 && (
              <button type="button" className="ds-btn ds-btn-primary" onClick={() => onAskAiFixErrors(compileResult.errors)}>
                发给 AI 修复
              </button>
            )}
            <button type="button" className="ds-btn" onClick={() => setErrorsExpanded(false)}>
              收起
            </button>
          </div>
          <ul className="ds-pdf-error-list">
            {compileResult.errors.map((err, idx) => (
              <li key={idx} className="ds-pdf-error-item">
                {(err.file || err.line) && (
                  <button type="button" className="ds-pdf-error-loc" onClick={() => onJumpError?.(err)}>
                    {err.file ?? rootFile}
                    {err.line ? `:L${err.line}` : ""}
                  </button>
                )}
                <span className="ds-pdf-error-msg">{err.message}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div
        ref={scrollerRef}
        className={`ds-pdf-scroller${regionMode ? " ds-pdf-region-mode" : ""}`}
        onMouseUp={handleScrollerMouseUp}
        onMouseMove={handleScrollerMouseMove}
        onScroll={() => setCapsule(null)}
      >
        {capsule && onTextAction && (
          <div
            className="ds-capsule ds-capsule-readonly"
            style={{ top: capsule.top, left: capsule.left }}
            role="toolbar"
            aria-label="PDF 选中操作"
          >
            <button
              type="button"
              className="ds-capsule-btn ds-capsule-comment"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onTextAction("comment", capsule.payload);
                window.getSelection()?.removeAllRanges();
                setCapsule(null);
              }}
            >
              批注
            </button>
            <button
              type="button"
              className="ds-capsule-btn ds-capsule-mark"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onTextAction("mark", capsule.payload);
                window.getSelection()?.removeAllRanges();
                setCapsule(null);
              }}
            >
              标记
            </button>
            <button
              type="button"
              className="ds-capsule-btn ds-capsule-edit"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onTextAction("edit", capsule.payload);
                window.getSelection()?.removeAllRanges();
                setCapsule(null);
              }}
            >
              改写 ⌘K
            </button>
            <button
              type="button"
              className="ds-capsule-btn ds-capsule-ask"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onTextAction("ask", capsule.payload);
                window.getSelection()?.removeAllRanges();
                setCapsule(null);
              }}
            >
              提问
            </button>
          </div>
        )}

        {!pdfUrl && !compiling && (
          <div className="ds-pdf-empty">
            <strong>{compileResult && !compileResult.compiled ? "尚未生成 PDF" : "当前为按需编译模式"}</strong>
            <div>
              {compileResult && !compileResult.compiled
                ? compileResult.errors[0]?.message ?? "请查看上方错误详情，或切到源码编辑态修改后点击「编译」。"
                : "为避免打开项目时卡顿，插件默认不自动编译。需要查看排版效果时点击下方按钮（或按 ⌘B）在后台编译，编译期间可继续在源码视图编辑。"}
            </div>
            <button type="button" className="ds-btn ds-btn-primary" onClick={onRecompile}>
              立即后台编译 PDF（⌘B）
            </button>
          </div>
        )}

        {loadError && (
          <div className="ds-pdf-empty">
            <strong>PDF 加载失败</strong>
            <div>{loadError}</div>
          </div>
        )}

        {pdfjs &&
          pdfDoc &&
          pages.map((meta) => {
            const activeDragRect =
              dragRegion && dragRegion.page === meta.page
                ? {
                    x: Math.min(dragRegion.startX, dragRegion.curX),
                    y: Math.min(dragRegion.startY, dragRegion.curY),
                    w: Math.abs(dragRegion.curX - dragRegion.startX),
                    h: Math.abs(dragRegion.curY - dragRegion.startY),
                  }
                : null;
            return (
              <PdfPageView
                key={`${pdfVersion ?? "v0"}-${meta.page}`}
                pdfjs={pdfjs}
                doc={pdfDoc}
                renderQueue={renderQueueRef.current}
                meta={meta}
                scale={effectiveScale}
                visible={visiblePages.has(meta.page)}
                overlays={overlaysByPage.get(meta.page) ?? EMPTY_OVERLAYS}
                flashRects={flashTarget?.page === meta.page ? flashTarget.rects : EMPTY_RECTS}
                flashSeq={flashTarget?.seq ?? 0}
                dragRect={activeDragRect}
                onSelectOverlay={handleSelectOverlay}
                onPageDoubleClick={handlePageDoubleClick}
                onRegionPointerDown={handleRegionPointerDown}
                onActualPageSize={handleActualPageSize}
              />
            );
          })}
      </div>
    </div>
  );
}
