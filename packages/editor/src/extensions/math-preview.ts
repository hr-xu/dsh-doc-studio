/**
 * Shared KaTeX preview — the ONE math widget used by both `.md` live preview and
 * `.tex` mode (same spans, same anti-swallow rules, same rendering).
 *
 * Anti-swallow rules (docs/architecture.md §4.2):
 *  - inline math (`$…$`, `\(…\)`) never crosses a line break, so a stray `$`
 *    can never eat the rest of the document;
 *  - block math (`$$…$$`, `\[…\]`, math environments) aborts at a blank line
 *    unless the closer is on the very next line, and is capped at
 *    MAX_BLOCK_LINES lines;
 *  - nothing is rendered inside fenced code, verbatim environments or
 *    LaTeX comment lines.
 */
import { Decoration, type DecorationSet, EditorView, ViewPlugin, WidgetType, type ViewUpdate } from "@codemirror/view";
import { RangeSetBuilder, StateEffect, StateField, type ChangeDesc, type EditorState, type Extension, type Text } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import katex from "katex";
import { katexHtmlCache, macroSignature, shortHashKey, widgetMetricsCache } from "../render-cache.js";

export interface MathSpan {
  from: number;
  to: number;
  tex: string;
  display: boolean;
  env?: string;
}

const MAX_BLOCK_LINES = 200;
export const MATH_ENVS = [
  "equation", "equation*", "align", "align*", "alignat", "alignat*", "gather", "gather*", "flalign", "flalign*",
  "multline", "multline*", "displaymath", "math", "eqnarray", "eqnarray*", "IEEEeqnarray", "IEEEeqnarray*",
];
const VERBATIM_ENVS = ["verbatim", "verbatim*", "lstlisting", "minted", "Verbatim", "comment", "filecontents"];

/** Find index of the first unescaped `%` comment marker in a LaTeX line, or -1. */
function findTexCommentStart(line: string): number {
  for (let i = 0; i < line.length; i++) {
    if (line.charCodeAt(i) === 92 /* \ */) {
      i++;
      continue;
    }
    if (line.charCodeAt(i) === 37 /* % */) return i;
  }
  return -1;
}

export function lineStartAt(text: string, pos: number): number {
  const i = text.lastIndexOf("\n", pos - 1);
  return i === -1 ? 0 : i + 1;
}
export function lineEndAt(text: string, pos: number): number {
  const i = text.indexOf("\n", pos);
  return i === -1 ? text.length : i;
}

/** Ranges that must not be scanned: fenced code (md) and verbatim environments / comment lines (tex). */
export function excludedRanges(doc: string, from: number, to: number, kind: "md" | "tex"): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let offset = from;
  let fence: string | null = null;
  let fenceStart = 0;
  let verbEnv: string | null = null;
  let verbStart = 0;
  while (offset < to) {
    const end = Math.min(lineEndAt(doc, offset), to);
    const line = doc.slice(offset, end);
    if (kind === "md") {
      const m = /^\s*(`{3,}|~{3,})/.exec(line);
      if (m && (fence === null || m[1]![0] === fence[0])) {
        const marker = m[1]!;
        if (fence === null) {
          fence = marker;
          fenceStart = offset;
        } else if (marker.length >= fence.length) {
          out.push([fenceStart, end]);
          fence = null;
        }
        offset = end + 1;
        continue;
      }
      if (fence !== null) {
        offset = end + 1;
        continue;
      }
    } else {
      if (verbEnv !== null) {
        if (line.includes(`\\end{${verbEnv}}`)) {
          out.push([verbStart, end]);
          verbEnv = null;
        }
        offset = end + 1;
        continue;
      }
      const commentIdx = findTexCommentStart(line);
      const codePart = commentIdx === -1 ? line : line.slice(0, commentIdx);
      if (commentIdx !== -1) {
        out.push([offset + commentIdx, end]);
      }
      if (codePart.trim().length === 0) {
        offset = end + 1;
        continue;
      }
      const b = /\\begin\{([^}]*)\}/.exec(codePart);
      if (b && VERBATIM_ENVS.includes(b[1]!)) {
        const closeTok = `\\end{${b[1]!}}`;
        const closeIdx = codePart.indexOf(closeTok, b.index + b[0].length);
        if (closeIdx !== -1) {
          out.push([offset + b.index, offset + closeIdx + closeTok.length]);
        } else {
          verbEnv = b[1]!;
          verbStart = offset;
        }
      }
    }
    offset = end + 1;
  }
  if (fence !== null) out.push([fenceStart, to]);
  if (verbEnv !== null) out.push([verbStart, to]);
  return normalizeRanges(out);
}

/** Sort ranges by start offset and merge overlapping/adjacent intervals so cursor & binary search are exact. */
function normalizeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  if (ranges.length <= 1) return ranges;
  let sorted = true;
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i]![0] < ranges[i - 1]![1]) {
      sorted = false;
      break;
    }
  }
  if (sorted) return ranges;
  const copy = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [copy[0]!];
  for (let i = 1; i < copy.length; i++) {
    const [a, b] = copy[i]!;
    const last = merged[merged.length - 1]!;
    if (a <= last[1]) {
      if (b > last[1]) last[1] = b;
    } else {
      merged.push([a, b]);
    }
  }
  return merged;
}

/** Binary search on sorted excluded ranges: returns the range end if `pos` is inside, else -1. */
function excludedEndAt(ranges: Array<[number, number]>, pos: number): number {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [a, b] = ranges[mid]!;
    if (pos < a) hi = mid - 1;
    else if (pos >= b) lo = mid + 1;
    else return b;
  }
  return -1;
}

/**
 * Find the closer of a block span starting at `from`. Walks line by line and
 * aborts (−1) when a blank line is followed by a line that does not carry the
 * closer, or when the span exceeds MAX_BLOCK_LINES lines.
 */
function findBlockClose(doc: string, from: number, closer: string, limit: number): number {
  let i = from;
  let lines = 0;
  let prevBlank = false;
  while (i < limit && i < doc.length) {
    const lineEnd = lineEndAt(doc, i);
    const at = doc.indexOf(closer, i);
    if (at !== -1 && at + closer.length <= lineEnd) return at;
    if (prevBlank) return -1;
    // The first iteration is a partial line (text after the opener); only full lines count as "blank".
    if (lines > 0) prevBlank = doc.slice(i, lineEnd).trim().length === 0;
    i = lineEnd + 1;
    if (++lines > MAX_BLOCK_LINES) return -1;
  }
  return -1;
}

/**
 * Extract fenced/inline code exclusion ranges inside `[from, to]` from Lezer's incremental
 * Markdown syntax tree, shifted relative to `from`. Stays exact even when a closing fence
 * enters `view.visibleRanges` after its opening fence scrolled off-screen or was replaced by
 * a block widget (such as a Mermaid diagram).
 */
export function mdSyntaxExcludedRanges(state: EditorState, from: number, to: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  syntaxTree(state).iterate({
    from,
    to,
    enter(node) {
      const name = node.type.name;
      if (name === "FencedCode" || name === "CodeBlock" || name === "InlineCode") {
        const a = Math.max(from, node.from) - from;
        const b = Math.min(to, node.to) - from;
        if (b > a) out.push([a, b]);
        return false;
      }
      return true;
    },
  });
  return out;
}

/** Scan `doc[from..to]` (expanded to line boundaries) for math spans. */
export function scanMath(
  doc: string,
  from: number,
  to: number,
  kind: "md" | "tex",
  precomputedExcluded?: Array<[number, number]>,
): MathSpan[] {
  const start = lineStartAt(doc, from);
  const end = Math.min(lineEndAt(doc, to), doc.length);
  const excluded = precomputedExcluded ? normalizeRanges(precomputedExcluded) : excludedRanges(doc, start, end, kind);
  const spans: MathSpan[] = [];
  let i = start;
  let exIdx = 0;
  while (i < end) {
    // Advance monotonic cursor over sorted excluded ranges (amortized O(1)); skip entire range in one jump.
    while (exIdx < excluded.length && excluded[exIdx]![1] <= i) exIdx++;
    if (exIdx < excluded.length && i >= excluded[exIdx]![0]) {
      i = excluded[exIdx]![1];
      continue;
    }
    const ch = doc.charCodeAt(i);
    if (ch === 92 /* \ */) {
      const next = doc[i + 1];
      if (next === "(") {
        const lineEnd = Math.min(lineEndAt(doc, i), end);
        const close = doc.indexOf("\\)", i + 2);
        if (close !== -1 && close < lineEnd && close > i + 2) {
          spans.push({ from: i, to: close + 2, tex: doc.slice(i + 2, close), display: false });
          i = close + 2;
          continue;
        }
      } else if (next === "[") {
        const close = findBlockClose(doc, i + 2, "\\]", end);
        if (close !== -1) {
          const s = lineStartAt(doc, i);
          const e = Math.min(lineEndAt(doc, close + 2), end);
          spans.push({ from: s, to: e, tex: doc.slice(i + 2, close), display: true });
          i = e;
          continue;
        }
      } else {
        const m = /^\\begin\{([^}]*)\}/.exec(doc.slice(i, i + 48));
        if (m && MATH_ENVS.includes(m[1]!)) {
          const env = m[1]!;
          const closeToken = `\\end{${env}}`;
          const close = findBlockClose(doc, i + m[0].length, closeToken, end);
          if (close !== -1) {
            const s = lineStartAt(doc, i);
            const e = Math.min(lineEndAt(doc, close + closeToken.length), end);
            spans.push({ from: s, to: e, tex: envTex(env, doc.slice(i + m[0].length, close)), display: true, env });
            i = e;
            continue;
          }
        }
      }
      i += 2;
      continue;
    }
    if (ch === 36 /* $ */) {
      if (doc.charCodeAt(i + 1) === 36) {
        const close = findBlockClose(doc, i + 2, "$$", end);
        if (close !== -1) {
          const s = lineStartAt(doc, i);
          const e = Math.min(lineEndAt(doc, close + 2), end);
          spans.push({ from: s, to: e, tex: doc.slice(i + 2, close), display: true });
          i = e;
          continue;
        }
        i += 2;
        continue;
      }
      const after = doc[i + 1];
      if (after === undefined || after === "\n") {
        i++;
        continue;
      }
      // In Markdown, require non-whitespace after `$` so prose currency ("$ 5") is never treated as math.
      // In LaTeX (`.tex`), unescaped `$` is always math (`\$` is literal dollar), so `$ x + y $` is valid!
      if (kind === "md" && /\s/.test(after)) {
        i++;
        continue;
      }
      const lineEnd = Math.min(lineEndAt(doc, i), end);
      let j = i + 1;
      let close = -1;
      while (j < lineEnd) {
        if (excludedEndAt(excluded, j) !== -1) break;
        if (doc.charCodeAt(j) === 92) {
          j += 2;
          continue;
        }
        if (doc.charCodeAt(j) === 36) {
          if (kind === "tex") {
            close = j;
            break;
          }
          const prev = doc[j - 1]!;
          const nxt = doc[j + 1];
          // closer: not preceded by whitespace, not followed by a digit ("$5 and $6")
          if (!/\s/.test(prev) && !(nxt !== undefined && /\d/.test(nxt))) {
            close = j;
            break;
          }
        }
        j++;
      }
      if (close !== -1) {
        spans.push({ from: i, to: close + 1, tex: doc.slice(i + 1, close), display: false });
        i = close + 1;
        continue;
      }
      i++;
      continue;
    }
    i++;
  }
  return spans.filter((span) => span.from < end && span.to > start && span.tex.trim().length > 0);
}

/** TeX for an environment body: drop labels/tags; align-like bodies render inside `aligned`. */
export function envTex(env: string, body: string): string {
  let cleaned = body
    .replace(/\\label\{[^}]*\}/g, "")
    .replace(/\\(?:nonumber|notag)\b/g, "")
    .replace(/\\intertext\{([^}]*)\}/g, "\\text{$1} \\\\");
  if (/^(?:alignat|IEEEeqnarray)/.test(env)) {
    cleaned = cleaned.replace(/^\s*\{[^}]*\}/, "");
  }
  if (/^(align|alignat|flalign|eqnarray|gather|aligned|multline|IEEEeqnarray)/.test(env)) {
    return `\\begin{aligned}\n${cleaned}\n\\end{aligned}`;
  }
  return cleaned;
}

const DEFAULT_KATEX_MACROS: Record<string, string> = {
  "\\bm": "\\boldsymbol{#1}",
  "\\mathbbm": "\\mathbb{#1}",
  "\\argmin": "\\operatorname*{arg\\,min}",
  "\\argmax": "\\operatorname*{arg\\,max}",
};

/** Read the body inside balanced `{...}` starting at `openIdx`, up to `maxLen` chars, or null. */
function readBalancedBrace(text: string, openIdx: number, maxLen = 160): { body: string; end: number } | null {
  if (text.charCodeAt(openIdx) !== 123 /* { */) return null;
  let depth = 0;
  const limit = Math.min(text.length, openIdx + maxLen + 2);
  for (let i = openIdx; i < limit; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 92 /* \ */) {
      i++;
      continue;
    }
    if (ch === 10 /* \n */) return null;
    if (ch === 123 /* { */) depth++;
    else if (ch === 125 /* } */) {
      depth--;
      if (depth === 0) return { body: text.slice(openIdx + 1, i), end: i + 1 };
    }
  }
  return null;
}

/** Extract simple 0-arg / 1-arg LaTeX macros from the current `.tex` document for KaTeX preview. */
export function extractTexMacros(doc: string): Record<string, string> {
  const macros: Record<string, string> = { ...DEFAULT_KATEX_MACROS };
  const cmdRe = /\\(?:re)?newcommand\*?\{(\\[a-zA-Z]+)\}(?:\[(\d)\])?\s*\{/g;
  let m: RegExpExecArray | null;
  let count = 0;
  while ((m = cmdRe.exec(doc)) !== null && count < 80) {
    const name = m[1]!;
    const argc = m[2] ? Number(m[2]) : 0;
    const parsed = readBalancedBrace(doc, m.index + m[0].length - 1, 160);
    if (parsed && argc <= 1 && parsed.body.length > 0 && !parsed.body.includes(name)) {
      macros[name] = parsed.body;
      count++;
    }
  }
  const opRe = /\\DeclareMathOperator(\*?)\{(\\[a-zA-Z]+)\}\s*\{/g;
  while ((m = opRe.exec(doc)) !== null && count < 100) {
    const parsed = readBalancedBrace(doc, m.index + m[0].length - 1, 100);
    if (parsed && parsed.body.length > 0) {
      macros[m[2]!] = `\\operatorname${m[1] ?? ""}{${parsed.body}}`;
      count++;
    }
  }
  return macros;
}

/**
 * Shared per-immutable-doc viewport math scan cache: `md-live-preview` and `math-preview`
 * share the exact same `scanMath` result for identical `(doc, tree, kind, from, to)` slices
 * instead of scanning every visible line twice.
 */
const sharedViewportMathCache = new WeakMap<Text, Map<string, { tree: unknown; spans: MathSpan[] }>>();

export function getSharedViewportMath(
  state: EditorState,
  from: number,
  to: number,
  kind: "md" | "tex",
): MathSpan[] {
  const doc = state.doc;
  const tree = kind === "md" ? syntaxTree(state) : null;
  const key = `${kind}:${from}:${to}`;
  let byRange = sharedViewportMathCache.get(doc);
  if (byRange) {
    const cached = byRange.get(key);
    if (cached && cached.tree === tree) return cached.spans;
  } else {
    byRange = new Map();
    sharedViewportMathCache.set(doc, byRange);
  }
  const slice = doc.sliceString(from, to);
  let spans: MathSpan[];
  if (!slice.includes("$") && (kind !== "tex" || (!slice.includes("\\(") && !slice.includes("\\[") && !slice.includes("\\begin{")))) {
    spans = [];
  } else {
    const excluded = kind === "md" ? mdSyntaxExcludedRanges(state, from, to) : undefined;
    spans = scanMath(slice, 0, slice.length, kind, excluded);
  }
  if (byRange.size >= 64) {
    const oldest = byRange.keys().next().value;
    if (oldest !== undefined) byRange.delete(oldest);
  }
  byRange.set(key, { tree, spans });
  return spans;
}

export function renderKatex(tex: string, display: boolean, macros?: Record<string, string>): string {
  const cacheKey = `${display ? "D" : "I"}\x00${macroSignature(macros)}\x00${tex}`;
  const cached = katexHtmlCache.get(cacheKey);
  if (cached !== undefined) return cached;
  let html: string;
  try {
    html = katex.renderToString(tex, {
      displayMode: display,
      throwOnError: false,
      strict: "ignore",
      output: "html",
      macros: macros ? { ...DEFAULT_KATEX_MACROS, ...macros } : { ...DEFAULT_KATEX_MACROS },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    html = `<span class="ds-math-error" title="${message.replace(/"/g, "&quot;")}">${escapeHtml(tex)}</span>`;
  }
  katexHtmlCache.set(cacheKey, html, html.length * 2 + cacheKey.length * 2);
  return html;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export class MathWidget extends WidgetType {
  private readonly metricsKey: string;
  constructor(
    readonly tex: string,
    readonly display: boolean,
    readonly macros?: Record<string, string>,
  ) {
    super();
    this.metricsKey = display ? shortHashKey("math", `${macroSignature(macros)}\x00${tex}`) : "";
  }
  override eq(other: MathWidget): boolean {
    return other.tex === this.tex && other.display === this.display && other.macros === this.macros;
  }
  override get estimatedHeight(): number {
    if (!this.display) return -1;
    const saved = widgetMetricsCache.get(this.metricsKey);
    if (saved && saved.height > 0) return saved.height;
    const lineCount = this.tex.split("\n").length;
    return Math.max(42, Math.min(260, lineCount * 24 + 24));
  }
  override toDOM(): HTMLElement {
    const node = document.createElement(this.display ? "div" : "span");
    node.className = this.display ? "ds-math ds-math-display" : "ds-math ds-math-inline";
    node.dataset.tex = this.tex;
    node.innerHTML = renderKatex(this.tex, this.display, this.macros);
    if (this.display && typeof requestAnimationFrame !== "undefined") {
      const key = this.metricsKey;
      requestAnimationFrame(() => {
        const h = node.getBoundingClientRect().height;
        if (h > 8) widgetMetricsCache.set(key, { height: Math.round(h) }, 128);
      });
    }
    return node;
  }
  override ignoreEvent(event: Event): boolean {
    return event.type !== "mousedown";
  }
}

const TEX_DISPLAY_ENV_RE =
  /\\begin\{(?:equation|align|alignat|gather|flalign|multline|displaymath|math|eqnarray|IEEEeqnarray)\*?\}/;
const TEX_MACRO_TOUCH_RE = /\\(?:re)?newcommand|\\DeclareMathOperator/;
const MD_DISPLAY_TRIGGER_RE = /\$\$|```|~~~/;
const TEX_DISPLAY_TRIGGER_RE = /\$\$|\\\[|\\\]|\\begin\{|\\end\{|%/;

/** Check quickly whether a document could contain any display-math delimiters without materializing `doc.toString()`. */
function mayContainDisplayMath(doc: Text, kind: "md" | "tex"): boolean {
  const iter = doc.iter();
  let tail = "";
  while (!iter.done) {
    const chunk = tail + iter.value;
    if (chunk.includes("$$")) return true;
    if (kind === "tex" && (chunk.includes("\\[") || TEX_DISPLAY_ENV_RE.test(chunk))) return true;
    tail = chunk.slice(-32);
    iter.next();
  }
  return false;
}

/** True when any changed line (before or after the transaction) matches `re`. */
function changedLinesMatch(oldDoc: Text, newDoc: Text, changes: ChangeDesc, re: RegExp): boolean {
  let matched = false;
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (matched) return;
    const oldStart = oldDoc.lineAt(Math.min(fromA, oldDoc.length)).from;
    const oldEnd = oldDoc.lineAt(Math.min(toA, oldDoc.length)).to;
    if (re.test(oldDoc.sliceString(oldStart, oldEnd))) {
      matched = true;
      return;
    }
    const newStart = newDoc.lineAt(Math.min(fromB, newDoc.length)).from;
    const newEnd = newDoc.lineAt(Math.min(toB, newDoc.length)).to;
    if (re.test(newDoc.sliceString(newStart, newEnd))) {
      matched = true;
    }
  });
  return matched;
}

/** True when any changed range overlaps an existing display-math decoration. */
function changesTouchDecorations(decos: DecorationSet, changes: ChangeDesc): boolean {
  if (decos.size === 0) return false;
  let hit = false;
  changes.iterChangedRanges((fromA, toA) => {
    if (hit) return;
    decos.between(Math.max(0, fromA - 1), toA + 1, () => {
      hit = true;
      return false;
    });
  });
  return hit;
}

/**
 * Block (display) math decorations across the document (`StateField` only, since
 * CodeMirror requires block widgets to come from a `StateField`).
 */
export function buildDisplayMathDecorations(
  state: EditorState,
  kind: "md" | "tex",
  cachedMacros?: Record<string, string>,
): { decos: DecorationSet; hasUnfolded: boolean; macros?: Record<string, string> } {
  const doc = state.doc;
  if (!mayContainDisplayMath(doc, kind)) return { decos: Decoration.none, hasUnfolded: false, macros: cachedMacros };
  const sel = state.selection.main;
  const builder = new RangeSetBuilder<Decoration>();
  const text = doc.toString();
  const macros = kind === "tex" ? (cachedMacros ?? extractTexMacros(text)) : undefined;
  let hasUnfolded = false;
  for (const span of scanMath(text, 0, doc.length, kind)) {
    if (!span.display) continue;
    const touches = sel.from <= span.to && sel.to >= span.from;
    const multiLine = doc.lineAt(span.from).from !== doc.lineAt(Math.max(span.from, span.to - 1)).from;
    const cursorInside = touches || (multiLine && sel.from >= span.from - 1 && sel.from <= span.to + 1);
    if (cursorInside) {
      hasUnfolded = true;
      continue;
    }
    const widget = new MathWidget(span.tex, true, macros);
    builder.add(span.from, span.to, Decoration.replace({ widget, block: true }));
  }
  return { decos: builder.finish(), hasUnfolded, macros };
}

/**
 * Inline math decorations restricted to the given visible ranges (`ViewPlugin`),
 * keeping per-keystroke cost O(visible lines) instead of O(entire document).
 */
export function buildInlineMathDecorations(
  state: EditorState,
  kind: "md" | "tex",
  ranges: ReadonlyArray<{ from: number; to: number }>,
  macros?: Record<string, string>,
): DecorationSet {
  const doc = state.doc;
  const sel = state.selection.main;
  const builder = new RangeSetBuilder<Decoration>();
  for (const range of ranges) {
    const startLine = doc.lineAt(Math.max(0, range.from));
    const endLine = doc.lineAt(Math.min(doc.length, range.to));
    const from = startLine.from;
    const to = endLine.to;
    if (to <= from) continue;
    for (const span of getSharedViewportMath(state, from, to, kind)) {
      if (span.display) continue;
      const absFrom = from + span.from;
      const absTo = from + span.to;
      if (sel.from <= absTo && sel.to >= absFrom) continue;
      const widget = new MathWidget(span.tex, false, macros);
      builder.add(absFrom, absTo, Decoration.replace({ widget, inclusive: true }));
    }
  }
  return builder.finish();
}

/**
 * Full-document math decorations (both display and inline); kept as a pure helper
 * for tests and callers inspecting a standalone `EditorState`.
 */
export function buildMathDecorations(state: EditorState, kind: "md" | "tex"): DecorationSet {
  const doc = state.doc;
  const sel = state.selection.main;
  const builder = new RangeSetBuilder<Decoration>();
  const text = doc.toString();
  for (const span of scanMath(text, 0, doc.length, kind)) {
    const touches = sel.from <= span.to && sel.to >= span.from;
    const multiLine = doc.lineAt(span.from).from !== doc.lineAt(Math.max(span.from, span.to - 1)).from;
    const cursorInside = touches || (multiLine && sel.from >= span.from - 1 && sel.from <= span.to + 1);
    if (cursorInside) continue;
    const widget = new MathWidget(span.tex, span.display);
    const deco = span.display ? Decoration.replace({ widget, block: true }) : Decoration.replace({ widget, inclusive: true });
    builder.add(span.from, span.to, deco);
  }
  return builder.finish();
}

export interface MathPreviewOptions {
  kind: "md" | "tex";
}

function selectionTouchesAny(decos: DecorationSet, from: number, to: number): boolean {
  let hit = false;
  decos.between(Math.max(0, from - 1), to + 1, () => {
    hit = true;
    return false;
  });
  return hit;
}

/**
 * Split math preview:
 *  - Display (block) math uses a StateField with fast O(1) bailout when no display math exists
 *    or a selection move does not enter/leave any display block;
 *  - Inline math uses a ViewPlugin restricted to `view.visibleRanges` for O(viewport) typing.
 */
const flushMathComposeEffect = StateEffect.define<null>();

export function mathPreview(options: MathPreviewOptions): Extension {
  const kind = options.kind;
  const triggerRe = kind === "tex" ? TEX_DISPLAY_TRIGGER_RE : MD_DISPLAY_TRIGGER_RE;
  const displayField = StateField.define<{ decos: DecorationSet; hasUnfolded: boolean; macros?: Record<string, string>; composeDirty: boolean }>({
    create: (state) => {
      const macros = kind === "tex" ? extractTexMacros(state.doc.toString()) : undefined;
      return { ...buildDisplayMathDecorations(state, kind, macros), composeDirty: false };
    },
    update(value, tr) {
      const flushCompose = tr.effects.some((e) => e.is(flushMathComposeEffect));
      if (flushCompose) {
        const macros = kind === "tex" ? extractTexMacros(tr.state.doc.toString()) : undefined;
        return { ...buildDisplayMathDecorations(tr.state, kind, macros), composeDirty: false };
      }
      if (tr.docChanged) {
        // `isUserEvent("input.type.compose")` matches both `input.type.compose` and `input.type.compose.start`.
        const isCompose = tr.isUserEvent("input.type.compose");
        if (isCompose) {
          return {
            decos: value.decos.map(tr.changes),
            hasUnfolded: value.hasUnfolded,
            macros: value.macros,
            composeDirty: true,
          };
        }
        // If previous edits were deferred during IME composition, force a full rebuild now so
        // macro definitions and display delimiters are guaranteed 100% consistent.
        if (value.composeDirty) {
          const macros = kind === "tex" ? extractTexMacros(tr.state.doc.toString()) : undefined;
          return { ...buildDisplayMathDecorations(tr.state, kind, macros), composeDirty: false };
        }
        const macrosChanged =
          kind === "tex" && changedLinesMatch(tr.startState.doc, tr.state.doc, tr.changes, TEX_MACRO_TOUCH_RE);
        const nextMacros = macrosChanged ? extractTexMacros(tr.state.doc.toString()) : value.macros;
        // Fast path: plain prose edits that do not touch display-math delimiters, existing display
        // widgets, or macro definitions map positions in O(changed).
        if (
          !macrosChanged &&
          !value.hasUnfolded &&
          !changesTouchDecorations(value.decos, tr.changes) &&
          !changedLinesMatch(tr.startState.doc, tr.state.doc, tr.changes, triggerRe)
        ) {
          const mapped = value.decos.map(tr.changes);
          const sel = tr.state.selection.main;
          if (!selectionTouchesAny(mapped, sel.from, sel.to)) {
            return { decos: mapped, hasUnfolded: value.hasUnfolded, macros: nextMacros, composeDirty: false };
          }
        }
        return { ...buildDisplayMathDecorations(tr.state, kind, nextMacros), composeDirty: false };
      }
      if (tr.selection) {
        if (value.composeDirty) {
          const macros = kind === "tex" ? extractTexMacros(tr.state.doc.toString()) : undefined;
          return { ...buildDisplayMathDecorations(tr.state, kind, macros), composeDirty: false };
        }
        if (!value.hasUnfolded && value.decos.size === 0) return value;
        const sel = tr.state.selection.main;
        if (!value.hasUnfolded && !selectionTouchesAny(value.decos, sel.from, sel.to)) return value;
        return { ...buildDisplayMathDecorations(tr.state, kind, value.macros), composeDirty: false };
      }
      return value;
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.decos),
  });
  const rangeKeyOf = (ranges: ReadonlyArray<{ from: number; to: number }>) =>
    ranges.map((r) => `${r.from}:${r.to}`).join(",");
  const inlinePlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private wasComposing = false;
      private flushScheduled = false;
      private lastRangeKey: string;
      constructor(view: EditorView) {
        const macros = view.state.field(displayField).macros;
        this.lastRangeKey = rangeKeyOf(view.visibleRanges);
        this.decorations = buildInlineMathDecorations(view.state, kind, view.visibleRanges, macros);
      }
      update(update: ViewUpdate) {
        const composing = update.view.composing;
        if (composing) {
          this.wasComposing = true;
          if (update.docChanged) this.decorations = this.decorations.map(update.changes);
          return;
        }
        const compositionEnded = this.wasComposing;
        this.wasComposing = false;
        const field = update.state.field(displayField);
        if (compositionEnded && field.composeDirty && !this.flushScheduled) {
          this.flushScheduled = true;
          const view = update.view;
          queueMicrotask(() => {
            this.flushScheduled = false;
            if (!view.composing && view.state.field(displayField, false)?.composeDirty) {
              view.dispatch({ effects: flushMathComposeEffect.of(null) });
            }
          });
        }
        const prevMacros = update.startState.field(displayField).macros;
        const nextMacros = field.macros;
        const nextRangeKey = rangeKeyOf(update.view.visibleRanges);
        const visibleRangesMoved = nextRangeKey !== this.lastRangeKey;
        // Short-circuit `geometryChanged` (e.g. image load or widget height settlement) when
        // neither the text, macros, selection, syntax tree, nor visible ranges actually changed.
        if (
          compositionEnded ||
          prevMacros !== nextMacros ||
          update.docChanged ||
          update.selectionSet ||
          update.viewportChanged ||
          visibleRangesMoved ||
          syntaxTree(update.startState) !== syntaxTree(update.state)
        ) {
          this.lastRangeKey = nextRangeKey;
          this.decorations = buildInlineMathDecorations(update.state, kind, update.view.visibleRanges, nextMacros);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
  return [displayField, inlinePlugin];
}
