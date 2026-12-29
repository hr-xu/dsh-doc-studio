/**
 * Markdown Live Preview (Obsidian-style) on top of `@codemirror/lang-markdown`.
 *
 *  - GFM (tables, task lists, strikethrough) is built into `@codemirror/lang-markdown`.
 *  - Syntax marks (`#`, `**`, `*`, `~~`, inline backticks, link URLs) are hidden
 *    on every line the cursor is NOT on; the current line always shows source.
 *  - Math is rendered by the shared KaTeX widget (see math-preview.ts).
 *  - ```mermaid fences render as diagrams (asynchronously) while the cursor is outside.
 *  - http(s)/data images render inline.
 */
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { Facet, RangeSetBuilder, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";

/** Resolves a local relative/absolute Markdown image path into a browser-loadable URL. */
export const assetUrlResolver = Facet.define<((src: string) => string | null) | null, ((src: string) => string | null) | null>({
  combine: (values) => values[values.length - 1] ?? null,
});
import MarkdownIt from "markdown-it";
import { buildDomSourceMap, domRangeOf, sourceRangeForSelection } from "../dom-source-map.js";
import { widgetCommentRanges, commentsField, commentsHandlers, setCommentsEffect, setActiveCommentEffect, type CommentEntry } from "./comments.js";
import { marksField, marksHandlers, setMarksEffect, setMarksVisibleEffect, setMarksVisibleKindsEffect, setActiveMarkEffect, type MarkEntry } from "./marks.js";

import { tags as t } from "@lezer/highlight";
import { parseMarkdownImageDest, scanFallbackImagesOnLine } from "../image-syntax.js";
import { mermaidSvgCache, scopeSvgIds, shortHashKey, tableHtmlCache, widgetMetricsCache } from "../render-cache.js";
import { getSharedViewportMath, mathPreview } from "./math-preview.js";
type MermaidAPI = typeof import("mermaid").default;

/** Local cached renderer for table widgets (avoids a cycle with the Read view). */
const tableMd = new MarkdownIt({ html: false, linkify: false });
const renderMarkdownHtml = (text: string): string => {
  const cached = tableHtmlCache.get(text);
  if (cached !== undefined) return cached;
  const html = tableMd.render(text);
  tableHtmlCache.set(text, html, html.length * 2 + text.length * 2);
  return html;
};

/** Marks hidden on non-cursor lines. */
const HIDDEN_MARKS = new Set(["HeaderMark", "EmphasisMark", "StrikethroughMark"]);

interface MermaidWaiter {
  resolve(svg: string): void;
  reject(err: unknown): void;
  cleanup(): void;
}

interface MermaidQueueEntry {
  cacheKey: string;
  failKey: string;
  code: string;
  bytes: number;
  waiters: Set<MermaidWaiter>;
}

const mermaidCleanup = new WeakMap<HTMLElement, () => void>();
const mermaidPendingQueue: MermaidQueueEntry[] = [];
const mermaidPendingByKey = new Map<string, MermaidQueueEntry>();
let mermaidActiveEntry: MermaidQueueEntry | null = null;
let mermaidPendingBytes = 0;
const mermaidFailedUntil = new Map<string, { message: string; expiresAt: number }>();
const MAX_MERMAID_FAILURE_ENTRIES = 64;
const MAX_MERMAID_QUEUE_ENTRIES = 24;
const MAX_MERMAID_QUEUE_BYTES = 512 * 1024;
let mermaidMountSeq = 0;

/** Scope a cached Mermaid SVG with a fresh per-mount ID prefix (safe for multiple concurrent mounts). */
export function scopeMermaidSvg(svg: string): string {
  return scopeSvgIds(svg, `dsm${++mermaidMountSeq}`);
}

function getMermaidFailure(failKey: string): string | null {
  const entry = mermaidFailedUntil.get(failKey);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    mermaidFailedUntil.delete(failKey);
    return null;
  }
  return entry.message;
}

function setMermaidFailure(failKey: string, message: string): void {
  const now = Date.now();
  for (const [k, v] of mermaidFailedUntil) {
    if (v.expiresAt <= now) mermaidFailedUntil.delete(k);
  }
  if (mermaidFailedUntil.has(failKey)) mermaidFailedUntil.delete(failKey);
  while (mermaidFailedUntil.size >= MAX_MERMAID_FAILURE_ENTRIES) {
    const oldest = mermaidFailedUntil.keys().next().value;
    if (oldest === undefined) break;
    mermaidFailedUntil.delete(oldest);
  }
  mermaidFailedUntil.set(failKey, { message, expiresAt: now + 30_000 });
}

function removeQueuedMermaidEntry(entry: MermaidQueueEntry): void {
  const idx = mermaidPendingQueue.indexOf(entry);
  if (idx !== -1) {
    mermaidPendingQueue.splice(idx, 1);
    mermaidPendingBytes = Math.max(0, mermaidPendingBytes - entry.bytes);
  }
  if (mermaidPendingByKey.get(entry.cacheKey) === entry) {
    mermaidPendingByKey.delete(entry.cacheKey);
  }
}

class MermaidWidget extends WidgetType {
  private readonly cacheKey: string;
  private readonly failKey: string;
  private readonly metricsKey: string;
  constructor(readonly code: string) {
    super();
    this.cacheKey = `neutral\x00${code}`;
    this.failKey = shortHashKey("mermaid-fail", this.cacheKey);
    this.metricsKey = shortHashKey("mermaid", this.cacheKey);
  }
  override eq(other: MermaidWidget): boolean {
    return other.code === this.code;
  }
  override get estimatedHeight(): number {
    const saved = widgetMetricsCache.get(this.metricsKey);
    if (saved && saved.height > 0) return saved.height;
    return 180;
  }
  override toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "ds-mermaid";
    wrap.dataset.code = this.code;
    const holder = document.createElement("div");
    const cachedSvg = mermaidSvgCache.get(this.cacheKey);
    if (cachedSvg !== undefined) {
      holder.className = "ds-mermaid-svg";
      holder.innerHTML = scopeMermaidSvg(cachedSvg);
      wrap.appendChild(holder);
      void view;
      return wrap;
    }

    const failedMsg = getMermaidFailure(this.failKey);
    if (failedMsg !== null) {
      holder.className = "ds-mermaid-error";
      holder.textContent = `mermaid: ${failedMsg}`;
      wrap.appendChild(holder);
      void view;
      return wrap;
    }

    const prevMetrics = widgetMetricsCache.get(this.metricsKey);
    if (prevMetrics && prevMetrics.height > 20) {
      wrap.style.minHeight = `${prevMetrics.height}px`;
    }
    holder.className = "ds-mermaid-loading";
    holder.textContent = "mermaid…";
    wrap.appendChild(holder);
    const ac = new AbortController();
    mermaidCleanup.set(wrap, () => {
      ac.abort();
    });
    void renderMermaid(this.code, ac.signal)
      .then((svg) => {
        if (ac.signal.aborted) return;
        holder.className = "ds-mermaid-svg";
        holder.innerHTML = scopeMermaidSvg(svg);
        wrap.style.minHeight = "";
        const h = wrap.getBoundingClientRect().height;
        if (h > 16) widgetMetricsCache.set(this.metricsKey, { height: Math.round(h) }, 128);
        const found = EditorView.findFromDOM(wrap);
        if (found) found.requestMeasure();
      })
      .catch((error: unknown) => {
        if (ac.signal.aborted) return;
        holder.className = "ds-mermaid-error";
        holder.textContent = `mermaid: ${error instanceof Error ? error.message : String(error)}`;
        wrap.style.minHeight = "";
      });
    void view;
    return wrap;
  }
  override destroy(dom: HTMLElement): void {
    mermaidCleanup.get(dom)?.();
    mermaidCleanup.delete(dom);
  }
  override ignoreEvent(event: Event): boolean {
    return event.type !== "mousedown";
  }
}

let mermaidReady: Promise<MermaidAPI> | null = null;
function loadMermaid(): Promise<MermaidAPI> {
  if (!mermaidReady) {
    mermaidReady = import("mermaid").then((mod) => {
      const m = (mod.default ?? mod) as MermaidAPI;
      m.initialize({ startOnLoad: false, securityLevel: "strict", theme: "neutral" });
      return m;
    });
  }
  return mermaidReady;
}
let mermaidSeq = 0;

function pumpMermaidQueue(): void {
  if (mermaidActiveEntry) return;
  while (mermaidPendingQueue.length > 0) {
    const next = mermaidPendingQueue.shift()!;
    mermaidPendingBytes = Math.max(0, mermaidPendingBytes - next.bytes);
    if (mermaidPendingByKey.get(next.cacheKey) === next) {
      mermaidPendingByKey.delete(next.cacheKey);
    }
    if (next.waiters.size === 0) continue;

    mermaidActiveEntry = next;
    void (async () => {
      try {
        const hit = mermaidSvgCache.get(next.cacheKey);
        if (hit !== undefined) {
          for (const w of Array.from(next.waiters)) {
            w.cleanup();
            w.resolve(hit);
          }
          next.waiters.clear();
          return;
        }
        const mermaid = await loadMermaid();
        if (next.waiters.size === 0) return;
        const { svg } = await mermaid.render(`ds-mermaid-${++mermaidSeq}`, next.code);
        mermaidFailedUntil.delete(next.failKey);
        mermaidSvgCache.set(next.cacheKey, svg, svg.length * 2 + next.cacheKey.length * 2);
        for (const w of Array.from(next.waiters)) {
          w.cleanup();
          w.resolve(svg);
        }
        next.waiters.clear();
      } catch (err) {
        if (!(err instanceof DOMException && err.name === "AbortError")) {
          const msg = err instanceof Error ? err.message : String(err);
          setMermaidFailure(next.failKey, msg);
        }
        for (const w of Array.from(next.waiters)) {
          w.cleanup();
          w.reject(err);
        }
        next.waiters.clear();
      } finally {
        mermaidActiveEntry = null;
        pumpMermaidQueue();
      }
    })();
    return;
  }
}

export async function renderMermaid(code: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) {
    throw new DOMException("Mermaid render aborted", "AbortError");
  }
  const cacheKey = `neutral\x00${code}`;
  const cached = mermaidSvgCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const failKey = shortHashKey("mermaid-fail", cacheKey);
  const failedMsg = getMermaidFailure(failKey);
  if (failedMsg !== null) {
    throw new Error(failedMsg);
  }

  let entry: MermaidQueueEntry | undefined =
    mermaidActiveEntry?.cacheKey === cacheKey ? mermaidActiveEntry : mermaidPendingByKey.get(cacheKey);

  if (!entry) {
    const bytes = code.length * 2;
    entry = { cacheKey, failKey, code, bytes, waiters: new Set() };
    // Enforce bounded pending queue (both count and total queued source bytes).
    while (
      mermaidPendingQueue.length > 0 &&
      (mermaidPendingQueue.length >= MAX_MERMAID_QUEUE_ENTRIES ||
        mermaidPendingBytes + bytes > MAX_MERMAID_QUEUE_BYTES)
    ) {
      const dropped = mermaidPendingQueue.shift()!;
      mermaidPendingBytes = Math.max(0, mermaidPendingBytes - dropped.bytes);
      if (mermaidPendingByKey.get(dropped.cacheKey) === dropped) {
        mermaidPendingByKey.delete(dropped.cacheKey);
      }
      const abortErr = new DOMException("Mermaid render evicted from pending queue", "AbortError");
      for (const w of Array.from(dropped.waiters)) {
        w.cleanup();
        w.reject(abortErr);
      }
      dropped.waiters.clear();
    }
    mermaidPendingQueue.push(entry);
    mermaidPendingByKey.set(cacheKey, entry);
    mermaidPendingBytes += bytes;
  }

  const targetEntry = entry;
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => {
      targetEntry.waiters.delete(waiter);
      if (targetEntry.waiters.size === 0 && mermaidActiveEntry !== targetEntry) {
        // Immediately release queued source & closures as soon as all consumers unmount.
        removeQueuedMermaidEntry(targetEntry);
      }
      reject(new DOMException("Mermaid render aborted", "AbortError"));
    };
    const waiter: MermaidWaiter = {
      resolve,
      reject,
      cleanup: () => {
        signal?.removeEventListener("abort", onAbort);
      },
    };
    targetEntry.waiters.add(waiter);
    signal?.addEventListener("abort", onAbort, { once: true });
    pumpMermaidQueue();
  });
}

class ImageWidget extends WidgetType {
  private readonly metricsKey: string;
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly rawSrc: string,
    readonly widthHint?: string,
    readonly zoomHint?: string,
  ) {
    super();
    this.metricsKey = shortHashKey("img", `${src}\x00${widthHint ?? ""}\x00${zoomHint ?? ""}`);
  }
  override eq(other: ImageWidget): boolean {
    return (
      other.src === this.src &&
      other.alt === this.alt &&
      other.rawSrc === this.rawSrc &&
      other.widthHint === this.widthHint &&
      other.zoomHint === this.zoomHint
    );
  }
  override get estimatedHeight(): number {
    const saved = widgetMetricsCache.get(this.metricsKey);
    return saved && saved.height > 0 ? saved.height : -1;
  }
  override toDOM(): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "ds-image-wrap";
    const img = document.createElement("img");
    img.src = this.src;
    img.alt = this.alt;
    img.title = this.alt || this.rawSrc;
    img.className = "ds-image";
    img.decoding = "async";
    if (this.widthHint) {
      img.style.width = this.widthHint;
      img.style.maxWidth = "100%";
    }
    if (this.zoomHint) {
      (img.style as CSSStyleDeclaration & { zoom?: string }).zoom = this.zoomHint;
      img.style.maxWidth = "100%";
    }
    const prevMetrics = widgetMetricsCache.get(this.metricsKey);
    if (prevMetrics?.naturalWidth && prevMetrics?.naturalHeight) {
      // `auto W / H` reserves placeholder ratio before load and lets intrinsic aspect ratio win once decoded.
      img.style.aspectRatio = `auto ${prevMetrics.naturalWidth} / ${prevMetrics.naturalHeight}`;
      if (!this.widthHint && !this.zoomHint && prevMetrics.height > 0) {
        wrap.style.minHeight = `${prevMetrics.height}px`;
      }
    }
    img.addEventListener("load", () => {
      wrap.style.minHeight = "";
      img.style.aspectRatio = "";
      const renderedH = Math.round(wrap.getBoundingClientRect().height || img.getBoundingClientRect().height);
      const ratioChanged =
        Boolean(prevMetrics?.naturalWidth && prevMetrics?.naturalHeight) &&
        (prevMetrics!.naturalWidth !== img.naturalWidth || prevMetrics!.naturalHeight !== img.naturalHeight);
      const changed = !prevMetrics || ratioChanged || Math.abs((prevMetrics.height || 0) - renderedH) > 4;
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        widgetMetricsCache.set(
          this.metricsKey,
          { height: renderedH > 0 ? renderedH : prevMetrics?.height ?? 0, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight },
          128,
        );
      }
      if (changed) EditorView.findFromDOM(wrap)?.requestMeasure();
    });
    img.addEventListener("error", () => {
      wrap.style.minHeight = "";
      img.style.aspectRatio = "";
      wrap.textContent = `图片无法加载：${this.alt || this.rawSrc}`;
      wrap.classList.add("ds-image-broken");
      EditorView.findFromDOM(wrap)?.requestMeasure();
    });
    wrap.appendChild(img);
    return wrap;
  }
  override ignoreEvent(event: Event): boolean {
    return event.type !== "mousedown";
  }
}

/** Obsidian-style geometric list bullet (solid dot → hollow ring → small square by depth). */
class BulletWidget extends WidgetType {
  constructor(readonly depth: number) {
    super();
  }
  override eq(other: BulletWidget): boolean {
    return other.depth === this.depth;
  }
  override toDOM(): HTMLElement {
    const wrap = document.createElement("span");
    const tier = Math.min(2, Math.max(0, this.depth));
    wrap.className = `ds-md-bullet ds-md-bullet-d${tier}`;
    wrap.setAttribute("aria-hidden", "true");
    const dot = document.createElement("span");
    dot.className = "ds-md-bullet-dot";
    wrap.appendChild(dot);
    return wrap;
  }
}

/** Crisp tabular-num ordered list marker (`1.`, `2.`, …) sized to match the hanging indent. */
class OrderedMarkWidget extends WidgetType {
  constructor(readonly label: string) {
    super();
  }
  override eq(other: OrderedMarkWidget): boolean {
    return other.label === this.label;
  }
  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "ds-md-ol-mark";
    span.textContent = this.label;
    span.setAttribute("aria-hidden", "true");
    return span;
  }
}

/** Interactive GFM task-list checkbox (`- [ ]` / `- [x]`) that toggles source in place. */
class TaskCheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly markerFrom: number,
    readonly markerTo: number,
  ) {
    super();
  }
  override eq(other: TaskCheckboxWidget): boolean {
    return other.checked === this.checked && other.markerFrom === this.markerFrom && other.markerTo === this.markerTo;
  }
  override toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "ds-md-task-wrap";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "ds-md-task-box";
    box.checked = this.checked;
    box.setAttribute("aria-label", this.checked ? "已完成任务" : "未完成任务");
    box.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    box.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const next = this.checked ? "[ ]" : "[x]";
      if (this.markerTo <= view.state.doc.length) {
        view.dispatch({ changes: { from: this.markerFrom, to: this.markerTo, insert: next } });
      }
    });
    wrap.appendChild(box);
    return wrap;
  }
  override ignoreEvent(event: Event): boolean {
    return event.type === "mousedown" || event.type === "click";
  }
}

/** Clean horizontal rule replacing `---` / `***` / `___` when the cursor is away. */
class HorizontalRuleWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }
  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "ds-md-hr";
    span.setAttribute("aria-hidden", "true");
    return span;
  }
}

const tableHighlightCleanup = new WeakMap<HTMLElement, () => void>();

/** Rendered table widget: markdown-it + cached HTML; lazy DOM source map when no highlights exist. */
class TableWidget extends WidgetType {
  private readonly metricsKey: string;
  constructor(
    readonly markdown: string,
    readonly firstLine: number,
    readonly marks: CommentEntry[],
    readonly activeId: string | null,
    readonly highlights: MarkEntry[] = [],
    readonly activeMarkId: string | null = null,
  ) {
    super();
    this.metricsKey = shortHashKey("table", markdown);
  }
  override get estimatedHeight(): number {
    const saved = widgetMetricsCache.get(this.metricsKey);
    if (saved && saved.height > 0) return saved.height;
    const rows = Math.max(1, this.markdown.split("\n").length - 1);
    return rows * 34 + 32;
  }
  override eq(other: TableWidget): boolean {
    return other.markdown === this.markdown && other.firstLine === this.firstLine && other.activeId === this.activeId && this.activeMarkId === other.activeMarkId &&
      this.highlights.length === other.highlights.length && this.highlights.every((mark, i) => { const m = other.highlights[i]!; return mark.id === m.id && mark.kind === m.kind && mark.from === m.from && mark.to === m.to; }) &&
      this.marks.length === other.marks.length && this.marks.every((mark, i) => {
        const match = other.marks[i]!;
        return mark.id === match.id && mark.from === match.from && mark.to === match.to && mark.status === match.status;
      });
  }
  override toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "ds-live-table-wrap";
    wrap.dataset.sourceLine = String(this.firstLine);
    wrap.innerHTML = renderMarkdownHtml(this.markdown);
    const table = wrap.querySelector("table");
    if (!table) return wrap;
    table.className = "ds-live-table";
    table.dataset.sourceLines = `0:${this.markdown.split("\n").length}`;
    if (typeof requestAnimationFrame !== "undefined") {
      const mKey = this.metricsKey;
      requestAnimationFrame(() => {
        const h = wrap.getBoundingClientRect().height;
        if (h > 20) widgetMetricsCache.set(mKey, { height: Math.round(h) }, 128);
      });
    }
    const base = view.state.doc.line(this.firstLine + 1).from;
    const ranges: Array<{ id: string; range: Range; key: string }> = [];
    const markRanges: Array<{ id: string; range: Range; key: string }> = [];
    let points: ReturnType<typeof buildDomSourceMap> | null = null;
    const ensurePoints = () => {
      if (!points) points = buildDomSourceMap(wrap, this.markdown);
      return points;
    };
    if (this.marks.length > 0 || this.highlights.length > 0) {
      const pts = ensurePoints();
      const located = widgetCommentRanges.get(view) ?? new Map<string, Range>();
      widgetCommentRanges.set(view, located);
      for (const mark of this.marks) {
        const range = domRangeOf(pts, Math.max(0, mark.from - base), Math.min(this.markdown.length, mark.to - base));
        if (!range) continue;
        const key = `ds-comment-${mark.id === this.activeId ? "active" : mark.status}`;
        ranges.push({ id: mark.id, range, key });
        located.set(mark.id, range);
        if (typeof Highlight !== "undefined" && CSS.highlights) {
          const group = CSS.highlights.get(key) ?? new Highlight();
          group.add(range);
          CSS.highlights.set(key, group);
        }
      }
      for (const mark of this.highlights) {
        const range = domRangeOf(pts, Math.max(0, mark.from - base), Math.min(this.markdown.length, mark.to - base));
        if (!range) continue;
        const key = mark.id === this.activeMarkId ? "ds-comment-active" : `ds-mark-${mark.kind}`;
        markRanges.push({ id: mark.id, range, key });
        if (typeof Highlight !== "undefined" && CSS.highlights) {
          const group = CSS.highlights.get(key) ?? new Highlight();
          group.add(range);
          CSS.highlights.set(key, group);
        }
      }
      tableHighlightCleanup.set(wrap, () => {
        for (const { id, range } of ranges) if (located.get(id) === range) located.delete(id);
        if (typeof Highlight === "undefined" || !CSS.highlights) return;
        for (const { range, key } of [...ranges, ...markRanges]) {
          const group = CSS.highlights.get(key);
          group?.delete(range);
          if (group?.size === 0) CSS.highlights.delete(key);
        }
      });
    }
    wrap.addEventListener("mouseup", event => {
      if (event.button !== 0) return;
      const sel = wrap.ownerDocument.getSelection();
      if (sel?.rangeCount && !sel.isCollapsed) {
        const range = sel.getRangeAt(0);
        if (!wrap.contains(range.commonAncestorContainer)) return;
        const selected = sourceRangeForSelection(ensurePoints(), range);
        if (!selected) return;
        view.dispatch({ selection: { anchor: base + selected.from, head: base + selected.to }, userEvent: "select.pointer" });
      } else {
        const hit = ranges.find(({ range }) => Array.from(range.getClientRects()).some(rect =>
          event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom));
        if (hit) { view.state.facet(commentsHandlers).onSelect?.(hit.id); return; }
        const markHit = markRanges.find(({ range }) => Array.from(range.getClientRects()).some(rect =>
          event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom));
        if (markHit) { view.state.facet(marksHandlers).onOpenMark?.(markHit.id); return; }
        const row = (event.target as Element | null)?.closest("tr");
        if (!row) return;
        const line = view.state.doc.line(this.firstLine + 1 + row.rowIndex + (row.rowIndex > 0 ? 1 : 0));
        view.dispatch({ selection: { anchor: Math.min(line.from + 1, line.to) }, userEvent: "select.pointer" });
      }
      view.focus();
    });
    return wrap;
  }
  override ignoreEvent(): boolean { return true; }
  override destroy(dom: HTMLElement): void {
    tableHighlightCleanup.get(dom)?.();
    tableHighlightCleanup.delete(dom);
  }
}

/** The selection touches (or is adjacent to) `from..to`: only then are that node's marks left visible. */
function touched(sel: { from: number; to: number }, from: number, to: number): boolean {
  return sel.from <= to + 1 && sel.to >= from - 1;
}

/** Node types that cannot contain a Table or Mermaid FencedCode block — skip descending in block pass. */
const SKIP_BLOCK_DESCENT = new Set([
  "Paragraph",
  "ATXHeading1",
  "ATXHeading2",
  "ATXHeading3",
  "ATXHeading4",
  "ATXHeading5",
  "ATXHeading6",
  "SetextHeading1",
  "SetextHeading2",
  "HTMLBlock",
  "HorizontalRule",
  "LinkReference",
]);

function selectionTouchesAny(decos: DecorationSet, from: number, to: number): boolean {
  let hit = false;
  decos.between(Math.max(0, from - 1), to + 1, () => {
    hit = true;
    return false;
  });
  return hit;
}

/**
 * Block-level live-preview widgets ONLY (`Table` and `mermaid` fences).
 * Runs in a `StateField` (required by CodeMirror for `block: true` replacements),
 * without materializing `doc.toString()`, running `scanMath`, or descending into paragraphs.
 */
export function buildBlockLivePreview(state: EditorState): { decos: DecorationSet; hasUnfolded: boolean } {
  const doc = state.doc;
  const sel = state.selection.main;
  const cursorLine = doc.lineAt(sel.head).number;
  const builder = new RangeSetBuilder<Decoration>();
  let hasUnfolded = false;

  syntaxTree(state).iterate({
    enter(node) {
      const name = node.type.name;
      if (SKIP_BLOCK_DESCENT.has(name)) return false;
      if (name === "Table") {
        let firstLine = doc.lineAt(node.from);
        if (firstLine.text.trim() === "" && firstLine.to < doc.length) firstLine = doc.lineAt(Math.min(firstLine.to + 1, doc.length - 1));
        const lastLine = doc.lineAt(Math.min(node.to, doc.length - 1));
        const inside = cursorLine >= firstLine.number && cursorLine <= lastLine.number;
        const overlaps = sel.from <= lastLine.to && sel.to >= firstLine.from;
        if (!inside && !overlaps) {
          const markdown = doc.sliceString(firstLine.from, lastLine.to);
          const comments = state.field(commentsField, false);
          const marks = comments?.entries.filter((mark) => mark.from < lastLine.to && mark.to > firstLine.from) ?? [];
          const markState = state.field(marksField, false);
          const highlights = markState?.visible
            ? markState.entries.filter((mark) => mark.to > mark.from && markState.visibleKinds.has(mark.kind) && mark.from < lastLine.to && mark.to > firstLine.from)
            : [];
          builder.add(
            firstLine.from,
            lastLine.to,
            Decoration.replace({
              widget: new TableWidget(markdown, firstLine.number - 1, marks, comments?.active ?? null, highlights, markState?.active ?? null),
              block: true,
            }),
          );
        } else {
          hasUnfolded = true;
        }
        return false;
      }
      if (name === "FencedCode") {
        const firstLine = doc.lineAt(node.from);
        const lastLine = doc.lineAt(Math.min(node.to, doc.length - 1));
        const info = doc.sliceString(firstLine.from, firstLine.to).replace(/^\s*(`{3,}|~{3,})\s*/, "").trim().toLowerCase();
        if (info.startsWith("mermaid")) {
          let endLine = lastLine;
          if (endLine.number <= firstLine.number) endLine = firstLine;
          const overlaps = sel.from <= endLine.to && sel.to >= firstLine.from;
          if (!overlaps && (cursorLine < firstLine.number || cursorLine > endLine.number)) {
            const body = node.node.getChild("CodeText");
            const code = body ? doc.sliceString(body.from, body.to).replace(/\n$/, "") : "";
            builder.add(firstLine.from, endLine.to, Decoration.replace({ widget: new MermaidWidget(code), block: true }));
          } else {
            hasUnfolded = true;
          }
        }
        return false;
      }
      return true;
    },
  });
  return { decos: builder.finish(), hasUnfolded };
}

function leadingIndentCols(text: string): number {
  let cols = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 32) cols += 1;
    else if (ch === 9) cols += 4;
    else break;
  }
  return cols;
}

/**
 * Inline & line live-preview decorations restricted to `ranges` (`view.visibleRanges`).
 *
 * Covers Obsidian-style Live Preview typography:
 *  - Headings (`H1`–`H4` line classes, calm `#` hiding on clicks & left-edge drags)
 *  - Lists (nested geometric bullets, crisp ordered numbers, GFM task checkboxes,
 *    exact CSS hanging indent so wrapped lines align with item text)
 *  - Blockquotes (`>` left bar) and horizontal rules (`---`)
 *  - Token-level inline marks (bold, italic, strike, inline code, links, images)
 */
export function buildInlineLivePreview(
  state: EditorState,
  ranges: ReadonlyArray<{ from: number; to: number }>,
): DecorationSet {
  const doc = state.doc;
  const sel = state.selection.main;
  const resolver = state.facet(assetUrlResolver);
  const nodeTouched = (node: { from: number; to: number }) => touched(sel, node.from, node.to);
  const items: Array<{ from: number; to: number; deco: Decoration }> = [];
  const fallbackImageSpans: Array<{ from: number; to: number }> = [];
  const fallbackImageItems: Array<{ from: number; to: number; deco: Decoration }> = [];
  const headingLines = new Set<number>();
  const listLines = new Set<number>();
  const quoteLines = new Set<number>();
  const hrLines = new Set<number>();
  const skippedBlockLines = new Set<number>();

  for (const range of ranges) {
    const startLine = doc.lineAt(Math.max(0, range.from));
    const endLine = doc.lineAt(Math.min(doc.length, range.to));
    const rangeFrom = startLine.from;
    const rangeTo = endLine.to;
    if (rangeTo <= rangeFrom) continue;

    // Reuse shared viewport math scan with `math-preview.ts` (zero duplicate scanMath per slice).
    const math = getSharedViewportMath(state, rangeFrom, rangeTo, "md");
    const inMath = (from: number, to: number) =>
      math.length > 0 && math.some((m) => from < rangeFrom + m.to && to > rangeFrom + m.from);
    const skippedImageRanges: Array<{ from: number; to: number }> = [];
    const inSkippedImageRange = (from: number, to: number) =>
      skippedImageRanges.some((r) => from < r.to && to > r.from);
    const hide = (from: number, to: number) => {
      if (from < to) items.push({ from, to, deco: Decoration.replace({ inclusive: true }) });
    };

    syntaxTree(state).iterate({
      from: rangeFrom,
      to: rangeTo,
      enter(node) {
        const name = node.type.name;
        // Skip block widgets owned by `livePreviewField` and indented code blocks.
        if (name === "Table" || name === "FencedCode" || name === "CodeBlock") {
          const first = doc.lineAt(Math.max(rangeFrom, node.from)).number;
          const last = doc.lineAt(Math.min(rangeTo, Math.max(node.from, node.to - 1))).number;
          for (let ln = first; ln <= last; ln++) skippedBlockLines.add(ln);
          return false;
        }
        if (name === "InlineCode") {
          skippedImageRanges.push({ from: node.from, to: node.to });
          return true;
        }
        const headingMatch = /^(?:ATX|Setext)Heading([1-6])$/.exec(name);
        if (headingMatch) {
          const level = headingMatch[1]!;
          const line = doc.lineAt(node.from);
          if (!headingLines.has(line.number)) {
            headingLines.add(line.number);
            items.push({
              from: line.from,
              to: line.from,
              deco: Decoration.line({ attributes: { class: `ds-cm-h${level}`, "data-heading-level": `H${level}` } }),
            });
          }
          return true;
        }
        if (name === "Blockquote") {
          const first = doc.lineAt(Math.max(rangeFrom, node.from)).number;
          const last = doc.lineAt(Math.min(rangeTo, Math.max(node.from, node.to - 1))).number;
          for (let ln = first; ln <= last; ln++) {
            if (quoteLines.has(ln)) continue;
            quoteLines.add(ln);
            const line = doc.line(ln);
            items.push({
              from: line.from,
              to: line.from,
              deco: Decoration.line({ attributes: { class: "ds-cm-blockquote" } }),
            });
          }
          return true;
        }
        if (name === "QuoteMark") {
          const line = doc.lineAt(node.from);
          const markEnd = node.to < line.to && doc.sliceString(node.to, node.to + 1) === " " ? node.to + 1 : node.to;
          const emptyQuote = markEnd >= line.to;
          const editingPrefix = sel.empty
            ? sel.head > node.from && sel.head < markEnd
            : sel.from >= node.from && sel.to <= markEnd;
          if (!emptyQuote && !editingPrefix && !inMath(node.from, markEnd)) {
            items.push({ from: node.from, to: markEnd, deco: Decoration.replace({}) });
          }
          return false;
        }
        if (name === "HorizontalRule") {
          const line = doc.lineAt(node.from);
          if (!hrLines.has(line.number)) {
            hrLines.add(line.number);
            const overlaps = sel.from <= line.to && sel.to >= line.from;
            if (!overlaps && line.to > line.from) {
              items.push({
                from: line.from,
                to: line.to,
                deco: Decoration.replace({ widget: new HorizontalRuleWidget() }),
              });
            }
          }
          return false;
        }
        if (name === "ListItem") {
          const line = doc.lineAt(node.from);
          if (!listLines.has(line.number)) {
            const listMark = node.node.getChild("ListMark");
            if (listMark && listMark.from >= line.from && listMark.to <= line.to) {
              listLines.add(line.number);
              // Count Lezer ListItem ancestors plus any leading indentation on the outermost
              // ListItem (handles both 4-space CommonMark nesting and 2-space bullets under `1. `).
              let ancestorDepth = 0;
              let rootItem = node.node;
              for (let p = node.node.parent; p; p = p.parent) {
                if (p.type.name === "ListItem") {
                  ancestorDepth += 1;
                  rootItem = p;
                }
              }
              const leadingText = doc.sliceString(line.from, listMark.from);
              const rootLine = rootItem === node.node ? line : doc.lineAt(rootItem.from);
              const rootMark = rootItem === node.node ? listMark : rootItem.getChild("ListMark");
              const rootLeadingCols = rootMark && rootMark.from >= rootLine.from
                ? leadingIndentCols(doc.sliceString(rootLine.from, rootMark.from))
                : 0;
              const depth = Math.min(6, ancestorDepth + Math.floor(rootLeadingCols / 2));

              // Only replace leading indentation when it is purely whitespace (never strip `> ` in blockquotes).
              const replaceFrom = /^\s*$/.test(leadingText) ? line.from : listMark.from;
              const markerText = doc.sliceString(listMark.from, listMark.to);
              const isOrdered = /^\d+[.)]$/.test(markerText);

              // Detect GFM task checkbox (`- [ ] ` / `- [x] `) inside the item's first paragraph.
              const taskNode = node.node.getChild("Task")?.getChild("TaskMarker") ?? null;
              const hasTask = !isOrdered && taskNode !== null && taskNode.from >= listMark.to && taskNode.to <= line.to;
              const baseEnd = hasTask ? taskNode!.to : listMark.to;
              const markEnd = baseEnd < line.to && doc.sliceString(baseEnd, baseEnd + 1) === " " ? baseEnd + 1 : baseEnd;

              const editingPrefix = sel.empty
                ? sel.head > replaceFrom && sel.head < markEnd
                : sel.from >= replaceFrom && sel.to <= markEnd;

              if (!editingPrefix && !inMath(replaceFrom, markEnd)) {
                const hangEm = hasTask
                  ? 1.55
                  : isOrdered
                    ? (markerText.length <= 2 ? 1.75 : markerText.length === 3 ? 2.2 : 2.65)
                    : 1.4;
                const prevNonEmpty = line.number > 1 && doc.line(line.number - 1).text.trim().length > 0;
                const isTopItem = depth === 0 && prevNonEmpty;
                const cls = isTopItem ? "ds-cm-li ds-cm-li-top" : "ds-cm-li";
                items.push({
                  from: line.from,
                  to: line.from,
                  deco: Decoration.line({
                    attributes: {
                      class: cls,
                      style: `--ds-li-depth: ${depth}; --ds-li-hang: ${hangEm}em;`,
                    },
                  }),
                });
                const widget = hasTask
                  ? new TaskCheckboxWidget(/\[[xX]\]/.test(doc.sliceString(taskNode!.from, taskNode!.to)), taskNode!.from, taskNode!.to)
                  : isOrdered
                    ? new OrderedMarkWidget(markerText)
                    : new BulletWidget(depth);
                items.push({ from: replaceFrom, to: markEnd, deco: Decoration.replace({ widget }) });
              }
            }
          }
          return true;
        }
        if (HIDDEN_MARKS.has(name)) {
          if (name === "HeaderMark") {
            const line = doc.lineAt(node.from);
            const leading = doc.sliceString(line.from, node.from).trim().length === 0;
            const markEnd = leading && node.to < line.to && doc.sliceString(node.to, node.to + 1) === " " ? node.to + 1 : node.to;
            const emptyHeading = markEnd >= line.to;
            const editingPrefixOnly = sel.empty
              ? sel.head > node.from && sel.head < markEnd
              : sel.from >= node.from && sel.to <= markEnd;
            const show = emptyHeading || editingPrefixOnly;
            if (!show && !inMath(node.from, markEnd)) {
              items.push({ from: node.from, to: markEnd, deco: Decoration.replace({}) });
            }
            return false;
          }
          const parent = node.node.parent;
          const show = parent !== null && nodeTouched(parent);
          if (!show && !inMath(node.from, node.to)) hide(node.from, node.to);
          return false;
        }
        if (name === "CodeMark") {
          const parent = node.node.parent;
          if (parent?.type.name === "InlineCode" && !nodeTouched(parent)) hide(node.from, node.to);
          return false;
        }
        if (name === "Link") {
          if (!nodeTouched(node)) {
            for (let child = node.node.firstChild; child; child = child.nextSibling) {
              const cname = child.type.name;
              if (cname === "LinkMark" || cname === "URL" || cname === "LinkTitle") hide(child.from, child.to);
            }
          }
          return true;
        }
        if (name === "Image") {
          const urlNode = node.node.getChild("URL");
          const rawUrl = urlNode ? parseMarkdownImageDest(doc.sliceString(urlNode.from, urlNode.to)) : "";
          const rawImage = doc.sliceString(node.from, node.to);
          const label = rawImage.match(/^!\[([^\]]*)\]/)?.[1] ?? "";
          const resolved = rawUrl
            ? (/^(https?:|data:image\/)/i.test(rawUrl) ? rawUrl : resolver?.(rawUrl) ?? null)
            : null;
          if (urlNode && resolved) {
            skippedImageRanges.push({ from: node.from, to: node.to });
            if (!nodeTouched(node)) {
              items.push({ from: node.from, to: node.to, deco: Decoration.replace({ widget: new ImageWidget(resolved, label, rawUrl) }) });
            }
          }
          return false;
        }
        return true;
      },
    });

    // Fallback scan for Typora-style unescaped-space `![alt](path with spaces.png)` and
    // safe `<img src="..." style="zoom:50%" />` tags that strict CommonMark leaves unparsed.
    for (let ln = startLine.number; ln <= endLine.number; ln++) {
      if (skippedBlockLines.has(ln)) continue;
      const line = doc.line(ln);
      const matches = scanFallbackImagesOnLine(line.text);
      if (matches.length === 0) continue;
      for (const m of matches) {
        const from = line.from + m.from;
        const to = line.from + m.to;
        if (inSkippedImageRange(from, to) || inMath(from, to)) continue;
        if (fallbackImageSpans.some((s) => from < s.to && to > s.from)) continue;
        const resolved = /^(https?:|data:image\/)/i.test(m.src) ? m.src : resolver?.(m.src) ?? null;
        if (resolved && !touched(sel, from, to)) {
          fallbackImageSpans.push({ from, to });
          fallbackImageItems.push({
            from,
            to,
            deco: Decoration.replace({ widget: new ImageWidget(resolved, m.alt, m.src, m.widthHint, m.zoomHint) }),
          });
        }
      }
    }

    // Fallback for ordered items (`2. …`, `3. …`) immediately following a 2-space sub-bullet
    // without a blank line (CommonMark parses them as lazy paragraph continuations).
    for (let ln = startLine.number; ln <= endLine.number; ln++) {
      if (listLines.has(ln) || skippedBlockLines.has(ln) || headingLines.has(ln) || hrLines.has(ln)) continue;
      const line = doc.line(ln);
      const match = /^([ \t]*)(\d+[.)]) /.exec(line.text);
      if (!match) continue;
      const leading = match[1]!;
      const markerText = match[2]!;
      const replaceFrom = line.from;
      const markEnd = line.from + leading.length + markerText.length + 1;
      if (inMath(replaceFrom, markEnd)) continue;
      const editingPrefix = sel.empty
        ? sel.head > replaceFrom && sel.head < markEnd
        : sel.from >= replaceFrom && sel.to <= markEnd;
      if (editingPrefix) continue;
      listLines.add(ln);
      const depth = Math.min(6, Math.floor(leadingIndentCols(leading) / 2));
      const hangEm = markerText.length <= 2 ? 1.75 : markerText.length === 3 ? 2.2 : 2.65;
      const prevNonEmpty = ln > 1 && doc.line(ln - 1).text.trim().length > 0;
      const cls = depth === 0 && prevNonEmpty ? "ds-cm-li ds-cm-li-top" : "ds-cm-li";
      items.push({
        from: line.from,
        to: line.from,
        deco: Decoration.line({ attributes: { class: cls, style: `--ds-li-depth: ${depth}; --ds-li-hang: ${hangEm}em;` } }),
      });
      items.push({ from: replaceFrom, to: markEnd, deco: Decoration.replace({ widget: new OrderedMarkWidget(markerText) }) });
    }
  }

  // Remove any inline marks (e.g. `_` parsed as EmphasisMark inside an unescaped-space path)
  // that overlap a fallback image replacement so CM6 never sees nested replace decorations.
  const finalItems =
    fallbackImageSpans.length > 0
      ? [
          ...items.filter(
            (item) => item.to <= item.from || !fallbackImageSpans.some((s) => item.from < s.to && item.to > s.from),
          ),
          ...fallbackImageItems,
        ]
      : items;

  finalItems.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  let prevFrom = -1;
  let prevTo = -1;
  let prevSide = -Infinity;
  for (const item of finalItems) {
    // Deduplicate identical range replacements across overlapping visible ranges while keeping
    // distinct line decorations (e.g. blockquote + list on the same line) intact.
    if (item.to > item.from && item.from === prevFrom && item.to === prevTo && item.deco.startSide === prevSide) continue;
    builder.add(item.from, item.to, item.deco);
    prevFrom = item.from;
    prevTo = item.to;
    prevSide = item.deco.startSide;
  }
  return builder.finish();
}

/**
 * Full-document live-preview decorations (block + inline combined); pure helper for
 * tests and callers inspecting a standalone `EditorState`.
 */
export function buildLivePreview(state: EditorState): DecorationSet {
  const blocks = buildBlockLivePreview(state).decos;
  const inline = buildInlineLivePreview(state, [{ from: 0, to: state.doc.length }]);
  const all: Array<{ from: number; to: number; deco: Decoration }> = [];
  blocks.between(0, state.doc.length, (from, to, deco) => void all.push({ from, to, deco }));
  inline.between(0, state.doc.length, (from, to, deco) => void all.push({ from, to, deco }));
  all.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  for (const item of all) builder.add(item.from, item.to, item.deco);
  return builder.finish();
}

/** Freeze live-preview mark unfolding while a mouse drag selection is active. */
export const setLivePreviewFrozenEffect = StateEffect.define<boolean>();

const livePreviewFrozenField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    let next = value;
    for (const effect of tr.effects) {
      if (effect.is(setLivePreviewFrozenEffect)) next = effect.value;
    }
    if (tr.docChanged) next = false;
    return next;
  },
});

/**
 * Tracks active mouse drags per view WITHOUT dispatching synchronous CM transactions on
 * `mousedown` (which can interrupt native drag-selection on heading lines in Chromium).
 */
const pointerDraggingViews = new WeakSet<EditorView>();

const livePreviewInlinePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildInlineLivePreview(view.state, view.visibleRanges);
    }
    update(update: ViewUpdate) {
      const unfrozen = update.transactions.some((tr) => tr.effects.some((e) => e.is(setLivePreviewFrozenEffect) && !e.value));
      if (
        update.docChanged ||
        update.viewportChanged ||
        unfrozen ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      ) {
        this.decorations = buildInlineLivePreview(update.state, update.view.visibleRanges);
        return;
      }
      if (update.selectionSet) {
        if (pointerDraggingViews.has(update.view) || update.state.field(livePreviewFrozenField, false)) return;
        this.decorations = buildInlineLivePreview(update.state, update.view.visibleRanges);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
    eventHandlers: {
      mousedown(event, view) {
        if (event.button !== 0) return false;
        pointerDraggingViews.add(view);
        const release = () => {
          window.removeEventListener("mouseup", release, true);
          window.removeEventListener("dragend", release, true);
          window.removeEventListener("blur", release);
          if (!pointerDraggingViews.has(view)) return;
          pointerDraggingViews.delete(view);
          // Reconcile inline mark unfolding once the pointer drag finishes (after mouseup).
          view.dispatch({ effects: setLivePreviewFrozenEffect.of(false) });
        };
        window.addEventListener("mouseup", release, { once: true, capture: true });
        window.addEventListener("dragend", release, { once: true, capture: true });
        window.addEventListener("blur", release, { once: true });
        return false;
      },
    },
  },
);

/** Tracks whether the last block pass left an unfolded Table/Mermaid near the cursor. */
const blockHasUnfolded = new WeakMap<DecorationSet, boolean>();

function computeBlockFieldValue(state: EditorState): DecorationSet {
  const { decos, hasUnfolded } = buildBlockLivePreview(state);
  blockHasUnfolded.set(decos, hasUnfolded);
  return decos;
}

/**
 * Block-widget `StateField` (`Table` and `mermaid` diagrams): CodeMirror requires block
 * replacements to come from a `StateField`, while all inline & heading marks run in
 * `livePreviewInlinePlugin` strictly over `view.visibleRanges` for O(viewport) typing.
 */
export const livePreviewField = StateField.define<DecorationSet>({
  create: (state) => computeBlockFieldValue(state),
  update(value, tr) {
    const unfrozen = tr.effects.some((e) => e.is(setLivePreviewFrozenEffect) && !e.value);
    const metaChanged = tr.effects.some(
      (e) =>
        e.is(setCommentsEffect) ||
        e.is(setActiveCommentEffect) ||
        e.is(setMarksEffect) ||
        e.is(setMarksVisibleEffect) ||
        e.is(setMarksVisibleKindsEffect) ||
        e.is(setActiveMarkEffect),
    );
    if (tr.docChanged || syntaxTree(tr.startState) !== syntaxTree(tr.state)) {
      return computeBlockFieldValue(tr.state);
    }
    const hadUnfolded = blockHasUnfolded.get(value) === true;
    if (metaChanged) {
      if (value.size === 0 && !hadUnfolded) return value;
      return computeBlockFieldValue(tr.state);
    }
    if (unfrozen || tr.selection) {
      if (tr.state.field(livePreviewFrozenField, false)) return value;
      if (!hadUnfolded && value.size === 0) return value;
      const sel = tr.state.selection.main;
      if (!hadUnfolded && !selectionTouchesAny(value, sel.from, sel.to)) return value;
      return computeBlockFieldValue(tr.state);
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export function livePreview(): Extension {
  return [livePreviewFrozenField, livePreviewField, livePreviewInlinePlugin];
}

/** Editor theme variables consumed by typography.css are defined on `.ds-studio`. */
export const mdHighlightStyle = HighlightStyle.define([
  { tag: t.heading, class: "ds-md-heading" },
  { tag: t.strong, class: "ds-md-strong" },
  { tag: t.emphasis, class: "ds-md-em" },
  { tag: t.strikethrough, class: "ds-md-strike" },
  { tag: t.link, class: "ds-md-link" },
  { tag: t.url, class: "ds-md-url" },
  { tag: t.monospace, class: "ds-md-code" },
  { tag: t.quote, class: "ds-md-quote" },
  { tag: t.list, class: "ds-md-list" },
  { tag: t.meta, class: "ds-md-meta" },
  { tag: t.processingInstruction, class: "ds-md-fence" },
  { tag: t.contentSeparator, class: "ds-md-sep" },
  { tag: t.labelName, class: "ds-md-label" },
  { tag: t.comment, class: "ds-md-comment" },
  { tag: t.atom, class: "ds-md-atom" },
  { tag: t.bool, class: "ds-md-bool" },
]);

/** Full Markdown language support: GFM + live preview + KaTeX + highlight classes. */
export function markdownLivePreview(): Extension {
  return [markdown({ base: markdownLanguage }), syntaxHighlighting(mdHighlightStyle), livePreview(), mathPreview({ kind: "md" })];
}
