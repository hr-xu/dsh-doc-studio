/**
 * Read view ("预览审阅"): clean typesetting (markdown-it + KaTeX + Mermaid) with the
 * full review abilities of the editor.
 *
 *  - Block elements carry `data-source-lines` (markdown-it `token.map`).
 *  - A selection made in the preview is mapped back to exact source offsets
 *    (markdown-source-map.ts), so「批注 | 改写 ⌘K | 提问」works inside
 *    bold / code spans / table cells.
 *  - Comment threads and the draft range are highlighted on the preview and
 *    measured for the right-hand rail; clicking a highlight selects its card.
 *  - A word-level review (candidate or external change) is rendered in place:
 *    `~~deleted~~` / `++inserted++`, with one decision row under each paragraph.
 *
 * Performance: the markdown is memoised, the DOM↔source map is rebuilt only when the
 * text or the highlighted set changes, and scroll measurement reports only real changes.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildDomSourceMap, pointAtRaw, domRangeOf, sourceRangeForSelection, type DomRawPoint } from "../dom-source-map.js";
export { buildDomSourceMap, pointAtRaw, sourceRangeForSelection } from "../dom-source-map.js";
import MarkdownIt from "markdown-it";
import katex from "katex";
import { fileKind, type CommentThread, type Mark, type ResolvedRange, type TextQuoteAnchor } from "../types.js";
import { buildAnchor, resolveAnchor } from "../anchor.js";
import { lineStartsOf, resolveRenderedSelectionToSource, visibleMap, type RawRange, type VisibleChar } from "../markdown-source-map.js";
import { renderMermaid } from "../extensions/md-live-preview.js";
import { showFloatingMenu, type FloatingMenuItem } from "../extensions/comments.js";
import type { AnchorY } from "../extensions/comments.js";
import type { MarkTarget } from "../extensions/marks.js";
import type { ReviewUnit } from "../review-model.js";

const md = new MarkdownIt({ html: false, linkify: true, breaks: false, typographer: false });

type InlineRule = Parameters<typeof md.inline.ruler.after>[2];
type BlockRule = Parameters<typeof md.block.ruler.after>[2];
type StateInline = Parameters<InlineRule>[0];
type StateBlock = Parameters<BlockRule>[0];
type RenderRule = NonNullable<typeof md.renderer.rules.fence>;

// ---- inline $…$ and \(…\) (never crosses a line break) ----
function mathInline(state: StateInline, silent: boolean): boolean {
  const src = state.src;
  const start = state.pos;
  const open = src[start];
  if (open !== "$" && open !== "\\") return false;
  const closeParen = open === "\\";
  if (closeParen && src[start + 1] !== "(") return false;
  if (!closeParen && src[start + 1] === "$") return false;
  const openerLen = closeParen ? 2 : 1;
  const first = src[start + openerLen];
  if (first === undefined || /\s/.test(first)) return false;
  const lineEnd = src.indexOf("\n", start);
  const limit = (lineEnd === -1 ? state.posMax : Math.min(lineEnd, state.posMax)) as number;
  let i = start + openerLen;
  while (i < limit) {
    if (src[i] === "\\") {
      if (closeParen && src.startsWith("\\)", i)) {
        if (/\s/.test(src[i - 1]!) || i <= start + openerLen) return false;
        if (!silent) pushInline(state, src.slice(start + openerLen, i));
        state.pos = i + 2;
        return true;
      }
      i += 2;
      continue;
    }
    if (!closeParen && src[i] === "$") {
      if (/\s/.test(src[i - 1]!) || i <= start + openerLen) return false;
      const nxt = src[i + 1];
      if (nxt !== undefined && /\d/.test(nxt)) return false;
      if (!silent) pushInline(state, src.slice(start + openerLen, i));
      state.pos = i + 1;
      return true;
    }
    i++;
  }
  return false;
}

function pushInline(state: StateInline, tex: string): void {
  const token = state.push("math_inline", "span", 0);
  token.content = tex;
  token.block = false;
}

// ---- block $$ … $$ ----
function mathBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const begin = state.bMarks[startLine]! + state.tShift[startLine]!;
  const src = state.src;
  if (!src.startsWith("$$", begin)) return false;
  const firstLine = src.slice(begin, state.eMarks[startLine]!);
  const closeOnFirst = firstLine.trimEnd().endsWith("$$") && firstLine.trim().length > 2;
  if (closeOnFirst) {
    if (!silent) pushBlock(state, firstLine.trim().slice(2, -2));
    state.line = startLine + 1;
    return true;
  }
  let content = firstLine.slice(2);
  for (let next = startLine + 1; next < endLine; next++) {
    const line = src.slice(state.bMarks[next]! + state.tShift[next]!, state.eMarks[next]!);
    const idx = line.indexOf("$$");
    if (idx !== -1) {
      content += `\n${line.slice(0, idx)}`;
      if (!silent) pushBlock(state, content.trim());
      state.line = next + 1;
      return true;
    }
    if (line.trim() === "" && next + 1 < endLine) {
      const after = src.slice(state.bMarks[next + 1]! + state.tShift[next + 1]!, state.eMarks[next + 1]!);
      if (!after.includes("$$")) return false;
    }
    content += `\n${line}`;
  }
  return false;
}

function pushBlock(state: StateBlock, tex: string): void {
  const token = state.push("math_block", "div", 0);
  token.block = true;
  token.content = tex;
  token.markup = "$$";
}

md.inline.ruler.after("escape", "math_inline", mathInline);
md.block.ruler.after("fence", "math_block", mathBlock);
md.renderer.rules.math_inline = (tokens, idx) => `<span class="ds-math ds-math-inline">${katex.renderToString(tokens[idx]!.content, { throwOnError: false, strict: "ignore", output: "html" })}</span>`;
md.renderer.rules.math_block = (tokens, idx) => `<div class="ds-math ds-math-display">${katex.renderToString(tokens[idx]!.content, { throwOnError: false, displayMode: true, strict: "ignore", output: "html" })}</div>`;

// every opening block token with a `map` carries its 0-based source line range
const origRenderToken = md.renderer.renderToken.bind(md.renderer);
md.renderer.renderToken = (tokens, idx, options) => {
  const token = tokens[idx]!;
  if (token.block && token.nesting === 1 && token.map) token.attrJoin("data-source-lines", `${token.map[0]}:${token.map[1]}`);
  return origRenderToken(tokens, idx, options);
};

const origFence = md.renderer.rules.fence!;
const fence: RenderRule = (tokens, idx, options, env, self) => {
  const token = tokens[idx]!;
  if (token.info.trim().startsWith("mermaid")) {
    return `<div class="ds-mermaid" data-mermaid><pre style="display:none">${md.utils.escapeHtml(token.content)}</pre></div>`;
  }
  return origFence(tokens, idx, options, env, self);
};
md.renderer.rules.fence = fence;

/** Render inline markdown (math via KaTeX; mermaid fences stay as code) — for the Cmd+K Ask bubble. */
export function renderMarkdownHtml(text: string): string {
  return md.render(text);
}

/** Pending review units: `~~deleted~~` (strikethrough) and our own `++inserted++` marker. */
md.enable("strikethrough");
md.inline.ruler.after("strikethrough", "ds_insert", (state, silent) => {
  const start = state.pos;
  if (state.src[start] !== "+" || state.src[start + 1] !== "+") return false;
  const scan = state.src.slice(start + 2);
  const close = scan.indexOf("++");
  if (close <= 0) return false;
  const content = scan.slice(0, close);
  if (/\s/.test(content[0]!) || /\s/.test(content.at(-1)!) || content.includes("+")) return false;
  if (!silent) {
    const token = state.push("ds_insert", "ins", 0);
    token.content = content;
  }
  state.pos = start + 2 + close + 2;
  return true;
});
md.renderer.rules.ds_insert = (tokens, idx) => `<ins>${md.utils.escapeHtml(tokens[idx]!.content)}</ins>`;
// markdown-it renders strikethrough as <s>; a review deletion is a <del>
md.renderer.rules.s_open = () => "<del>";
md.renderer.rules.s_close = () => "</del>";

function renderMermaidBlocks(root: HTMLElement): () => void {
  let live = true;
  for (const node of Array.from(root.querySelectorAll<HTMLElement>(".ds-mermaid[data-mermaid]"))) {
    const code = node.querySelector("pre")?.textContent ?? "";
    const holder = document.createElement("div");
    holder.className = "ds-mermaid-loading";
    holder.textContent = "mermaid…";
    node.appendChild(holder);
    void renderMermaid(code)
      .then((svg) => {
        if (!live) return;
        holder.className = "ds-mermaid-svg";
        holder.innerHTML = svg;
      })
      .catch((error: unknown) => {
        if (!live) return;
        holder.className = "ds-mermaid-error";
        holder.textContent = `mermaid: ${error instanceof Error ? error.message : String(error)}`;
      });
  }
  return () => {
    live = false;
  };
}

// ---------------- DOM ↔ source mapping ----------------

export interface ReadOnlyViewProps {
  file: string;
  content: string;
  /** 批注 over a selection in the read view (same capsule as the editor). */
  onStartDraft?(anchor: TextQuoteAnchor, range: ResolvedRange): void;
  /** `panelTop` is relative to the visible host (for the panel anchor). */
  onCmdK?(from: number, to: number, mode: "edit" | "ask", panelTop: number): void;
  /** Highlight the draft range (CSS Custom Highlight API when available). */
  draftRange?: ResolvedRange | null;
  /** Threads to highlight on the preview. */
  threads?: readonly CommentThread[];
  activeId?: string | null;
  onSelectThread?(id: string): void;
  /** Highlighter marks drawn on the preview (keep = solid underline, like = highlighter, note = dotted underline). */
  marks?: readonly Mark[];
  onOpenMark?(id: string): void;
  /** User chose「标记」for a selection in the preview; `panelTop` anchors the kind picker. */
  onPickMark?(target: MarkTarget, panelTop: number): void;
  /** Reports highlight y positions (relative to the scroll content) after each layout. */
  onMeasureAnchors?(anchors: AnchorY[]): void;
  onHeight?(height: number): void;
  /** Word-level review rendered in place: per-unit decisions get their own row under the paragraph. */
  review?: {
    units: ReviewUnit[];
    accepted: Set<string>;
    rejected: Set<string>;
    external: boolean;
    /** Id of the unit the navigation is on (scrolled into view and highlighted). */
    focusId: string | null;
    onDecide(unitId: string, kind: "accepted" | "rejected"): void;
  };
}

interface ReadCapsule {
  /** Relative to the scroll content (the capsule lives inside the scrolling host). */
  top: number;
  /** Relative to the visible pane (for the Cmd+K panel, which lives outside the scroller). */
  panelTop: number;
  left: number;
  from: number;
  to: number;
}

export const DRAFT_HIGHLIGHT = "ds-draft";
const HIGHLIGHT_NS = "ds-comment";

/** Decision row under a paragraph: takes its own line so it never covers the text. */
function renderUnitActions(units: ReviewUnit[], external: boolean, onDecide: (unitId: string, kind: "accepted" | "rejected") => void): HTMLElement {
  const row = document.createElement("div");
  row.className = "ds-review-actions";
  row.setAttribute("role", "group");
  row.setAttribute("aria-label", "修改决定");
  row.dataset.unitIds = units.map((u) => u.id).join(" ");
  for (const u of units) {
    const summary = document.createElement("span");
    summary.className = "ds-review-actions-summary";
    summary.textContent = u.summary;
    summary.title = u.summary;
    row.appendChild(summary);
    const accept = document.createElement("button");
    accept.type = "button";
    accept.className = "ds-btn ds-btn-accept";
    accept.textContent = external ? "保留当前版本" : "接受";
    accept.addEventListener("mousedown", (e) => e.preventDefault());
    accept.addEventListener("click", () => onDecide(u.id, "accepted"));
    const reject = document.createElement("button");
    reject.type = "button";
    reject.className = "ds-btn ds-btn-reject";
    reject.textContent = external ? "恢复原文" : "保留原文";
    reject.addEventListener("mousedown", (e) => e.preventDefault());
    reject.addEventListener("click", () => onDecide(u.id, "rejected"));
    row.appendChild(accept);
    row.appendChild(reject);
  }
  return row;
}

/** The outermost block element whose source lines contain `line`, or null. */
function blockOfLine(article: HTMLElement, line: number): HTMLElement | null {
  for (const el of Array.from(article.querySelectorAll<HTMLElement>("[data-source-lines]"))) {
    if (el.parentElement?.closest("[data-source-lines]")) continue;
    const [s, e] = (el.dataset.sourceLines ?? "").split(":").map(Number) as [number, number];
    if (Number.isFinite(s) && Number.isFinite(e) && s <= line && line < e) return el;
  }
  return null;
}

export function ReadOnlyView({
  file,
  content,
  onStartDraft,
  onCmdK,
  draftRange,
  threads = [],
  activeId = null,
  onSelectThread,
  marks = [],
  onOpenMark,
  onPickMark,
  onMeasureAnchors,
  onHeight,
  review,
}: ReadOnlyViewProps) {
  const ref = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const [capsule, setCapsule] = useState<ReadCapsule | null>(null);
  const pointsRef = useRef<DomRawPoint[]>([]);
  const kind = fileKind(file);
  const html = useMemo(() => (kind === "md" ? md.render(content) : ""), [content, kind]);
  useEffect(() => {
    if (!ref.current || kind !== "md") return;
    return renderMermaidBlocks(ref.current);
  }, [html, kind]);
  useEffect(() => setCapsule(null), [content, html]);

  const measurable = useMemo(() => threads.filter((t) => t.scope === "selection" && !t.orphaned && t.resolvedRange), [threads]);
  const markables = useMemo(() => marks.filter((m) => !m.orphaned && m.resolvedRange && m.resolvedRange.to > m.resolvedRange.from), [marks]);
  /** Identity of what is highlighted: only a real change rebuilds the DOM↔source map. */
  const highlightKey = useMemo(
    () => `${measurable.map((t) => `${t.id}:${t.resolvedRange!.from}-${t.resolvedRange!.to}:${t.status}`).join(",")}|${activeId ?? ""}|${draftRange ? `${draftRange.from}-${draftRange.to}` : ""}|${markables.map((m) => `${m.id}:${m.resolvedRange!.from}-${m.resolvedRange!.to}:${m.kind}`).join(",")}`,
    [measurable, markables, activeId, draftRange],
  );
  const reviewKey = review ? `${review.units.map((u) => u.id).join(",")}|${[...review.accepted].join(",")}|${[...review.rejected].join(",")}|${review.focusId ?? ""}|${review.external}` : "";
  const measureRef = useRef({ onMeasureAnchors, onHeight });
  measureRef.current = { onMeasureAnchors, onHeight };
  const lastSentRef = useRef("");

  const markup = useMemo(() => ({ __html: html }), [html]);
  useEffect(() => {
    const article = articleRef.current;
    pointsRef.current = article && kind === "md" ? buildDomSourceMap(article, content) : [];
  }, [html, content, kind]);

  useEffect(() => {
    const api = typeof CSS !== "undefined" ? (CSS as unknown as { highlights?: Map<string, Highlight> }) : undefined;
    const highlights = api?.highlights;
    if (highlights) {
      // `::highlight(name)` cannot be wildcarded: aggregate into FIXED names
      const groups = { open: [] as Range[], active: [] as Range[], resolved: [] as Range[], draft: [] as Range[], "mark-keep": [] as Range[], "mark-like": [] as Range[], "mark-note": [] as Range[] };
      for (const t of measurable) {
        const range = domRangeOf(pointsRef.current, t.resolvedRange!.from, t.resolvedRange!.to);
        if (!range) continue;
        if (t.id === activeId) groups.active.push(range);
        else if (t.status === "resolved") groups.resolved.push(range);
        else groups.open.push(range);
      }
      if (draftRange) {
        const range = domRangeOf(pointsRef.current, draftRange.from, draftRange.to);
        if (range) groups.draft.push(range);
      }
      for (const m of markables) {
        const range = domRangeOf(pointsRef.current, m.resolvedRange!.from, m.resolvedRange!.to);
        if (range) groups[`mark-${m.kind}`].push(range);
      }
      // The registry belongs to the page. A second open tab owns other ranges.
      for (const [state, ranges] of Object.entries(groups)) {
        if (!ranges.length) continue;
        const name = state === "draft" ? DRAFT_HIGHLIGHT : state.startsWith("mark-") ? `ds-${state}` : `${HIGHLIGHT_NS}-${state}`;
        const group = highlights.get(name) ?? new Highlight();
        for (const range of ranges) group.add(range);
        highlights.set(name, group);
      }
      return () => {
        for (const [state, ranges] of Object.entries(groups)) {
          const name = state === "draft" ? DRAFT_HIGHLIGHT : state.startsWith("mark-") ? `ds-${state}` : `${HIGHLIGHT_NS}-${state}`;
          const group = highlights.get(name);
          if (!group) continue;
          for (const range of ranges) group.delete(range);
          if (group.size === 0) highlights.delete(name);
        }
      };
    }
  }, [html, content, kind, highlightKey]);

  useEffect(() => {
    const article = articleRef.current;
    if (!article) return;
    const rows: HTMLElement[] = [];
    if (review) {
      // one decision row per block that holds pending units, inserted BELOW the block (never over the text)
      const pending = review.units.filter((u) => !review.accepted.has(u.id) && !review.rejected.has(u.id));
      const byBlock = new Map<HTMLElement, ReviewUnit[]>();
      for (const u of pending) {
        const block = blockOfLine(article, u.origLines[0]);
        if (block) byBlock.set(block, [...(byBlock.get(block) ?? []), u]);
      }
      for (const [block, units] of byBlock) {
        const row = renderUnitActions(units, review.external, review.onDecide);
        const after = block.closest("table") ?? block;
        after.insertAdjacentElement("afterend", row);
        rows.push(row);
      }
      article.querySelectorAll(".ds-review-focus").forEach((el) => el.classList.remove("ds-review-focus"));
      if (review.focusId) {
        const target = review.units.find((u) => u.id === review.focusId);
        const block = target ? blockOfLine(article, target.origLines[0]) : null;
        block?.classList.add("ds-review-focus");
        block?.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    }
    return () => { for (const row of rows) row.remove(); article.querySelectorAll(".ds-review-focus").forEach(el => el.classList.remove("ds-review-focus")); };
  }, [html, reviewKey]);

  // measurement (scroll / resize / layout) is separate from mapping and only reports real changes
  useEffect(() => {
    const host = ref.current;
    const article = articleRef.current;
    if (!host || !article || kind !== "md") return;
    const measure = () => {
      const { onMeasureAnchors, onHeight } = measureRef.current;
      if (!onMeasureAnchors && !onHeight) return;
      // y inside the SCROLL CONTENT: (viewportTop - hostViewportTop) + scrollTop
      const hostRect = host.getBoundingClientRect();
      const base = hostRect.top - host.scrollTop;
      const topOf = (p: DomRawPoint | undefined): number | null => {
        if (!p) return null;
        const range = document.createRange();
        range.setStart(p.node, p.offset);
        range.setEnd(p.node, p.offset + 1);
        const rect = range.getClientRects()[0];
        return rect ? Math.round(rect.top - base) : null;
      };
      const out: AnchorY[] = measurable.map((t) => {
        const y = topOf(pointAtRaw(pointsRef.current, t.resolvedRange!.from));
        return { id: t.id, y, above: y === null };
      });
      if (draftRange) {
        const y = topOf(pointAtRaw(pointsRef.current, draftRange.from));
        if (y !== null) out.push({ id: "__draft", y, above: false });
      }
      const key = `${out.map((x) => `${x.id}:${x.y}`).join(",")}|${host.clientHeight}`;
      if (key === lastSentRef.current) return; // nothing moved: do not re-render the parent
      lastSentRef.current = key;
      onMeasureAnchors?.(out);
      onHeight?.(host.clientHeight);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(article);
    host.addEventListener("scroll", measure, { passive: true });
    return () => {
      ro.disconnect();
      host.removeEventListener("scroll", measure);
    };
  }, [html, highlightKey, reviewKey, kind]);

  // active card → scroll its highlight into view
  useEffect(() => {
    if (!activeId) return;
    const thread = measurable.find((t) => t.id === activeId);
    if (!thread?.resolvedRange) return;
    const p = pointAtRaw(pointsRef.current, thread.resolvedRange.from);
    (p?.node.parentElement ?? null)?.scrollIntoView({ block: "center", behavior: "smooth" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  const resolveSelection = useCallback((): ReadCapsule | null => {
    const host = ref.current;
    const article = articleRef.current;
    if (!host || !article) return null;
    const selection = window.getSelection();
    const text = selection?.toString() ?? "";
    if (!selection || selection.isCollapsed || text.trim().length === 0) return null;
    const domRange = selection.getRangeAt(0);
    if (!article.contains(domRange.commonAncestorContainer)) return null;
    const range = sourceRangeForSelection(pointsRef.current, domRange);
    if (!range) return null;
    const rect = domRange.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    const visibleTop = rect.top - hostRect.top; // relative to the visible host box
    const above = visibleTop >= 44;
    // the capsule is position:absolute INSIDE the scrolling host → coordinates relative to the scroll content
    const contentTop = visibleTop + host.scrollTop;
    return {
      // `panelTop` is relative to the visible pane (CmdKPanel lives outside the scroller)
      top: above ? contentTop - 34 : contentTop + rect.height + 6,
      panelTop: Math.max(8, visibleTop - 8),
      left: Math.max(8, Math.min(rect.left - hostRect.left, host.clientWidth - 270)),
      from: range.from,
      to: range.to,
    };
  }, [content]);

  const onMouseUp = (event: React.MouseEvent) => {
    if ((event.target as HTMLElement).closest?.(".ds-capsule")) return;
    const next = onStartDraft || onCmdK || onPickMark ? resolveSelection() : null;
    setCapsule(next);
  };

  const onContextMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const resolved = resolveSelection();
    if (!resolved) return;
    const from = resolved.from;
    const to = resolved.to;
    const items: FloatingMenuItem[] = [];
    if (onStartDraft) items.push({ id: "comment", label: "添加批注", run: () => onStartDraft(buildAnchor(content, from, to).anchor, { from, to, startLine: 0, endLine: 0 }) });
    if (onPickMark) items.push({ id: "mark", label: "荧光笔标记…", run: () => onPickMark({ anchor: buildAnchor(content, from, to).anchor, range: { from, to, startLine: 0, endLine: 0 } }, resolved.panelTop) });
    if (onCmdK) {
      items.push({ id: "edit", label: "改写选区 (⌘K)", run: () => onCmdK(from, to, "edit", resolved.panelTop) });
      items.push({ id: "ask", label: "针对选区提问", run: () => onCmdK(from, to, "ask", resolved.panelTop) });
    }
    items.push({ id: "copy", label: "复制", run: () => void navigator.clipboard?.writeText(content.slice(from, to)) });
    showFloatingMenu(items, event.clientX, event.clientY);
    setCapsule(null);
  };

  const onClick = (event: React.MouseEvent) => {
    if ((!onSelectThread && !onOpenMark) || !pointsRef.current.length) return;
    const target = event.target as HTMLElement;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    // character under the pointer (caretRangeFromPoint: the highlights have no DOM of their own)
    void target;
    const points = pointsRef.current;
    const doc = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
    const range = doc.caretRangeFromPoint?.(event.clientX, event.clientY);
    if (!range) return;
    const node = range.startContainer;
    const hit = points.find((p) => p.node === node && p.offset === range.startOffset) ?? points.find((p) => p.node === node);
    if (!hit) return;
    const mark = markables.find((m) => m.resolvedRange!.from <= hit.raw && hit.raw < m.resolvedRange!.to);
    if (mark && onOpenMark) {
      onOpenMark(mark.id);
      return;
    }
    const thread = measurable.find((t) => t.resolvedRange!.from <= hit.raw && hit.raw < t.resolvedRange!.to);
    if (thread) onSelectThread?.(thread.id);
  };

  if (kind === "tex") {
    return (
      <div className="ds-readonly-host ds-tex-source">
        <pre className="ds-readonly">{content}</pre>
      </div>
    );
  }
  return (
    <div className="ds-readonly-host" ref={ref} onMouseUp={onMouseUp} onContextMenu={onContextMenu} onClick={onClick} onScroll={() => setCapsule(null)} onKeyDown={() => setCapsule(null)}>
      {capsule && (
        <div className="ds-capsule ds-capsule-readonly" style={{ top: capsule.top, left: capsule.left }} role="toolbar" aria-label="选中操作">
          <button
            type="button"
            className="ds-capsule-btn ds-capsule-comment"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              const { anchor, range } = buildAnchor(content, capsule.from, capsule.to);
              onStartDraft?.(anchor, range);
              window.getSelection()?.removeAllRanges();
              setCapsule(null);
            }}
          >
            批注
          </button>
          {onPickMark && (
            <button type="button" className="ds-capsule-btn ds-capsule-mark" onMouseDown={(e) => e.preventDefault()} onClick={() => { onPickMark({ anchor: buildAnchor(content, capsule.from, capsule.to).anchor, range: { from: capsule.from, to: capsule.to, startLine: 0, endLine: 0 } }, capsule.panelTop); window.getSelection()?.removeAllRanges(); setCapsule(null); }}>
              标记
            </button>
          )}
          <button type="button" className="ds-capsule-btn ds-capsule-edit" onMouseDown={(e) => e.preventDefault()} onClick={() => { onCmdK?.(capsule.from, capsule.to, "edit", capsule.panelTop); setCapsule(null); }}>
            改写 ⌘K
          </button>
          <button type="button" className="ds-capsule-btn ds-capsule-ask" onMouseDown={(e) => e.preventDefault()} onClick={() => { onCmdK?.(capsule.from, capsule.to, "ask", capsule.panelTop); setCapsule(null); }}>
            提问
          </button>
        </div>
      )}
      <article className={["ds-readonly", review ? "ds-readonly-review" : ""].join(" ")} ref={articleRef} dangerouslySetInnerHTML={markup} />
    </div>
  );
}

/** Small read-only markdown surface (markdown-it + KaTeX) used by the Cmd+K Ask bubble. */
export function MarkdownLite({ text }: { text: string }) {
  const html = useMemo(() => md.render(text), [text]);
  return <div className="ds-readonly ds-readonly-inline" dangerouslySetInnerHTML={{ __html: html }} />;
}

export type { VisibleChar };
