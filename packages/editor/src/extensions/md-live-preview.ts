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
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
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

/**
 * Live-preview decorations for the WHOLE document (pure function of the state).
 * Token-level rule: marks of a bold / code span / link are shown only while the
 * selection touches that node; the rest of the line stays rendered, so clicking
 * into a line never makes its twenty code spans "explode" into backticks.
 */
export function buildLivePreview(state: EditorState): DecorationSet {
  const doc = state.doc;
  const sel = state.selection.main;
  const cursorLine = doc.lineAt(sel.head).number;
  const builder = new RangeSetBuilder<Decoration>();
  const text = doc.toString();
  const hide = (from: number, to: number) => {
    if (from >= to) return;
    builder.add(from, to, Decoration.replace({ inclusive: true }));
  };
  const math = scanMath(text, 0, doc.length, "md");
  const inMath = (from: number, to: number) => math.some((m) => from < m.to && to > m.from);
  const nodeTouched = (node: { from: number; to: number }) => touched(sel, node.from, node.to);
  const headingLines = new Set<number>();

  syntaxTree(state).iterate({
    enter(node) {
      const name = node.type.name;
      const headingMatch = /^(?:ATX|Setext)Heading([1-4])$/.exec(name);
      if (headingMatch) {
        const level = headingMatch[1]!;
        const line = doc.lineAt(node.from);
        if (!headingLines.has(line.number)) {
          headingLines.add(line.number);
          builder.add(line.from, line.from, Decoration.line({ attributes: { class: `ds-cm-h${level}`, "data-heading-level": `H${level}` } }));
        }
        return true;
      }
      if (HIDDEN_MARKS.has(name)) {
        const isHeader = name === "HeaderMark";
        const parent = node.node.parent;
        if (isHeader) {
          const line = doc.lineAt(node.from);
          const leading = doc.sliceString(line.from, node.from).trim().length === 0;
          // Hide ATX heading hashes together with their single trailing space so headings align cleanly
          // with body text and have no invisible gap at their left edge.
          const markEnd = leading && node.to < line.to && doc.sliceString(node.to, node.to + 1) === " " ? node.to + 1 : node.to;
          // Unfold only for a collapsed caret on this line, or when a range selection actually overlaps
          // the prefix itself — drag-selecting heading text stays steady and free of `#` jumps.
          const show = sel.empty
            ? line.number === cursorLine
            : sel.from < markEnd && sel.to > node.from;
          if (!show && !inMath(node.from, markEnd)) {
            builder.add(node.from, markEnd, Decoration.replace({}));
          }
          return false;
        }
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
        const rawUrl = urlNode ? state.doc.sliceString(urlNode.from, urlNode.to).trim().replace(/^<|>$/g, "") : "";
        const rawImage = state.doc.sliceString(node.from, node.to);
        const label = rawImage.match(/^!\[([^\]]*)\]/)?.[1] ?? "";
        const resolver = state.facet(assetUrlResolver);
        const resolved = rawUrl
          ? (/^(https?:|data:image\/)/i.test(rawUrl) ? rawUrl : resolver?.(rawUrl) ?? null)
          : null;
        if (resolved && !nodeTouched(node)) {
          builder.add(node.from, node.to, Decoration.replace({ widget: new ImageWidget(resolved, label, rawUrl) }));
        }
        return false;
      }
      if (name === "Table") {
        let firstLine = doc.lineAt(node.from);
        if (firstLine.text.trim() === "" && firstLine.to < doc.length) firstLine = doc.lineAt(Math.min(firstLine.to + 1, doc.length - 1));
        const lastLine = doc.lineAt(Math.min(node.to, doc.length - 1));
        const inside = cursorLine >= firstLine.number && cursorLine <= lastLine.number;
        const overlaps = sel.from <= lastLine.to && sel.to >= firstLine.from;
        if (!inside && !overlaps) {
          const markdown = doc.sliceString(firstLine.from, lastLine.to);
          // a RANGE replacement (point widgets may not have a non-empty range)
          const comments = state.field(commentsField, false);
          const marks = comments?.entries.filter(mark => mark.from < lastLine.to && mark.to > firstLine.from) ?? [];
          const markState = state.field(marksField, false);
          const highlights = markState?.visible
            ? markState.entries.filter(mark => mark.to > mark.from && markState.visibleKinds.has(mark.kind) && mark.from < lastLine.to && mark.to > firstLine.from)
            : [];
          builder.add(firstLine.from, lastLine.to, Decoration.replace({ widget: new TableWidget(markdown, firstLine.number - 1, marks, comments?.active ?? null, highlights, markState?.active ?? null), block: true }));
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
          }
        }
        return false;
      }
      return true;
    },
  });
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

const livePreviewPointerFreeze = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (event.button !== 0) return false;
    if (!view.state.field(livePreviewFrozenField, false)) {
      view.dispatch({ effects: setLivePreviewFrozenEffect.of(true) });
    }
    const release = () => {
      window.removeEventListener("mouseup", release, true);
      window.removeEventListener("dragend", release, true);
      window.removeEventListener("blur", release);
      if (view.state.field(livePreviewFrozenField, false)) {
        view.dispatch({ effects: setLivePreviewFrozenEffect.of(false) });
      }
    };
    window.addEventListener("mouseup", release, { once: true, capture: true });
    window.addEventListener("dragend", release, { once: true, capture: true });
    window.addEventListener("blur", release, { once: true });
    return false;
  },
});

/**
 * Block decorations (tables, mermaid diagrams) must come from a StateField:
 * CodeMirror rejects block widgets provided by a ViewPlugin
 * ("Block decorations may not be specified via plugins").
 */
export const livePreviewField = StateField.define<DecorationSet>({
  create: (state) => buildLivePreview(state),
  update(value, tr) {
    const unfrozen = tr.effects.some((e) => e.is(setLivePreviewFrozenEffect) && !e.value);
    const metaChanged = tr.effects.some((e) =>
      e.is(setCommentsEffect) || e.is(setActiveCommentEffect) || e.is(setMarksEffect) || e.is(setMarksVisibleEffect) || e.is(setMarksVisibleKindsEffect) || e.is(setActiveMarkEffect),
    );
    if (tr.docChanged || metaChanged || unfrozen || syntaxTree(tr.startState) !== syntaxTree(tr.state)) return buildLivePreview(tr.state);
    if (tr.selection) {
      if (tr.state.field(livePreviewFrozenField, false)) return value;
      return buildLivePreview(tr.state);
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export function livePreview(): Extension {
  return [livePreviewFrozenField, livePreviewField, livePreviewPointerFreeze];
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
