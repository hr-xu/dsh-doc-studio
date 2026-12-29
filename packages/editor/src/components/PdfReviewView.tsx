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
import {
  clampPdfDpr,
  DEFAULT_MAX_SINGLE_PAGE_PIXELS,
  estimatePdfCanvasBytes,
  PdfPriorityQueue,
  PdfResidencyManager,
  type CanvasReservationResult,
  type PdfResidencyConfig,
  type PriorityTaskHandle,
} from "../pdf-perf.js";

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
      // Allow retry on subsequent loads instead of caching a transient failure forever.
    }
    resolvedWorkerUrlCache.delete(workerUrl);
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

const EMPTY_OVERLAYS: readonly PageOverlayItem[] = [];
const EMPTY_RECTS: readonly PdfRect[] = [];

function sameIntSet(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

export interface PdfLoadedIdentity {
  rootFile: string;
  pdfVersion: string | null;
  docGen: number;
}

export interface PdfSelectionPayload {
  page: number;
  x: number;
  y: number;
  rects: PdfRect[];
  selectedText: string;
  pageSize: { width: number; height: number };
  panelTop: number;
  docGen?: number;
  pdfVersion?: string | null;
  rootFile?: string;
}

export interface PdfRegionPayload {
  page: number;
  rect: PdfRect;
  pageSize: { width: number; height: number };
  panelTop: number;
  docGen?: number;
  pdfVersion?: string | null;
  rootFile?: string;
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
  onLoadedIdentity?(identity: PdfLoadedIdentity | null): void;
  onJumpToSource?(
    page: number,
    x: number,
    y: number,
    pageSize: { width: number; height: number },
    identity?: PdfLoadedIdentity,
  ): void;
  onTextAction?(action: "comment" | "mark" | "edit" | "ask", payload: PdfSelectionPayload): void;
  onRegionComment?(payload: PdfRegionPayload): void;
  onSelectThread?(id: string, panelTop: number): void;
  onOpenMark?(id: string): void;
  onJumpError?(diag: TexDiagnostic): void;
  onAskAiFixErrors?(errors: TexDiagnostic[]): void;
  /** Optional override for PDF canvas/text LRU residency budgets (primarily for tests). */
  residencyConfig?: PdfResidencyConfig;
}

interface PdfCapsuleState {
  top: number;
  left: number;
  docGen: number;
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
  docGen: number;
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
  docGen,
  pdfVersion,
  canvasQueue,
  textQueue,
  meta,
  scale,
  devicePixelRatio,
  shouldRenderCanvas,
  keepCanvas,
  isResidentCanvas,
  shouldRenderText,
  keepText,
  isResidentText,
  renderPriority,
  overlays,
  flashRects,
  flashSeq,
  dragRect,
  onSelectOverlay,
  onPageDoubleClick,
  onRegionPointerDown,
  onActualPageSize,
  onReserveCanvas,
  onReleaseCanvasReservation,
  onCanvasReady,
  onTextLayerReady,
  onRegisterNode,
}: {
  pdfjs: PdfJsModule;
  doc: PdfDocumentProxy;
  docGen: number;
  pdfVersion: string | null;
  canvasQueue: PdfPriorityQueue;
  textQueue: PdfPriorityQueue;
  meta: PageMeta;
  scale: number;
  devicePixelRatio: number;
  shouldRenderCanvas: boolean;
  keepCanvas: boolean;
  isResidentCanvas: boolean;
  shouldRenderText: boolean;
  keepText: boolean;
  isResidentText: boolean;
  renderPriority: number;
  overlays: readonly PageOverlayItem[];
  flashRects: readonly PdfRect[];
  flashSeq: number;
  dragRect: PdfRect | null;
  onSelectOverlay(item: PageOverlayItem, clientY: number): void;
  onPageDoubleClick(page: number, xNorm: number, yNorm: number): void;
  onRegionPointerDown(page: number, e: React.MouseEvent<HTMLDivElement>): void;
  onActualPageSize(page: number, width: number, height: number, gen: number): void;
  onReserveCanvas(page: number, bytes: number, wantsDoubleBuffer: boolean, gen: number): CanvasReservationResult;
  onReleaseCanvasReservation(page: number, gen: number): void;
  onCanvasReady(page: number, bytes: number, gen: number): boolean;
  onTextLayerReady(page: number, gen: number): void;
  onRegisterNode(page: number, el: HTMLDivElement | null): void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const pageWrapRef = useRef<HTMLDivElement | null>(null);
  const canvasKeyRef = useRef<string>("");
  const canvasBytesRef = useRef<number>(0);
  const textKeyRef = useRef<string>("");
  const metaSizeRef = useRef<{ width: number; height: number }>({ width: meta.width, height: meta.height });
  metaSizeRef.current = { width: meta.width, height: meta.height };
  const renderPriorityRef = useRef(renderPriority);
  renderPriorityRef.current = renderPriority;
  const isResidentCanvasRef = useRef(isResidentCanvas);
  isResidentCanvasRef.current = isResidentCanvas;
  const isResidentTextRef = useRef(isResidentText);
  isResidentTextRef.current = isResidentText;
  const canvasHandleRef = useRef<PriorityTaskHandle | null>(null);
  const textHandleRef = useRef<PriorityTaskHandle | null>(null);

  const setWrapRef = useCallback(
    (el: HTMLDivElement | null) => {
      pageWrapRef.current = el;
      onRegisterNode(meta.page, el);
    },
    [meta.page, onRegisterNode],
  );

  const cssW = Math.max(1, Math.round(meta.width * scale));
  const cssH = Math.max(1, Math.round(meta.height * scale));
  const dpr = clampPdfDpr(meta.width, meta.height, scale, devicePixelRatio);
  const targetCanvasKey = `${docGen}:${pdfVersion ?? "v0"}:${meta.page}@${scale.toFixed(3)}@${dpr.toFixed(3)}`;
  const targetTextKey = `${docGen}:${pdfVersion ?? "v0"}:${meta.page}@${scale.toFixed(3)}`;

  // Dynamically reprioritize queued tasks without cancelling or restarting in-flight renders.
  useEffect(() => {
    canvasHandleRef.current?.updatePriority(renderPriority);
    textHandleRef.current?.updatePriority(renderPriority);
  }, [renderPriority]);

  // Keep an already-rendered canvas aligned with the resized page frame while a double-buffered
  // zoom re-render is in flight so there is no visual drift or jump.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas && canvas.width > 0 && canvas.height > 0) {
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
    }
  }, [cssW, cssH]);

  // Mark old-scale TextLayer stale immediately on zoom so users never select misaligned text
  // while the new-scale TextLayer is queued or paused during fast scrolling.
  useEffect(() => {
    const textEl = textLayerRef.current;
    if (!textEl || textEl.childNodes.length === 0) return;
    if (textKeyRef.current && textKeyRef.current !== targetTextKey) {
      textEl.dataset.stale = "true";
    }
  }, [targetTextKey]);

  const shouldEvictCanvas = !keepCanvas && !shouldRenderCanvas;
  const shouldEvictText = !keepText && !shouldRenderText;

  // 1) Independent Canvas lifecycle: LRU-resident pages stay intact off-screen until evicted.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (shouldEvictCanvas) {
      canvasKeyRef.current = "";
      canvasBytesRef.current = 0;
      if (canvas && (canvas.width !== 0 || canvas.height !== 0)) {
        canvas.width = 0;
        canvas.height = 0;
        canvas.style.width = "";
        canvas.style.height = "";
      }
      return;
    }
    if (!shouldRenderCanvas) return;
    if (canvasKeyRef.current === targetCanvasKey && canvas && canvas.width > 0) {
      if (!isResidentCanvasRef.current) {
        const bytes = canvasBytesRef.current || estimatePdfCanvasBytes(metaSizeRef.current.width, metaSizeRef.current.height, scale, dpr);
        const evictedSelf = onCanvasReady(meta.page, bytes, docGen);
        if (evictedSelf) {
          canvasKeyRef.current = "";
          canvasBytesRef.current = 0;
          canvas.width = 0;
          canvas.height = 0;
          canvas.style.width = "";
          canvas.style.height = "";
        }
      }
      return;
    }

    let cancelled = false;
    let renderTask: { cancel(): void; promise: Promise<void> } | null = null;

    const handle = canvasQueue.enqueue(`c:${docGen}:${meta.page}`, renderPriorityRef.current, async () => {
      if (cancelled) return;
      let offscreenCanvas: HTMLCanvasElement | null = null;
      let reserved = false;
      try {
        const pageProxy: PdfPageProxy = await doc.getPage(meta.page);
        if (cancelled) return;
        const unitVp = pageProxy.getViewport({ scale: 1 });
        const curSize = metaSizeRef.current;
        if (Math.abs(unitVp.width - curSize.width) > 1.5 || Math.abs(unitVp.height - curSize.height) > 1.5) {
          onActualPageSize(meta.page, unitVp.width, unitVp.height, docGen);
        }
        const viewport = pageProxy.getViewport({ scale });
        let effDpr = clampPdfDpr(unitVp.width, unitVp.height, scale, devicePixelRatio);
        let pxW = Math.max(1, Math.floor(viewport.width * effDpr));
        let pxH = Math.max(1, Math.floor(viewport.height * effDpr));
        // Final allocation safeguard: guarantee physical backing store never exceeds single-page pixel cap.
        if (pxW * pxH > DEFAULT_MAX_SINGLE_PAGE_PIXELS) {
          const shrink = Math.sqrt(DEFAULT_MAX_SINGLE_PAGE_PIXELS / (pxW * pxH));
          effDpr *= shrink;
          pxW = Math.max(1, Math.floor(viewport.width * effDpr));
          pxH = Math.max(1, Math.floor(viewport.height * effDpr));
        }
        const curCanvas = canvasRef.current;
        if (!curCanvas || cancelled) return;

        // Pre-allocate budget (including resident + in-flight + optional double-buffer) BEFORE resizing canvas.
        const actualBytes = pxW * pxH * 4;
        const wantsDoubleBuffer = curCanvas.width > 0 && curCanvas.height > 0 && typeof document !== "undefined";
        const reservation = onReserveCanvas(meta.page, actualBytes, wantsDoubleBuffer, docGen);
        if (!reservation.allowed || cancelled) return;
        reserved = true;

        const useDoubleBuffer = wantsDoubleBuffer && reservation.allowDoubleBuffer;
        const targetCanvas = useDoubleBuffer ? (offscreenCanvas = document.createElement("canvas")) : curCanvas;
        targetCanvas.width = pxW;
        targetCanvas.height = pxH;
        if (!useDoubleBuffer) {
          targetCanvas.style.width = `${viewport.width}px`;
          targetCanvas.style.height = `${viewport.height}px`;
        }
        const ctx = targetCanvas.getContext("2d", { alpha: false });
        if (!ctx) return;
        const task = pageProxy.render({
          canvasContext: ctx,
          canvas: targetCanvas,
          viewport,
          transform: effDpr !== 1 ? [effDpr, 0, 0, effDpr, 0, 0] : undefined,
        });
        renderTask = task;
        await task.promise;
        if (cancelled || !canvasRef.current) return;

        if (useDoubleBuffer && offscreenCanvas) {
          const live = canvasRef.current;
          live.width = pxW;
          live.height = pxH;
          live.style.width = `${viewport.width}px`;
          live.style.height = `${viewport.height}px`;
          const liveCtx = live.getContext("2d", { alpha: false });
          liveCtx?.drawImage(offscreenCanvas, 0, 0);
        }

        const evictedSelf = onCanvasReady(meta.page, actualBytes, docGen);
        reserved = false;
        if (evictedSelf) {
          // Self-evicted oversized preload page: zero its DOM backing store immediately.
          canvasKeyRef.current = "";
          canvasBytesRef.current = 0;
          const live = canvasRef.current;
          if (live) {
            live.width = 0;
            live.height = 0;
            live.style.width = "";
            live.style.height = "";
          }
          return;
        }
        canvasKeyRef.current = targetCanvasKey;
        canvasBytesRef.current = actualBytes;
      } catch {
        // Ignore expected render cancellations on rapid zoom/scroll/recompile
      } finally {
        if (reserved) onReleaseCanvasReservation(meta.page, docGen);
        if (offscreenCanvas) {
          offscreenCanvas.width = 0;
          offscreenCanvas.height = 0;
          offscreenCanvas = null;
        }
        if (canvasHandleRef.current === handle) canvasHandleRef.current = null;
      }
    });
    canvasHandleRef.current = handle;

    return () => {
      cancelled = true;
      if (canvasHandleRef.current === handle) canvasHandleRef.current = null;
      handle.cancel();
      try { renderTask?.cancel(); } catch { /* ignore */ }
    };
  }, [
    doc,
    docGen,
    canvasQueue,
    meta.page,
    scale,
    dpr,
    devicePixelRatio,
    shouldRenderCanvas,
    shouldEvictCanvas,
    targetCanvasKey,
    onActualPageSize,
    onReserveCanvas,
    onReleaseCanvasReservation,
    onCanvasReady,
  ]);

  // 2) Independent TextLayer lifecycle: single-concurrency queue paused during fast scroll.
  useEffect(() => {
    const textEl = textLayerRef.current;
    if (shouldEvictText) {
      textKeyRef.current = "";
      if (textEl) {
        delete textEl.dataset.stale;
        if (textEl.childNodes.length > 0) textEl.replaceChildren();
      }
      return;
    }
    if (!shouldRenderText) return;
    if (textKeyRef.current === targetTextKey && textEl && textEl.childNodes.length > 0) {
      delete textEl.dataset.stale;
      if (!isResidentTextRef.current) onTextLayerReady(meta.page, docGen);
      return;
    }

    let cancelled = false;
    let textLayerInst: { cancel(): void; render(): Promise<void> } | null = null;

    const handle = textQueue.enqueue(`t:${docGen}:${meta.page}`, renderPriorityRef.current, async () => {
      if (cancelled) return;
      try {
        const pageProxy: PdfPageProxy = await doc.getPage(meta.page);
        if (cancelled) return;
        const viewport = pageProxy.getViewport({ scale });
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
        if (!cancelled) {
          delete curTextEl.dataset.stale;
          textKeyRef.current = targetTextKey;
          onTextLayerReady(meta.page, docGen);
        }
      } catch {
        // Ignore expected cancellations on rapid scroll/zoom
      } finally {
        if (textHandleRef.current === handle) textHandleRef.current = null;
      }
    });
    textHandleRef.current = handle;

    return () => {
      cancelled = true;
      if (textHandleRef.current === handle) textHandleRef.current = null;
      handle.cancel();
      try { textLayerInst?.cancel(); } catch { /* ignore */ }
    };
  }, [
    pdfjs,
    doc,
    docGen,
    textQueue,
    meta.page,
    scale,
    shouldRenderText,
    shouldEvictText,
    targetTextKey,
    onTextLayerReady,
  ]);

  return (
    <div
      ref={setWrapRef}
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
  onLoadedIdentity,
  onJumpToSource,
  onTextAction,
  onRegionComment,
  onSelectThread,
  onOpenMark,
  onJumpError,
  onAskAiFixErrors,
  residencyConfig,
}: PdfReviewViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [pdfjs, setPdfjs] = useState<PdfJsModule | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PdfDocumentProxy | null>(null);
  const [docGen, setDocGen] = useState(0);
  const docGenRef = useRef(0);
  const [loadedVersion, setLoadedVersion] = useState<string | null>(null);
  const [loadedRootFile, setLoadedRootFile] = useState<string | null>(null);
  const loadedIdentityRef = useRef<PdfLoadedIdentity | null>(null);
  const activeDocRef = useRef<PdfDocumentProxy | null>(null);
  const [, setEvictTick] = useState(0);
  const [pages, setPages] = useState<PageMeta[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [zoomMode, setZoomMode] = useState<"fit" | "fixed">("fit");
  const [fixedScale, setFixedScale] = useState(1.15);
  const [containerWidth, setContainerWidth] = useState(720);
  const [dprTick, setDprTick] = useState(0);
  const [visiblePages, setVisiblePages] = useState<Set<number>>(() => new Set([1, 2]));
  const [residentCanvasPages, setResidentCanvasPages] = useState<Set<number>>(() => new Set([1, 2]));
  const [residentTextPages, setResidentTextPages] = useState<Set<number>>(() => new Set([1, 2]));
  const [fastScrolling, setFastScrolling] = useState(false);
  const [scrollDirection, setScrollDirection] = useState<1 | -1>(1);
  const [jumpTargetPage, setJumpTargetPage] = useState<number | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [regionMode, setRegionMode] = useState(false);
  const [darkPaper, setDarkPaper] = useState(false);
  const [errorsExpanded, setErrorsExpanded] = useState(false);
  const [capsule, setCapsule] = useState<PdfCapsuleState | null>(null);
  const [dragRegion, setDragRegion] = useState<DragRegionState | null>(null);

  const onPageSizesRef = useRef(onPageSizes);
  onPageSizesRef.current = onPageSizes;
  const onLoadedIdentityRef = useRef(onLoadedIdentity);
  onLoadedIdentityRef.current = onLoadedIdentity;
  const rootFileRef = useRef(rootFile);
  rootFileRef.current = rootFile;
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
  const canvasQueueRef = useRef<PdfPriorityQueue>(new PdfPriorityQueue(2));
  const textQueueRef = useRef<PdfPriorityQueue>(new PdfPriorityQueue(1));
  const residencyRef = useRef<PdfResidencyManager>(new PdfResidencyManager(residencyConfig));
  const currentPageRef = useRef(1);
  currentPageRef.current = currentPage;
  const visiblePagesRef = useRef<Set<number>>(visiblePages);
  visiblePagesRef.current = visiblePages;
  const intersectingRatiosRef = useRef<Map<number, number>>(new Map());
  const pageNodesRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const ioRef = useRef<IntersectionObserver | null>(null);
  const capsulePageRef = useRef<number | null>(null);
  capsulePageRef.current = capsule?.payload.page ?? dragRegion?.page ?? null;
  const jumpTargetPageRef = useRef<number | null>(null);
  jumpTargetPageRef.current = jumpTargetPage;
  const evictedPreloadRef = useRef<Set<number>>(new Set());
  const lastPlanKeyRef = useRef<string>("");
  const scrollRestoreRafRef = useRef<number>(0);
  const jumpClearTimerRef = useRef<number>(0);

  const devicePixelRatio = useMemo(() => {
    void dprTick;
    return typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  }, [dprTick]);

  // Listen for monitor DPR changes (e.g. moving window between Retina and 1x external display).
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    let active = true;
    let detach: (() => void) | null = null;
    const attach = () => {
      const cur = window.devicePixelRatio || 1;
      const mql = window.matchMedia(`(resolution: ${cur}dppx)`);
      const onChange = () => {
        if (!active) return;
        detach?.();
        detach = null;
        setDprTick((n) => n + 1);
        attach();
      };
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", onChange);
        detach = () => mql.removeEventListener("change", onChange);
      }
    };
    attach();
    return () => {
      active = false;
      detach?.();
    };
  }, []);

  useEffect(() => () => window.clearTimeout(jumpClearTimerRef.current), []);

  const activateJumpTarget = useCallback((page: number) => {
    setJumpTargetPage(page);
    window.clearTimeout(jumpClearTimerRef.current);
    jumpClearTimerRef.current = window.setTimeout(() => {
      jumpClearTimerRef.current = 0;
      setJumpTargetPage(null);
    }, 650);
  }, []);

  const getProtectedPages = useCallback((): Set<number> => {
    const set = new Set<number>(visiblePagesRef.current);
    if (capsulePageRef.current !== null) set.add(capsulePageRef.current);
    if (jumpTargetPageRef.current !== null) set.add(jumpTargetPageRef.current);
    if (typeof window !== "undefined") {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
        const anchor = sel.getRangeAt(0).commonAncestorContainer;
        const el = anchor instanceof Element ? anchor : anchor.parentElement;
        const pageEl = el?.closest?.(".ds-pdf-page[data-page]") as HTMLElement | null;
        const p = pageEl ? Number(pageEl.dataset.page) : NaN;
        if (Number.isFinite(p)) set.add(p);
      }
    }
    return set;
  }, []);

  const handleSelectOverlay = useCallback((item: PageOverlayItem, clientY: number) => {
    const hostTop = hostRef.current?.getBoundingClientRect().top ?? 0;
    const panelTop = Math.max(8, clientY - hostTop - 12);
    if (item.kind === "comment") onSelectThreadRef.current?.(item.id, panelTop);
    else onOpenMarkRef.current?.(item.id);
  }, []);

  const handlePageDoubleClick = useCallback((p: number, x: number, y: number) => {
    const id = loadedIdentityRef.current;
    // Block inverse jump while the displayed PDF still belongs to an older rootFile.
    if (!id || id.rootFile !== rootFileRef.current) return;
    const meta = pageMapRef.current.get(p) ?? { page: p, width: 612, height: 792 };
    onJumpToSourceRef.current?.(p, x, y, { width: meta.width, height: meta.height }, id);
  }, []);

  // Batch mixed-size page corrections (every 120ms) so SyncTeX forward sync runs once per batch.
  const pendingSizesRef = useRef<Map<number, { width: number; height: number }>>(new Map());
  const pendingSizesGenRef = useRef(0);
  const sizeFlushTimerRef = useRef(0);
  useEffect(() => () => window.clearTimeout(sizeFlushTimerRef.current), []);

  const handleActualPageSize = useCallback((pageNum: number, width: number, height: number, gen: number) => {
    if (gen !== docGenRef.current) return;
    const prev = pageMapRef.current.get(pageNum);
    if (prev && Math.abs(prev.width - width) <= 1.5 && Math.abs(prev.height - height) <= 1.5) return;
    if (pendingSizesGenRef.current !== gen) {
      pendingSizesRef.current.clear();
      pendingSizesGenRef.current = gen;
    }
    pageMapRef.current.set(pageNum, { page: pageNum, width, height });
    pendingSizesRef.current.set(pageNum, { width, height });
    if (sizeFlushTimerRef.current === 0) {
      const scheduledGen = gen;
      sizeFlushTimerRef.current = window.setTimeout(() => {
        sizeFlushTimerRef.current = 0;
        if (docGenRef.current !== scheduledGen || pendingSizesGenRef.current !== scheduledGen) {
          pendingSizesRef.current.clear();
          return;
        }
        const batch = pendingSizesRef.current;
        if (batch.size === 0) return;
        const snapshot = new Map(batch);
        batch.clear();
        setPages((list) =>
          list.map((m) => {
            const next = snapshot.get(m.page);
            return next ? { page: m.page, width: next.width, height: next.height } : m;
          }),
        );
        const sizesRecord: Record<string, { width: number; height: number }> = {};
        for (const [p, m] of pageMapRef.current) sizesRecord[String(p)] = { width: m.width, height: m.height };
        onPageSizesRef.current?.(sizesRecord);
      }, 120);
    }
  }, []);

  const zeroDomCanvas = useCallback((pageNum: number) => {
    const canvas = pageNodesRef.current.get(pageNum)?.querySelector<HTMLCanvasElement>("canvas");
    if (canvas && (canvas.width !== 0 || canvas.height !== 0)) {
      canvas.width = 0;
      canvas.height = 0;
      canvas.style.width = "";
      canvas.style.height = "";
    }
  }, []);

  const handleReserveCanvas = useCallback(
    (pageNum: number, bytes: number, wantsDoubleBuffer: boolean, gen: number): CanvasReservationResult => {
      if (gen !== docGenRef.current) {
        return { allowed: false, allowDoubleBuffer: false, evicted: [] };
      }
      const res = residencyRef.current.reserveCanvas(pageNum, bytes, wantsDoubleBuffer, gen, getProtectedPages());
      if (res.evicted.length > 0) {
        for (const p of res.evicted) {
          evictedPreloadRef.current.add(p);
          zeroDomCanvas(p);
        }
        const next = residencyRef.current.residentCanvasPages;
        setResidentCanvasPages((prev) => (sameIntSet(prev, next) ? prev : next));
        setEvictTick((n) => n + 1);
      }
      if (!res.allowed) {
        evictedPreloadRef.current.add(pageNum);
      }
      return res;
    },
    [getProtectedPages, zeroDomCanvas],
  );

  const handleReleaseCanvasReservation = useCallback((pageNum: number, gen: number) => {
    residencyRef.current.releaseReservation(pageNum, gen);
  }, []);

  const handleCanvasReady = useCallback(
    (pageNum: number, bytes: number, gen: number): boolean => {
      if (gen !== docGenRef.current) return false;
      const evicted = residencyRef.current.recordCanvas(pageNum, bytes, gen, getProtectedPages());
      let evictedSelf = false;
      if (evicted.length > 0) {
        for (const p of evicted) {
          evictedPreloadRef.current.add(p);
          if (p === pageNum) evictedSelf = true;
          else zeroDomCanvas(p);
        }
        setEvictTick((n) => n + 1);
      }
      const next = residencyRef.current.residentCanvasPages;
      setResidentCanvasPages((prev) => (sameIntSet(prev, next) ? prev : next));
      return evictedSelf;
    },
    [getProtectedPages, zeroDomCanvas],
  );

  const handleTextLayerReady = useCallback(
    (pageNum: number, gen: number) => {
      if (gen !== docGenRef.current) return;
      residencyRef.current.recordTextLayer(pageNum, gen, getProtectedPages());
      const next = residencyRef.current.residentTextPages;
      setResidentTextPages((prev) => (sameIntSet(prev, next) ? prev : next));
    },
    [getProtectedPages],
  );

  const handleRegisterPageNode = useCallback((pageNum: number, el: HTMLDivElement | null) => {
    const prev = pageNodesRef.current.get(pageNum) ?? null;
    if (prev && prev !== el) {
      ioRef.current?.unobserve(prev);
      pageNodesRef.current.delete(pageNum);
    }
    if (el) {
      pageNodesRef.current.set(pageNum, el);
      ioRef.current?.observe(el);
    }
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

  // Destroy the currently active PDF.js document only on unmount or after a replacement succeeds.
  useEffect(
    () => () => {
      const prev = activeDocRef.current;
      activeDocRef.current = null;
      void (prev as { destroy?: () => Promise<void> } | null)?.destroy?.().catch(() => {});
    },
    [],
  );

  // Clear stale selection capsule/drag when rootFile changes before the new PDF loads.
  useEffect(() => {
    if (loadedRootFile !== null && loadedRootFile !== rootFile) {
      setCapsule(null);
      setDragRegion(null);
    }
  }, [rootFile, loadedRootFile]);

  // Load PDF document via authenticated fetch + real Blob Web Worker (O(1) initial page open).
  useEffect(() => {
    if (!pdfUrl) {
      docGenRef.current += 1;
      loadedIdentityRef.current = null;
      onLoadedIdentityRef.current?.(null);
      window.clearTimeout(sizeFlushTimerRef.current);
      sizeFlushTimerRef.current = 0;
      pendingSizesRef.current.clear();
      if (scrollRestoreRafRef.current) {
        cancelAnimationFrame(scrollRestoreRafRef.current);
        scrollRestoreRafRef.current = 0;
      }
      const prev = activeDocRef.current;
      activeDocRef.current = null;
      void (prev as { destroy?: () => Promise<void> } | null)?.destroy?.().catch(() => {});
      setLoadedVersion(null);
      setLoadedRootFile(null);
      setPdfDoc(null);
      setPages([]);
      setCapsule(null);
      setDragRegion(null);
      setJumpTargetPage(null);
      return;
    }
    let cancelled = false;
    const requestVersion = pdfVersion;
    const requestRootFile = rootFile;
    const ac = new AbortController();
    let loadingTask: { destroy(): Promise<void>; promise: Promise<PdfDocumentProxy> } | null = null;
    let installed = false;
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
        // O(1) instant open: probe page 1 only and seed remaining pages with page 1 dimensions
        // (lazy per-page correction runs when a differently-sized page enters the viewport).
        const firstPage = await doc.getPage(1);
        if (cancelled) {
          void (doc as { destroy?: () => Promise<void> }).destroy?.();
          return;
        }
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
        const nextGen = docGenRef.current + 1;
        docGenRef.current = nextGen;
        const nextIdentity: PdfLoadedIdentity = {
          rootFile: requestRootFile,
          pdfVersion: requestVersion,
          docGen: nextGen,
        };
        loadedIdentityRef.current = nextIdentity;
        onLoadedIdentityRef.current?.(nextIdentity);
        // Destroy previous PDF.js document ONLY after the new document is ready to mount.
        const prevDoc = activeDocRef.current;
        activeDocRef.current = doc;
        installed = true;
        if (prevDoc && prevDoc !== doc) {
          void (prevDoc as { destroy?: () => Promise<void> }).destroy?.().catch(() => {});
        }
        window.clearTimeout(sizeFlushTimerRef.current);
        sizeFlushTimerRef.current = 0;
        pendingSizesRef.current.clear();
        pendingSizesGenRef.current = nextGen;
        if (scrollRestoreRafRef.current) {
          cancelAnimationFrame(scrollRestoreRafRef.current);
          scrollRestoreRafRef.current = 0;
        }
        canvasQueueRef.current.clear();
        textQueueRef.current.clear();
        residencyRef.current.reset(nextGen);
        evictedPreloadRef.current.clear();
        pageMapRef.current = pMap;
        intersectingRatiosRef.current.clear();
        // Estimate the landing page from savedScrollTop so a recompile restores right at the
        // user's reading position instead of always booting from pages 1–2.
        const estScale =
          zoomMode === "fixed"
            ? fixedScale
            : Math.max(0.55, Math.min(2.2, (containerWidth - 40) / (firstVp.width || 612)));
        const estPageH = Math.max(120, firstVp.height * estScale + 16);
        const landingPage = savedScrollTop > 0
          ? Math.max(1, Math.min(doc.numPages, Math.floor(savedScrollTop / estPageH) + 1))
          : 1;
        const initialSeed = new Set<number>([landingPage]);
        if (landingPage + 1 <= doc.numPages) initialSeed.add(landingPage + 1);
        setLoadError(null);
        setCapsule(null);
        setDragRegion(null);
        setJumpTargetPage(null);
        setLoadedVersion(requestVersion);
        setLoadedRootFile(requestRootFile);
        setPdfDoc(doc);
        setDocGen(nextGen);
        setPages(metas);
        setCurrentPage(landingPage);
        setVisiblePages(initialSeed);
        setResidentCanvasPages(new Set());
        setResidentTextPages(new Set());
        onPageSizesRef.current?.(sizesRecord);
        if (savedScrollTop > 0) {
          scrollRestoreRafRef.current = requestAnimationFrame(() => {
            scrollRestoreRafRef.current = 0;
            if (docGenRef.current === nextGen && scrollerRef.current) {
              scrollerRef.current.scrollTop = savedScrollTop;
            }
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
      if (scrollRestoreRafRef.current) {
        cancelAnimationFrame(scrollRestoreRafRef.current);
        scrollRestoreRafRef.current = 0;
      }
      if (!installed) {
        void loadingTask?.destroy().catch(() => {});
      }
    };
  }, [pdfUrl, pdfVersion, rootFile, workerUrl]);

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

  // Callback-ref IntersectionObserver bound to `docGen` so even a same-page-count recompile
  // re-observes every freshly mounted `.ds-pdf-page` DOM node without stale observers.
  const pageCount = pages.length;
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || pageCount === 0 || docGen === 0 || typeof IntersectionObserver === "undefined") return;
    const activeGen = docGen;
    const ratios = intersectingRatiosRef.current;
    ratios.clear();
    const io = new IntersectionObserver(
      (entries) => {
        if (docGenRef.current !== activeGen) return;
        for (const entry of entries) {
          const p = Number((entry.target as HTMLElement).dataset.page);
          if (!Number.isFinite(p)) continue;
          if (entry.isIntersecting) {
            ratios.set(p, entry.intersectionRatio);
          } else {
            ratios.delete(p);
          }
        }
        let bestPage = -1;
        let bestRatio = -1;
        for (const [p, r] of ratios) {
          if (r > bestRatio) {
            bestRatio = r;
            bestPage = p;
          }
        }
        if (bestPage > 0 && bestPage !== currentPageRef.current) {
          setCurrentPage(bestPage);
        }
        const next = new Set<number>();
        if (ratios.size > 0) {
          for (const p of ratios.keys()) next.add(p);
        } else {
          next.add(Math.max(1, Math.min(pageCount, currentPageRef.current)));
        }
        residencyRef.current.touchVisible(next);
        setVisiblePages((prev) => (sameIntSet(prev, next) ? prev : next));
      },
      { root: scroller, rootMargin: "0px", threshold: [0, 0.25, 0.5, 0.75] },
    );
    ioRef.current = io;
    for (const el of pageNodesRef.current.values()) {
      io.observe(el);
    }
    return () => {
      if (ioRef.current === io) ioRef.current = null;
      io.disconnect();
    };
  }, [pageCount, docGen]);

  // Passive scroll velocity & direction detector: pauses TextLayer creation and trims concurrency
  // during high-speed flings, then resumes full fidelity 150ms after scrolling settles.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    let lastTop = scroller.scrollTop;
    let lastTs = performance.now();
    let rafId = 0;
    let settleTimer = 0;
    let fastNow = false;
    let dirNow: 1 | -1 = 1;

    const onScroll = () => {
      setCapsule((prev) => (prev ? null : prev));
      if (rafId === 0) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          const now = performance.now();
          const curTop = scroller.scrollTop;
          const dt = Math.max(1, now - lastTs);
          const dy = curTop - lastTop;
          lastTop = curTop;
          lastTs = now;
          if (Math.abs(dy) >= 2) {
            const nextDir: 1 | -1 = dy >= 0 ? 1 : -1;
            if (nextDir !== dirNow) {
              dirNow = nextDir;
              setScrollDirection(nextDir);
            }
          }
          const speed = Math.abs(dy) / dt; // CSS px / ms
          if (speed > 1.6 && !fastNow) {
            fastNow = true;
            canvasQueueRef.current.setMaxConcurrency(1);
            textQueueRef.current.setPaused(true);
            setFastScrolling(true);
          }
          window.clearTimeout(settleTimer);
          settleTimer = window.setTimeout(() => {
            settleTimer = 0;
            setJumpTargetPage(null);
            if (fastNow) {
              fastNow = false;
              canvasQueueRef.current.setMaxConcurrency(2);
              textQueueRef.current.setPaused(false);
              setFastScrolling(false);
            }
          }, 150);
        });
      }
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      if (rafId !== 0) cancelAnimationFrame(rafId);
      window.clearTimeout(settleTimer);
      canvasQueueRef.current.setMaxConcurrency(2);
      textQueueRef.current.setPaused(false);
    };
  }, []);

  const effectiveScale = useMemo(() => {
    if (zoomMode === "fixed") return fixedScale;
    const baseWidth = pages[0]?.width ?? 612;
    return Math.max(0.55, Math.min(2.2, (containerWidth - 40) / baseWidth));
  }, [zoomMode, fixedScale, pages, containerWidth]);

  // Immediately release stale off-screen canvases on zoom/DPR changes so double-buffered re-renders
  // stay well inside peak GPU memory budgets.
  useEffect(() => {
    if (docGen === 0) return;
    const evicted = residencyRef.current.evictAllExcept(getProtectedPages());
    if (evicted.length > 0) {
      for (const p of evicted) {
        zeroDomCanvas(p);
      }
      const next = residencyRef.current.residentCanvasPages;
      setResidentCanvasPages((prev) => (sameIntSet(prev, next) ? prev : next));
    }
  }, [docGen, effectiveScale, devicePixelRatio, getProtectedPages, zeroDomCanvas]);

  const estimatedPageBytes = useMemo(() => {
    const sample = pages[Math.max(0, Math.min(pages.length - 1, currentPage - 1))] ?? pages[0];
    if (!sample) return undefined;
    const dpr = clampPdfDpr(sample.width, sample.height, effectiveScale, devicePixelRatio);
    return estimatePdfCanvasBytes(sample.width, sample.height, effectiveScale, dpr);
  }, [pages, currentPage, effectiveScale, devicePixelRatio]);

  const windowPlan = useMemo(
    () =>
      residencyRef.current.planWindow({
        visiblePages,
        pageCount,
        direction: scrollDirection,
        fastScrolling,
        targetPage: jumpTargetPage,
        currentPage,
        estimatedPageBytes,
      }),
    [visiblePages, pageCount, scrollDirection, fastScrolling, jumpTargetPage, currentPage, estimatedPageBytes],
  );

  // Drop stale queued (not yet started) renders outside the active window so rapid scrolling never backlogs.
  useEffect(() => {
    const activeGen = docGen;
    canvasQueueRef.current.dropWhere((key) => {
      const m = /^c:(\d+):(\d+)$/.exec(key);
      if (!m) return false;
      return Number(m[1]) !== activeGen || !windowPlan.renderPages.has(Number(m[2]));
    });
    textQueueRef.current.dropWhere((key) => {
      const m = /^t:(\d+):(\d+)$/.exec(key);
      if (!m) return false;
      return Number(m[1]) !== activeGen || !windowPlan.textRenderPages.has(Number(m[2]));
    });
  }, [docGen, windowPlan]);

  // Scroll to page when `flashTarget` triggers (source -> PDF forward sync)
  useEffect(() => {
    if (!flashTarget || !scrollerRef.current) return;
    activateJumpTarget(flashTarget.page);
    const pageEl = scrollerRef.current.querySelector<HTMLElement>(`.ds-pdf-page[data-page="${flashTarget.page}"]`);
    if (pageEl) {
      pageEl.scrollIntoView({ block: "center", behavior: "smooth" });
      setCurrentPage(flashTarget.page);
    }
  }, [flashTarget, activateJumpTarget]);

  // Scroll to page ONLY when `activeId` itself changes (never fight user scrolling on unrelated re-renders)
  useEffect(() => {
    if (!activeId || !scrollerRef.current) return;
    const hits = threadPdfBoxesRef.current.get(activeId);
    const activeThread = threadsRef.current.find((t) => t.id === activeId);
    const page = hits?.[0]?.page ?? activeThread?.anchor?.pdfHint?.page;
    if (!page) return;
    activateJumpTarget(page);
    const pageEl = scrollerRef.current.querySelector<HTMLElement>(`.ds-pdf-page[data-page="${page}"]`);
    pageEl?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [activeId, activateJumpTarget]);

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
            (hint!.pdfVersion ? hint!.pdfVersion === loadedVersion : hint!.kind === "region")));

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
            (hint!.pdfVersion ? hint!.pdfVersion === loadedVersion : hint!.kind === "region")));
      if (useHint && hint) {
        push(hint.page, { id: m.id, kind: "mark", rects: hint.rects, statusClass, title });
      } else if (syncHits && syncHits.length > 0) {
        for (const hit of syncHits) {
          push(hit.page, { id: m.id, kind: "mark", rects: hit.rects, statusClass, title });
        }
      }
    }
    return map;
  }, [threads, marks, activeId, threadPdfBoxes, markPdfBoxes, loadedVersion]);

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
        const dragGen = dragRegion.docGen;
        const id = loadedIdentityRef.current;
        setDragRegion(null);
        if (!id || dragGen !== id.docGen || id.rootFile !== rootFileRef.current) return;
        if (box && w * box.width >= 12 && h * box.height >= 12) {
          const meta = pageMapRef.current.get(page) ?? { page, width: 612, height: 792 };
          const panelTop = hostBox ? Math.max(8, box.top + y * box.height - hostBox.top) : 8;
          onRegionComment?.({
            page,
            rect: { x, y, w, h },
            pageSize: { width: meta.width, height: meta.height },
            panelTop,
            docGen: id.docGen,
            pdfVersion: id.pdfVersion,
            rootFile: id.rootFile,
          });
          setRegionMode(false);
        }
        return;
      }

      const id = loadedIdentityRef.current;
      if (!id || id.rootFile !== rootFileRef.current) {
        setCapsule(null);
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
      if (pageEl.querySelector(".textLayer")?.getAttribute("data-stale") === "true") {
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
        docGen: id.docGen,
        payload: {
          page: pageNum,
          x: clamp01(first.x + first.w / 2),
          y: clamp01(first.y + first.h / 2),
          rects: normRects,
          selectedText: text,
          pageSize: { width: meta.width, height: meta.height },
          panelTop: Math.max(8, bound.top - hostBox.top),
          docGen: id.docGen,
          pdfVersion: id.pdfVersion,
          rootFile: id.rootFile,
        },
      });
    },
    [dragRegion, onRegionComment],
  );

  const handleRegionPointerDown = useCallback(
    (page: number, e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      if (!regionMode && !e.altKey) return;
      const id = loadedIdentityRef.current;
      if (!id || id.rootFile !== rootFileRef.current) return;
      const pageEl = e.currentTarget;
      const box = pageEl.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return;
      e.preventDefault();
      setCapsule(null);
      const x = clamp01((e.clientX - box.left) / box.width);
      const y = clamp01((e.clientY - box.top) / box.height);
      setDragRegion({ page, docGen: id.docGen, startX: x, startY: y, curX: x, curY: y });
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
    activateJumpTarget(clamped);
    const el = scrollerRef.current?.querySelector<HTMLElement>(`.ds-pdf-page[data-page="${clamped}"]`);
    el?.scrollIntoView({ block: "start", behavior: "smooth" });
    setCurrentPage(clamped);
  };

  const planKey = `${docGen}:${effectiveScale.toFixed(3)}:${devicePixelRatio}:${jumpTargetPage ?? ""}:${Array.from(visiblePages).sort((a, b) => a - b).join(",")}`;
  if (lastPlanKeyRef.current !== planKey) {
    lastPlanKeyRef.current = planKey;
    evictedPreloadRef.current.clear();
  }

  const triggerCapsuleAction = (action: "comment" | "mark" | "edit" | "ask") => {
    if (!capsule || !onTextAction) return;
    const id = loadedIdentityRef.current;
    if (!id || capsule.docGen !== id.docGen || id.rootFile !== rootFileRef.current) {
      setCapsule(null);
      return;
    }
    onTextAction(action, capsule.payload);
    window.getSelection()?.removeAllRanges();
    setCapsule(null);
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
              onClick={() => triggerCapsuleAction("comment")}
            >
              批注
            </button>
            <button
              type="button"
              className="ds-capsule-btn ds-capsule-mark"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => triggerCapsuleAction("mark")}
            >
              标记
            </button>
            <button
              type="button"
              className="ds-capsule-btn ds-capsule-edit"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => triggerCapsuleAction("edit")}
            >
              改写 ⌘K
            </button>
            <button
              type="button"
              className="ds-capsule-btn ds-capsule-ask"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => triggerCapsuleAction("ask")}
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
            const isProtectedCanvas = visiblePages.has(meta.page) || meta.page === jumpTargetPage || capsulePageRef.current === meta.page;
            const isResidentCanvas = residentCanvasPages.has(meta.page);
            const shouldRenderCanvas =
              windowPlan.renderPages.has(meta.page) && (isProtectedCanvas || !evictedPreloadRef.current.has(meta.page));
            const keepCanvas = isProtectedCanvas || isResidentCanvas;
            const isResidentText = residentTextPages.has(meta.page);
            const shouldRenderText = windowPlan.textRenderPages.has(meta.page);
            const keepText = visiblePages.has(meta.page) || isResidentText || capsulePageRef.current === meta.page;
            const renderPriority = windowPlan.priorities.get(meta.page) ?? 10;
            return (
              <PdfPageView
                key={`${docGen}-${meta.page}`}
                pdfjs={pdfjs}
                doc={pdfDoc}
                docGen={docGen}
                pdfVersion={loadedVersion}
                canvasQueue={canvasQueueRef.current}
                textQueue={textQueueRef.current}
                meta={meta}
                scale={effectiveScale}
                devicePixelRatio={devicePixelRatio}
                shouldRenderCanvas={shouldRenderCanvas}
                keepCanvas={keepCanvas}
                isResidentCanvas={isResidentCanvas}
                shouldRenderText={shouldRenderText}
                keepText={keepText}
                isResidentText={isResidentText}
                renderPriority={renderPriority}
                overlays={overlaysByPage.get(meta.page) ?? EMPTY_OVERLAYS}
                flashRects={flashTarget?.page === meta.page ? flashTarget.rects : EMPTY_RECTS}
                flashSeq={flashTarget?.seq ?? 0}
                dragRect={activeDragRect}
                onSelectOverlay={handleSelectOverlay}
                onPageDoubleClick={handlePageDoubleClick}
                onRegionPointerDown={handleRegionPointerDown}
                onActualPageSize={handleActualPageSize}
                onReserveCanvas={handleReserveCanvas}
                onReleaseCanvasReservation={handleReleaseCanvasReservation}
                onCanvasReady={handleCanvasReady}
                onTextLayerReady={handleTextLayerReady}
                onRegisterNode={handleRegisterPageNode}
              />
            );
          })}
      </div>
    </div>
  );
}
