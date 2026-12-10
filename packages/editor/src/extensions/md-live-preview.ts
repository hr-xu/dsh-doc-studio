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

/** Local renderer for table widgets (avoids a cycle with the Read view). */
const tableMd = new MarkdownIt({ html: false, linkify: false });
const renderMarkdownHtml = (text: string): string => tableMd.render(text);
import { tags as t } from "@lezer/highlight";
import { mathPreview, scanMath } from "./math-preview.js";
type MermaidAPI = typeof import("mermaid").default;

/** Marks hidden on non-cursor lines. */
const HIDDEN_MARKS = new Set(["HeaderMark", "EmphasisMark", "StrikethroughMark"]);

class MermaidWidget extends WidgetType {
  constructor(readonly code: string) {
    super();
  }
  override eq(other: MermaidWidget): boolean {
    return other.code === this.code;
  }
  override toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "ds-mermaid";
    wrap.dataset.code = this.code;
    const holder = document.createElement("div");
    holder.className = "ds-mermaid-loading";
    holder.textContent = "mermaid…";
    wrap.appendChild(holder);
    let live = true;
    void renderMermaid(this.code)
      .then((svg) => {
        if (!live) return;
        holder.className = "ds-mermaid-svg";
        holder.innerHTML = svg;
        const found = EditorView.findFromDOM(wrap);
        if (found) found.requestMeasure();
      })
      .catch((error: unknown) => {
        if (!live) return;
        holder.className = "ds-mermaid-error";
        holder.textContent = `mermaid: ${error instanceof Error ? error.message : String(error)}`;
      });
    wrap.addEventListener("DOMNodeRemoved", () => {
      live = false;
    });
    void view;
    return wrap;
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
export async function renderMermaid(code: string): Promise<string> {
  const mermaid = await loadMermaid();
  const { svg } = await mermaid.render(`ds-mermaid-${++mermaidSeq}`, code);
  return svg;
}

class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly rawSrc: string,
  ) {
    super();
  }
  override eq(other: ImageWidget): boolean {
    return other.src === this.src && other.alt === this.alt && other.rawSrc === this.rawSrc;
  }
  override toDOM(): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "ds-image-wrap";
    const img = document.createElement("img");
    img.src = this.src;
    img.alt = this.alt;
    img.title = this.alt || this.rawSrc;
    img.className = "ds-image";
    img.loading = "lazy";
    img.addEventListener("error", () => {
      wrap.textContent = `图片无法加载：${this.alt || this.rawSrc}`;
      wrap.classList.add("ds-image-broken");
    });
    wrap.appendChild(img);
    return wrap;
  }
  override ignoreEvent(event: Event): boolean {
    return event.type !== "mousedown";
  }
}

const tableHighlightCleanup = new WeakMap<HTMLElement, () => void>();

/** Rendered table widget: markdown-it + KaTeX; clicking a row puts the cursor on its source line (the table expands). */
class TableWidget extends WidgetType {
  constructor(
    readonly markdown: string,
    readonly firstLine: number,
    readonly marks: CommentEntry[],
    readonly activeId: string | null,
    readonly highlights: MarkEntry[] = [],
    readonly activeMarkId: string | null = null,
  ) {
    super();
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
    const points = buildDomSourceMap(wrap, this.markdown);
    const base = view.state.doc.line(this.firstLine + 1).from;
    const ranges: Array<{ id: string; range: Range; key: string }> = [];
    const markRanges: Array<{ id: string; range: Range; key: string }> = [];
    const located = widgetCommentRanges.get(view) ?? new Map<string, Range>();
    widgetCommentRanges.set(view, located);
    for (const mark of this.marks) {
      const range = domRangeOf(points, Math.max(0, mark.from - base), Math.min(this.markdown.length, mark.to - base));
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
      const range = domRangeOf(points, Math.max(0, mark.from - base), Math.min(this.markdown.length, mark.to - base));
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
    wrap.addEventListener("mouseup", event => {
      if (event.button !== 0) return;
      const sel = wrap.ownerDocument.getSelection();
      if (sel?.rangeCount && !sel.isCollapsed) {
        const range = sel.getRangeAt(0);
        if (!wrap.contains(range.commonAncestorContainer)) return;
        const selected = sourceRangeForSelection(points, range);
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
  override destroy(dom: HTMLElement): void { tableHighlightCleanup.get(dom)?.(); }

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

/**
 * Inline & line live-preview decorations restricted to `ranges` (`view.visibleRanges`).
 *
 * Heading `#` stability rule:
 *  - Keep `## ` hidden when clicking or drag-selecting heading text so H1–H4 lines never
 *    jump 30px right under the pointer or swallow left-edge selections.
 *  - Unfold `## ` only while typing an empty heading (`markEnd === line.to`), when a collapsed
 *    caret is strictly inside the `#` prefix itself, or when a range selection lies strictly
 *    inside `node.from..markEnd`.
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
  const headingLines = new Set<number>();

  for (const range of ranges) {
    const startLine = doc.lineAt(Math.max(0, range.from));
    const endLine = doc.lineAt(Math.min(doc.length, range.to));
    const rangeFrom = startLine.from;
    const rangeTo = endLine.to;
    if (rangeTo <= rangeFrom) continue;

    // Only scan math inside this visible slice, and skip entirely when there is no `$`.
    const slice = doc.sliceString(rangeFrom, rangeTo);
    const math = slice.includes("$") ? scanMath(slice, 0, slice.length, "md") : [];
    const inMath = (from: number, to: number) =>
      math.length > 0 && math.some((m) => from < rangeFrom + m.to && to > rangeFrom + m.from);
    const hide = (from: number, to: number) => {
      if (from < to) items.push({ from, to, deco: Decoration.replace({ inclusive: true }) });
    };

    syntaxTree(state).iterate({
      from: rangeFrom,
      to: rangeTo,
      enter(node) {
        const name = node.type.name;
        // Skip block widgets owned by `livePreviewField`.
        if (name === "Table" || name === "FencedCode") return false;
        const headingMatch = /^(?:ATX|Setext)Heading([1-4])$/.exec(name);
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
          const rawUrl = urlNode ? doc.sliceString(urlNode.from, urlNode.to).trim().replace(/^<|>$/g, "") : "";
          const rawImage = doc.sliceString(node.from, node.to);
          const label = rawImage.match(/^!\[([^\]]*)\]/)?.[1] ?? "";
          const resolved = rawUrl
            ? (/^(https?:|data:image\/)/i.test(rawUrl) ? rawUrl : resolver?.(rawUrl) ?? null)
            : null;
          if (resolved && !nodeTouched(node)) {
            items.push({ from: node.from, to: node.to, deco: Decoration.replace({ widget: new ImageWidget(resolved, label, rawUrl) }) });
          }
          return false;
        }
        return true;
      },
    });
  }

  items.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  let prevFrom = -1;
  let prevTo = -1;
  let prevSide = -Infinity;
  for (const item of items) {
    // Deduplicate identical range entries if adjacent visible ranges share a boundary line.
    if (item.from === prevFrom && item.to === prevTo && item.deco.startSide === prevSide) continue;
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
