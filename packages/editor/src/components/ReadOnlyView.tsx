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
import { renderMermaid, scopeMermaidSvg } from "../extensions/md-live-preview.js";
import { buildSafeImageStyle, matchHtmlImgAt, matchMarkdownImageAt } from "../image-syntax.js";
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

function pushImageToken(state: StateInline, src: string, alt: string, widthHint?: string, zoomHint?: string): void {
  const token = state.push("image", "img", 0);
  token.attrs = [
    ["src", src],
    ["alt", ""],
  ];
  const style = buildSafeImageStyle(widthHint, zoomHint);
  if (style) {
    token.attrs.push(["style", style]);
  }
  const textToken = new state.Token("text", "", 0);
  textToken.content = alt;
  token.children = [textToken];
}

// ---- Typora/Obsidian unescaped-space image: `![alt](/Users/.../Application Support/foo.png)` ----
function typoraSpaceImage(state: StateInline, silent: boolean): boolean {
  const start = state.pos;
  if (state.src.charCodeAt(start) !== 33 /* ! */ || state.src.charCodeAt(start + 1) !== 91 /* [ */) return false;
  const matched = matchMarkdownImageAt(state.src, start, state.posMax);
  if (!matched) return false;
  // Let standard CommonMark handle angle-bracketed destinations or space-free paths (which may carry titles).
  if (matched.rawDest.trim().startsWith("<") || !/\s/.test(matched.src)) return false;
  if (!silent) pushImageToken(state, matched.src, matched.alt);
  state.pos = matched.end;
  return true;
}

// ---- Safe `<img src="..." ...>` inline tag (keeps `html: false` with zero XSS surface) ----
function typoraHtmlImgInline(state: StateInline, silent: boolean): boolean {
  const start = state.pos;
  if (state.src.charCodeAt(start) !== 60 /* < */) return false;
  const matched = matchHtmlImgAt(state.src, start, state.posMax);
  if (!matched) return false;
  if (!silent) pushImageToken(state, matched.src, matched.alt, matched.widthHint, matched.zoomHint);
  state.pos = matched.end;
  return true;
}

// ---- Standalone `<img ... />` on its own line (before markdown-it turns it into escaped `html_block`) ----
function typoraHtmlImgBlock(state: StateBlock, startLine: number, _endLine: number, silent: boolean): boolean {
  const begin = state.bMarks[startLine]! + state.tShift[startLine]!;
  const end = state.eMarks[startLine]!;
  if (state.sCount[startLine]! - state.blkIndent >= 4) return false;
  const line = state.src.slice(begin, end).trim();
  if (!line.startsWith("<")) return false;
  const matched = matchHtmlImgAt(line, 0, line.length);
  if (!matched || matched.end !== line.length) return false;
  if (silent) return true;
  const open = state.push("paragraph_open", "p", 1);
  open.map = [startLine, startLine + 1];
  const inline = state.push("inline", "", 0);
  inline.content = line;
  inline.map = [startLine, startLine + 1];
  inline.children = [];
  state.push("paragraph_close", "p", -1);
  state.line = startLine + 1;
  return true;
}

md.inline.ruler.after("escape", "math_inline", mathInline);
md.inline.ruler.before("image", "typora_space_image", typoraSpaceImage);
md.inline.ruler.before("html_inline", "typora_html_img", typoraHtmlImgInline);
md.block.ruler.after("fence", "math_block", mathBlock);
md.block.ruler.before("html_block", "typora_html_img_block", typoraHtmlImgBlock);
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

const origImage = md.renderer.rules.image;
md.renderer.rules.image = (tokens, idx, options, env, self) => {
  const token = tokens[idx]!;
  const rawSrc = token.attrGet("src");
  const resolveUrl = (env as { resolveAssetUrl?: (src: string) => string | null } | undefined)?.resolveAssetUrl;
  if (typeof rawSrc === "string" && rawSrc && resolveUrl) {
    const next = resolveUrl(rawSrc);
    if (next) token.attrSet("src", next);
  }
  token.attrJoin("class", "ds-image");
  token.attrSet("loading", "lazy");
  return origImage ? origImage(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options);
};

/** Render inline markdown (math via KaTeX; mermaid fences stay as code) — for the Cmd+K Ask bubble. */
export function renderMarkdownHtml(text: string, env?: { resolveAssetUrl?: (src: string) => string | null }): string {
  return md.render(text, env ?? {});
}

// markdown-it renders strikethrough as <s>; a review deletion is a <del>
md.enable("strikethrough");
md.renderer.rules.s_open = () => "<del>";
md.renderer.rules.s_close = () => "</del>";

function renderMermaidBlocks(root: HTMLElement): () => void {
  const ac = new AbortController();
  for (const node of Array.from(root.querySelectorAll<HTMLElement>(".ds-mermaid[data-mermaid]"))) {
    const code = node.querySelector("pre")?.textContent ?? "";
    const holder = document.createElement("div");
    holder.className = "ds-mermaid-loading";
    holder.textContent = "mermaid…";
    node.appendChild(holder);
    void renderMermaid(code, ac.signal)
      .then((svg) => {
        if (ac.signal.aborted) return;
        holder.className = "ds-mermaid-svg";
        holder.innerHTML = scopeMermaidSvg(svg);
      })
      .catch((error: unknown) => {
        if (ac.signal.aborted) return;
        holder.className = "ds-mermaid-error";
        holder.textContent = `mermaid: ${error instanceof Error ? error.message : String(error)}`;
      });
  }
  return () => {
    ac.abort();
  };
}

// ---------------- DOM ↔ source mapping ----------------

export interface ReadOnlyViewProps {
  file: string;
  content: string;
  /** 批注 over a selection in the read view (same capsule as the editor); `panelTop` anchors the floating draft card. */
  onStartDraft?(anchor: TextQuoteAnchor, range: ResolvedRange, panelTop?: number): void;
  /** `panelTop` is relative to the visible host (for the panel anchor). */
  onCmdK?(from: number, to: number, mode: "edit" | "ask", panelTop: number): void;
  /** Highlight the draft range (CSS Custom Highlight API when available). */
  draftRange?: ResolvedRange | null;
  /** Threads to highlight on the preview. */
  threads?: readonly CommentThread[];
  activeId?: string | null;
  onSelectThread?(id: string, panelTop?: number): void;
  /** Highlighter marks drawn on the preview (keep = solid underline, like = highlighter, note = dotted underline). */
  marks?: readonly Mark[];
  onOpenMark?(id: string): void;
  /** User chose「标记」for a selection in the preview; `panelTop` anchors the kind picker. */
  onPickMark?(target: MarkTarget, panelTop: number): void;
  /** Reports highlight y positions (relative to the scroll content) after each layout. */
  onMeasureAnchors?(anchors: AnchorY[]): void;
  onHeight?(height: number): void;
  /** Resolve relative or local absolute image paths into browser-loadable URLs. */
  resolveAssetUrl?: (src: string) => string | null;
  /** Adaptive block-level review rendered structurally in place (zero `~~`/`++` markdown hacks). */
  review?: {
    original: string;
    candidate: string;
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

type ReviewChunk =
  | { kind: "html"; key: string; html: string }
  | { kind: "unit"; key: string; unit: ReviewUnit };

function renderInlineUnitHtml(unit: ReviewUnit, env: { resolveAssetUrl?: (src: string) => string | null }): string {
  const inner = unit.segments
    .map((s) => {
      const rendered = md.renderInline(s.text, env);
      if (s.type === "del") return `<del>${rendered}</del>`;
      if (s.type === "ins") return `<ins>${rendered}</ins>`;
      return rendered;
    })
    .join("");
  const prefix = unit.blockPrefix ?? "";
  const heading = prefix.match(/^(#{1,6})\s+/);
  if (heading) {
    const level = heading[1]!.length;
    return `<h${level}>${inner}</h${level}>`;
  }
  if (/^\s*>/.test(prefix)) {
    return `<blockquote><p>${inner}</p></blockquote>`;
  }
  if (/^\s*\d+[.)]\s+/.test(prefix)) {
    return `<ol class="ds-rcard-list"><li>${inner}</li></ol>`;
  }
  if (/^\s*[-*+]\s+/.test(prefix)) {
    return `<ul class="ds-rcard-list"><li>${inner}</li></ul>`;
  }
  return `<p>${inner}</p>`;
}

const MODE_LABEL: Record<ReviewUnit["mode"], string> = {
  inline: "局部微调",
  block: "整段改写",
  insert: "新增内容",
  delete: "删除内容",
};

function buildReviewChunks(
  review: NonNullable<ReadOnlyViewProps["review"]>,
  env: { resolveAssetUrl?: (src: string) => string | null },
): ReviewChunk[] {
  const sorted = [...review.units].sort((a, b) => a.origFrom - b.origFrom);
  const chunks: ReviewChunk[] = [];
  let pos = 0;
  let plainBuf = "";
  let htmlIdx = 0;

  const flushPlain = () => {
    if (plainBuf.trim().length > 0) {
      chunks.push({ kind: "html", key: `h-${htmlIdx++}`, html: md.render(plainBuf, env) });
    }
    plainBuf = "";
  };

  for (const u of sorted) {
    plainBuf += review.original.slice(pos, u.origFrom);
    if (review.accepted.has(u.id)) {
      plainBuf += review.candidate.slice(u.candFrom, u.candTo);
    } else if (review.rejected.has(u.id)) {
      plainBuf += review.original.slice(u.origFrom, u.origTo);
    } else {
      flushPlain();
      chunks.push({ kind: "unit", key: u.id, unit: u });
    }
    pos = u.origTo;
  }
  plainBuf += review.original.slice(pos);
  flushPlain();
  return chunks;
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
  resolveAssetUrl,
  review,
}: ReadOnlyViewProps) {
  const ref = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const [capsule, setCapsule] = useState<ReadCapsule | null>(null);
  const pointsRef = useRef<DomRawPoint[]>([]);
  const kind = fileKind(file);
  const mdEnv = useMemo(() => ({ resolveAssetUrl }), [resolveAssetUrl]);
  const html = useMemo(() => (kind === "md" && !review ? md.render(content, mdEnv) : ""), [content, kind, review, mdEnv]);
  const reviewKey = review ? `${review.units.map((u) => u.id).join(",")}|${[...review.accepted].join(",")}|${[...review.rejected].join(",")}|${review.focusId ?? ""}|${review.external}` : "";
  const reviewChunks = useMemo(() => (kind === "md" && review ? buildReviewChunks(review, mdEnv) : null), [kind, review, reviewKey, mdEnv]);
  useEffect(() => {
    if (!ref.current || kind !== "md") return;
    return renderMermaidBlocks(ref.current);
  }, [html, reviewKey, kind]);
  useEffect(() => setCapsule(null), [content, html, reviewKey]);

  const measurable = useMemo(() => threads.filter((t) => t.scope === "selection" && !t.orphaned && t.resolvedRange), [threads]);
  const markables = useMemo(() => marks.filter((m) => !m.orphaned && m.resolvedRange && m.resolvedRange.to > m.resolvedRange.from), [marks]);
  /** Identity of what is highlighted: only a real change rebuilds the DOM↔source map. */
  const highlightKey = useMemo(
    () => `${measurable.map((t) => `${t.id}:${t.resolvedRange!.from}-${t.resolvedRange!.to}:${t.status}`).join(",")}|${activeId ?? ""}|${draftRange ? `${draftRange.from}-${draftRange.to}` : ""}|${markables.map((m) => `${m.id}:${m.resolvedRange!.from}-${m.resolvedRange!.to}:${m.kind}`).join(",")}`,
    [measurable, markables, activeId, draftRange],
  );
  const measureRef = useRef({ onMeasureAnchors, onHeight });
  measureRef.current = { onMeasureAnchors, onHeight };
  const lastSentRef = useRef("");

  const markup = useMemo(() => ({ __html: html }), [html]);
  useEffect(() => {
    const article = articleRef.current;
    pointsRef.current = article && kind === "md" && !review ? buildDomSourceMap(article, content) : [];
  }, [html, content, kind, review]);

  useEffect(() => {
    if (review) return;
    const api = typeof CSS !== "undefined" ? (CSS as unknown as { highlights?: Map<string, Highlight> }) : undefined;
    const highlights = api?.highlights;
    if (highlights) {
      // `::highlight(name)` cannot be wildcarded: aggregate into FIXED names
      const groups = {
        open: [] as Range[],
        active: [] as Range[],
        resolved: [] as Range[],
        draft: [] as Range[],
        "mark-keep": [] as Range[],
        "mark-like": [] as Range[],
        "mark-note": [] as Range[],
        "mark-ai_tone": [] as Range[],
        "mark-rewrite": [] as Range[],
      };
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
    if (!article || !review?.focusId) return;
    const el = article.querySelector<HTMLElement>(`[data-review-unit="${review.focusId}"]`);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [review?.focusId, reviewKey]);

  // Measurement (resize / layout): never run per-scroll Range.getClientRects() when no
  // anchor consumer is wired, and rely on ResizeObserver + layout effects for content-relative y.
  useEffect(() => {
    const host = ref.current;
    const article = articleRef.current;
    if (!host || !article || kind !== "md") return;
    let rafId = 0;
    const measure = () => {
      rafId = 0;
      const { onMeasureAnchors, onHeight } = measureRef.current;
      if (!onMeasureAnchors && !onHeight) return;
      if (!onMeasureAnchors) {
        const key = `|${host.clientHeight}`;
        if (key === lastSentRef.current) return;
        lastSentRef.current = key;
        onHeight?.(host.clientHeight);
        return;
      }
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
      onMeasureAnchors(out);
      onHeight?.(host.clientHeight);
    };
    const scheduleMeasure = () => {
      if (rafId !== 0) return;
      if (typeof requestAnimationFrame !== "undefined") {
        rafId = requestAnimationFrame(measure);
      } else {
        measure();
      }
    };
    measure();
    const ro = new ResizeObserver(scheduleMeasure);
    ro.observe(article);
    ro.observe(host);
    return () => {
      if (rafId !== 0 && typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(rafId);
      ro.disconnect();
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
    if (onStartDraft) items.push({ id: "comment", label: "添加批注", run: () => onStartDraft(buildAnchor(content, from, to).anchor, { from, to, startLine: 0, endLine: 0 }, resolved.panelTop) });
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
    if (thread) {
      const hostRect = ref.current?.getBoundingClientRect();
      const panelTop = hostRect ? Math.max(8, event.clientY - hostRect.top - 12) : 8;
      onSelectThread?.(thread.id, panelTop);
    }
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
              onStartDraft?.(anchor, range, capsule.panelTop);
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
      {review && reviewChunks ? (
        <article className="ds-readonly ds-readonly-review" ref={articleRef}>
          {reviewChunks.map((chunk) => {
            if (chunk.kind === "html") {
              return <div key={chunk.key} className="ds-review-plain" dangerouslySetInnerHTML={{ __html: chunk.html }} />;
            }
            const u = chunk.unit;
            const focused = review.focusId === u.id;
            return (
              <section
                key={chunk.key}
                className={["ds-rcard", `ds-rcard-${u.mode}`, focused ? "ds-review-focus" : ""].filter(Boolean).join(" ")}
                data-review-unit={u.id}
                aria-label={MODE_LABEL[u.mode]}
              >
                {u.mode === "inline" ? (
                  <div
                    className="ds-rcard-pane ds-rcard-inline-pane"
                    dangerouslySetInnerHTML={{ __html: renderInlineUnitHtml(u, mdEnv) }}
                  />
                ) : (
                  <>
                    {(u.mode === "block" || u.mode === "delete") && u.origText && (
                      <div className="ds-rcard-pane ds-rcard-old">
                        <span className="ds-rcard-tag ds-rcard-tag-del">{u.mode === "delete" ? "删除" : "原文"}</span>
                        <div className="ds-rcard-md" dangerouslySetInnerHTML={{ __html: md.render(u.origText, mdEnv) }} />
                      </div>
                    )}
                    {(u.mode === "block" || u.mode === "insert") && u.candText && (
                      <div className="ds-rcard-pane ds-rcard-new">
                        <span className="ds-rcard-tag ds-rcard-tag-ins">{u.mode === "insert" ? "新增" : "新版"}</span>
                        <div className="ds-rcard-md" dangerouslySetInnerHTML={{ __html: md.render(u.candText, mdEnv) }} />
                      </div>
                    )}
                  </>
                )}
                <div className="ds-rcard-bar" role="group" aria-label="修改决定">
                  <span className="ds-rcard-kind">{MODE_LABEL[u.mode]}</span>
                  <span className="ds-spacer" />
                  <span className="ds-chunk-pill">
                    <button
                      type="button"
                      className="ds-chunk-btn ds-chunk-accept"
                      title="接受这处修改"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => review.onDecide(u.id, "accepted")}
                    >
                      ✓ 接受
                    </button>
                    <button
                      type="button"
                      className="ds-chunk-btn ds-chunk-reject"
                      title="放弃这处修改并保留原文"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => review.onDecide(u.id, "rejected")}
                    >
                      ✕ 放弃
                    </button>
                  </span>
                </div>
              </section>
            );
          })}
        </article>
      ) : (
        <article className="ds-readonly" ref={articleRef} dangerouslySetInnerHTML={markup} />
      )}
    </div>
  );
}

/** Small read-only markdown surface (markdown-it + KaTeX) used by the Cmd+K Ask bubble. */
export function MarkdownLite({ text }: { text: string }) {
  const html = useMemo(() => md.render(text), [text]);
  return <div className="ds-readonly ds-readonly-inline" dangerouslySetInnerHTML={{ __html: html }} />;
}

export type { VisibleChar };
