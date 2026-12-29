/**
 * Pure PDF virtualization, bounded LRU residency, and priority scheduling primitives.
 *
 * Keeps DOM/Canvas memory strictly bounded (both by page count and pixel byte budget)
 * while preserving recently viewed pages so scrolling back and forth never re-renders
 * hot pages from scratch.
 */

export const DEFAULT_MAX_RESIDENT_PAGES = 8;
export const DEFAULT_MAX_RESIDENT_BYTES = 128 * 1024 * 1024; // 128 MiB
export const DEFAULT_MAX_TEXT_PAGES = 3;
export const DEFAULT_MAX_SINGLE_PAGE_PIXELS = 8_000_000;

/** Cap DPR so Retina stays sharp without exploding GPU memory at high zoom levels. */
export function clampPdfDpr(
  pageWidthPt: number,
  pageHeightPt: number,
  scale: number,
  devicePixelRatio: number,
  maxPixels: number = DEFAULT_MAX_SINGLE_PAGE_PIXELS,
): number {
  const baseDpr = Math.min(Math.max(1, devicePixelRatio || 1), 2);
  const cssW = Math.max(1, pageWidthPt * scale);
  const cssH = Math.max(1, pageHeightPt * scale);
  const pixelsAt = (d: number) => Math.max(1, Math.floor(cssW * d)) * Math.max(1, Math.floor(cssH * d));
  if (pixelsAt(baseDpr) <= maxPixels) return baseDpr;
  const exact = Math.sqrt(maxPixels / (cssW * cssH));
  let dpr = Math.min(baseDpr, Math.floor(exact * 100) / 100);
  if (dpr <= 0) dpr = Math.min(baseDpr, exact);
  while (dpr > 0 && pixelsAt(dpr) > maxPixels) {
    dpr *= 0.99;
  }
  return dpr;
}

/** Estimate raw RGBA canvas backing store bytes for a rendered PDF page. */
export function estimatePdfCanvasBytes(
  pageWidthPt: number,
  pageHeightPt: number,
  scale: number,
  dpr: number,
): number {
  const pxW = Math.max(1, Math.floor(pageWidthPt * scale * dpr));
  const pxH = Math.max(1, Math.floor(pageHeightPt * scale * dpr));
  return pxW * pxH * 4;
}

export interface PriorityTaskHandle {
  cancel(): void;
  updatePriority(priority: number): void;
}

interface QueuedTask {
  key: string;
  priority: number;
  seq: number;
  run: () => Promise<void>;
  cancelled: boolean;
}

/**
 * Priority-ordered bounded-concurrency async queue with deduplication and pause support.
 * Higher `priority` executes first; ties break by newest submission (`seq`).
 */
export class PdfPriorityQueue {
  private running = 0;
  private seq = 0;
  private paused = false;
  private pumpScheduled = false;
  private readonly pending: QueuedTask[] = [];

  constructor(private maxConcurrency = 2) {}

  get pendingCount(): number {
    return this.pending.length;
  }

  get runningCount(): number {
    return this.running;
  }

  setMaxConcurrency(limit: number): void {
    this.maxConcurrency = Math.max(1, Math.floor(limit));
    this.schedulePump();
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (!paused) this.schedulePump();
  }

  enqueue(key: string, priority: number, run: () => Promise<void>): PriorityTaskHandle {
    // Deduplicate pending task with the same key: supersede older queued entry.
    for (let i = this.pending.length - 1; i >= 0; i--) {
      if (this.pending[i]!.key === key) {
        this.pending[i]!.cancelled = true;
        this.pending.splice(i, 1);
      }
    }
    const task: QueuedTask = { key, priority, seq: ++this.seq, run, cancelled: false };
    this.pending.push(task);
    this.schedulePump();
    return {
      cancel: () => {
        task.cancelled = true;
        const idx = this.pending.indexOf(task);
        if (idx !== -1) this.pending.splice(idx, 1);
      },
      updatePriority: (nextPriority: number) => {
        task.priority = nextPriority;
      },
    };
  }

  /** Batch same-commit enqueues into a single microtask so higher-priority visible pages always win slots. */
  private schedulePump(): void {
    if (this.pumpScheduled || this.paused) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      this.pump();
    });
  }

  /** Remove queued (not yet started) tasks matching `predicate`. */
  dropWhere(predicate: (key: string) => boolean): number {
    let removed = 0;
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const task = this.pending[i]!;
      if (predicate(task.key)) {
        task.cancelled = true;
        this.pending.splice(i, 1);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    for (const task of this.pending) task.cancelled = true;
    this.pending.length = 0;
  }

  private pump(): void {
    while (!this.paused && this.running < this.maxConcurrency && this.pending.length > 0) {
      let bestIdx = 0;
      for (let i = 1; i < this.pending.length; i++) {
        const a = this.pending[i]!;
        const b = this.pending[bestIdx]!;
        if (a.priority > b.priority || (a.priority === b.priority && a.seq > b.seq)) {
          bestIdx = i;
        }
      }
      const next = this.pending.splice(bestIdx, 1)[0]!;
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

export interface PdfResidencyConfig {
  maxResidentPages?: number;
  maxResidentBytes?: number;
  maxTextPages?: number;
}

interface ResidentCanvasEntry {
  bytes: number;
  lastUsed: number;
  generation: number;
}

interface ResidentTextEntry {
  lastUsed: number;
  generation: number;
}

export interface PdfWindowPlanInput {
  visiblePages: ReadonlySet<number>;
  pageCount: number;
  direction: 1 | -1;
  fastScrolling: boolean;
  targetPage?: number | null;
  currentPage?: number;
  /** Estimated bytes per page at current zoom/DPR so directional preload never exceeds `maxResidentBytes`. */
  estimatedPageBytes?: number;
}

export interface PdfWindowPlan {
  /** Pages that should be rendered now (visible + directional warm preload). */
  renderPages: Set<number>;
  /** Pages whose TextLayer should be built/retained now (empty while fast scrolling). */
  textRenderPages: Set<number>;
  /** Priority score per page (higher = render sooner). */
  priorities: Map<number, number>;
}

export interface CanvasReservationResult {
  allowed: boolean;
  allowDoubleBuffer: boolean;
  evicted: number[];
}

/**
 * Dual-budget (page count + byte cap) LRU residency tracker for PDF Canvas & TextLayer.
 * Never evicts pages in `protectedPages` (visible pages or pages with active text selection).
 * Accounts for both resident canvases and in-flight render/double-buffer allocations before draw.
 */
export class PdfResidencyManager {
  private readonly maxResidentPages: number;
  private readonly maxResidentBytes: number;
  private readonly maxTextPages: number;
  private readonly canvases = new Map<number, ResidentCanvasEntry>();
  private readonly inFlight = new Map<number, number>();
  private readonly texts = new Map<number, ResidentTextEntry>();
  private clock = 0;
  private generation = 0;
  private totalBytes = 0;
  private totalInFlightBytes = 0;

  constructor(config: PdfResidencyConfig = {}) {
    this.maxResidentPages = config.maxResidentPages ?? DEFAULT_MAX_RESIDENT_PAGES;
    this.maxResidentBytes = config.maxResidentBytes ?? DEFAULT_MAX_RESIDENT_BYTES;
    this.maxTextPages = config.maxTextPages ?? DEFAULT_MAX_TEXT_PAGES;
  }

  get residentCanvasBytes(): number {
    return this.totalBytes;
  }

  get committedCanvasBytes(): number {
    return this.totalBytes + this.totalInFlightBytes;
  }

  get residentCanvasPages(): Set<number> {
    return new Set(this.canvases.keys());
  }

  get residentTextPages(): Set<number> {
    return new Set(this.texts.keys());
  }

  reset(generation: number): void {
    this.generation = generation;
    this.canvases.clear();
    this.inFlight.clear();
    this.texts.clear();
    this.totalBytes = 0;
    this.totalInFlightBytes = 0;
  }

  /**
   * Pre-allocate budget before creating or resizing a PDF Canvas (and optional offscreen double-buffer).
   * Evicts non-protected LRU canvases proactively so peak memory stays within `maxResidentBytes`.
   */
  reserveCanvas(
    page: number,
    bytes: number,
    wantsDoubleBuffer: boolean,
    generation: number,
    protectedPages: ReadonlySet<number>,
  ): CanvasReservationResult {
    if (generation !== this.generation) {
      return { allowed: false, allowDoubleBuffer: false, evicted: [] };
    }
    const prevReserved = this.inFlight.get(page) ?? 0;
    const existingBytes = this.canvases.get(page)?.bytes ?? 0;
    const singleDelta = Math.max(0, bytes - existingBytes);
    const desiredExtra = wantsDoubleBuffer ? bytes : singleDelta;
    const isNewPage = !this.canvases.has(page);

    const evicted: number[] = [];
    const projectedBytes = (extra: number) => this.totalBytes + this.totalInFlightBytes - prevReserved + extra;
    const projectedPages = () => this.canvases.size + (isNewPage ? 1 : 0);

    // Proactively evict non-protected off-screen canvases before allocating new backing stores.
    while (projectedPages() > this.maxResidentPages || projectedBytes(desiredExtra) > this.maxResidentBytes) {
      let oldestPage = -1;
      let oldestTick = Infinity;
      for (const [p, entry] of this.canvases) {
        if (p === page || protectedPages.has(p) || this.inFlight.has(p)) continue;
        if (entry.lastUsed < oldestTick) {
          oldestTick = entry.lastUsed;
          oldestPage = p;
        }
      }
      if (oldestPage === -1) break;
      const removed = this.canvases.get(oldestPage)!;
      this.canvases.delete(oldestPage);
      this.totalBytes = Math.max(0, this.totalBytes - removed.bytes);
      evicted.push(oldestPage);
    }

    const allowDoubleBuffer = wantsDoubleBuffer && projectedBytes(bytes) <= this.maxResidentBytes;
    const reserveExtra = allowDoubleBuffer ? bytes : singleDelta;
    const fitsBudget =
      projectedPages() <= this.maxResidentPages &&
      projectedBytes(reserveExtra) <= this.maxResidentBytes;

    // Non-protected preload pages yield when budget is already full; visible/protected pages always proceed.
    if (!protectedPages.has(page) && !fitsBudget) {
      return { allowed: false, allowDoubleBuffer: false, evicted };
    }

    if (prevReserved > 0) this.totalInFlightBytes = Math.max(0, this.totalInFlightBytes - prevReserved);
    this.inFlight.set(page, reserveExtra);
    this.totalInFlightBytes += reserveExtra;
    return { allowed: true, allowDoubleBuffer, evicted };
  }

  releaseReservation(page: number, generation: number): void {
    if (generation !== this.generation) return;
    const prev = this.inFlight.get(page);
    if (prev === undefined) return;
    this.inFlight.delete(page);
    this.totalInFlightBytes = Math.max(0, this.totalInFlightBytes - prev);
  }

  /** Record/refresh a rendered Canvas page and return any pages evicted by LRU budgets. */
  recordCanvas(
    page: number,
    bytes: number,
    generation: number,
    protectedPages: ReadonlySet<number>,
  ): number[] {
    if (generation !== this.generation) return [];
    this.releaseReservation(page, generation);
    const prev = this.canvases.get(page);
    if (prev) this.totalBytes -= prev.bytes;
    this.canvases.set(page, { bytes, lastUsed: ++this.clock, generation });
    this.totalBytes += bytes;
    return this.evictCanvases(protectedPages);
  }

  /** Touch pages currently in view so they move to the MRU end of the LRU cache. */
  touchVisible(pages: Iterable<number>): void {
    for (const p of pages) {
      const c = this.canvases.get(p);
      if (c) c.lastUsed = ++this.clock;
      const t = this.texts.get(p);
      if (t) t.lastUsed = ++this.clock;
    }
  }

  evictCanvases(protectedPages: ReadonlySet<number>): number[] {
    const evicted: number[] = [];
    while (this.canvases.size > this.maxResidentPages || this.totalBytes + this.totalInFlightBytes > this.maxResidentBytes) {
      let oldestPage = -1;
      let oldestTick = Infinity;
      for (const [p, entry] of this.canvases) {
        if (protectedPages.has(p) || this.inFlight.has(p)) continue;
        if (entry.lastUsed < oldestTick) {
          oldestTick = entry.lastUsed;
          oldestPage = p;
        }
      }
      if (oldestPage === -1) break; // all remaining pages are protected
      const removed = this.canvases.get(oldestPage)!;
      this.canvases.delete(oldestPage);
      this.totalBytes = Math.max(0, this.totalBytes - removed.bytes);
      evicted.push(oldestPage);
    }
    return evicted;
  }

  /** Evict all non-protected cached canvases (e.g. on scale change so stale off-screen bitmaps free immediately). */
  evictAllExcept(protectedPages: ReadonlySet<number>): number[] {
    const evicted: number[] = [];
    for (const [p, entry] of Array.from(this.canvases.entries())) {
      if (protectedPages.has(p)) continue;
      this.canvases.delete(p);
      this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
      evicted.push(p);
    }
    return evicted;
  }

  /** Record/refresh a rendered TextLayer page and return evicted TextLayer page numbers. */
  recordTextLayer(
    page: number,
    generation: number,
    protectedPages: ReadonlySet<number>,
  ): number[] {
    if (generation !== this.generation) return [];
    this.texts.set(page, { lastUsed: ++this.clock, generation });
    return this.evictTextLayers(protectedPages);
  }

  evictTextLayers(protectedPages: ReadonlySet<number>): number[] {
    const evicted: number[] = [];
    while (this.texts.size > this.maxTextPages) {
      let oldestPage = -1;
      let oldestTick = Infinity;
      for (const [p, entry] of this.texts) {
        if (protectedPages.has(p)) continue;
        if (entry.lastUsed < oldestTick) {
          oldestTick = entry.lastUsed;
          oldestPage = p;
        }
      }
      if (oldestPage === -1) break;
      this.texts.delete(oldestPage);
      evicted.push(oldestPage);
    }
    return evicted;
  }

  /** Compute which pages to render and their explicit priority order. */
  planWindow(input: PdfWindowPlanInput): PdfWindowPlan {
    const {
      visiblePages,
      pageCount,
      direction,
      fastScrolling,
      targetPage,
      currentPage = 1,
      estimatedPageBytes,
    } = input;
    const renderPages = new Set<number>();
    const textRenderPages = new Set<number>();
    const priorities = new Map<number, number>();
    if (pageCount <= 0) return { renderPages, textRenderPages, priorities };

    const clampPage = (p: number) => Math.max(1, Math.min(pageCount, p));
    const visList = visiblePages.size > 0
      ? Array.from(visiblePages).filter((p) => p >= 1 && p <= pageCount).sort((a, b) => a - b)
      : [clampPage(currentPage)];

    const center = visList[Math.floor(visList.length / 2)] ?? clampPage(currentPage);

    if (targetPage && targetPage >= 1 && targetPage <= pageCount) {
      renderPages.add(targetPage);
      priorities.set(targetPage, 100);
      if (!fastScrolling) textRenderPages.add(targetPage);
    }

    for (const p of visList) {
      renderPages.add(p);
      const dist = Math.abs(p - center);
      const prio = Math.max(60, 85 - dist * 5);
      if ((priorities.get(p) ?? -1) < prio) priorities.set(p, prio);
      if (!fastScrolling) textRenderPages.add(p);
    }

    if (!fastScrolling) {
      const maxByBytes =
        estimatedPageBytes && estimatedPageBytes > 0
          ? Math.floor(this.maxResidentBytes / estimatedPageBytes)
          : this.maxResidentPages;
      const maxBudgetPages = Math.min(this.maxResidentPages, maxByBytes);
      let preloadRemaining = Math.max(0, maxBudgetPages - renderPages.size);
      const minVis = visList[0]!;
      const maxVis = visList[visList.length - 1]!;
      // Directional warm preload: up to 2 pages ahead in scroll direction, 1 page behind,
      // strictly capped by remaining page-count and byte budgets.
      const ahead1 = direction >= 0 ? maxVis + 1 : minVis - 1;
      const ahead2 = direction >= 0 ? maxVis + 2 : minVis - 2;
      const behind1 = direction >= 0 ? minVis - 1 : maxVis + 1;
      for (const [candidate, prio] of [
        [ahead1, 45],
        [ahead2, 35],
        [behind1, 20],
      ] as const) {
        if (preloadRemaining <= 0) break;
        if (candidate >= 1 && candidate <= pageCount && !renderPages.has(candidate)) {
          renderPages.add(candidate);
          priorities.set(candidate, prio);
          preloadRemaining -= 1;
        }
      }
    }

    return { renderPages, textRenderPages, priorities };
  }
}
