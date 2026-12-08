/**
 * Markdown source ↔ rendered-text mapping (used by the Read view).
 *
 * markdown-it renders `**bold**`, `` `code` ``, link shells and table pipes
 * away, so a selection in the preview is *not* a substring of the source.
 * `visibleMap` rebuilds, for a run of source lines, the sequence of visible
 * characters with their raw source offsets (markdown control characters
 * stripped). `resolveRenderedSelectionToSource` then maps a plain-text
 * selection back to exact raw offsets; `rawToVisible` maps raw offsets to
 * visible indices so comment highlights can be wrapped around the DOM.
 *
 * Whitespace is ignored on both sides (soft line breaks render as spaces).
 */
export interface VisibleChar {
  ch: string;
  raw: number;
  /** End of a multi-character source escape or entity. */
  rawEnd?: number;
}

const SEPARATOR_CELL = /^\s*:?-{3,}:?\s*$/;

function isAlnum(ch: string | undefined): boolean {
  return ch !== undefined && /[0-9A-Za-z\u00c0-\uffff]/.test(ch);
}

/** Is line `text` a GFM table separator row (`|---|:---:|`)? */
export function isTableSeparator(text: string): boolean {
  const t = text.trim();
  if (!t.includes("-")) return false;
  return t.replace(/^\||\|$/g, "").split("|").every((c) => SEPARATOR_CELL.test(c));
}

/**
 * Visible characters of ONE markdown line with their raw offsets (offsets are relative to `base`).
 * Inline math emits nothing (KaTeX DOM is not walked either, so both sides stay aligned).
 */
export function visibleCharsOfLine(text: string, base: number): VisibleChar[] {
  const out: VisibleChar[] = [];
  let i = 0;
  const n = text.length;
  // leading block marker: heading / quote / list bullet / ordered item
  const lead = /^(?:\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d{1,9}[.)]\s+))?/.exec(text);
  if (lead) i = lead[0].length;
  // task list checkbox
  const task = /^\s*\[[ xX]\]\s+/.exec(text.slice(i));
  if (task) i += task[0].length;
  while (i < n) {
    const ch = text[i]!;
    // table pipe separators
    if (ch === "|") {
      i += 1;
      continue;
    }
    // backslash escape
    if (ch === "\\" && i + 1 < n && /[\\`*_{}\[\]()#+\-.!>|~]/.test(text[i + 1]!)) {
      out.push({ ch: text[i + 1]!, raw: base + i, rawEnd: base + i + 2 });
      i += 2;
      continue;
    }
    // code span: a run of backticks up to the same run
    if (ch === "`") {
      let run = 1;
      while (text[i + run] === "`") run++;
      const close = text.indexOf("`".repeat(run), i + run);
      if (close !== -1) {
        for (let k = i + run; k < close; k++) out.push({ ch: text[k]!, raw: base + k });
        i = close + run;
      } else i += run;
      continue;
    }
    // image ![alt](url) → alt
    if (ch === "!" && text[i + 1] === "[") {
      const close = text.indexOf("](", i + 2);
      if (close !== -1) {
        const end = text.indexOf(")", close + 2);
        if (end !== -1) {
          for (let k = i + 2; k < close; k++) out.push({ ch: text[k]!, raw: base + k });
          i = end + 1;
          continue;
        }
      }
    }
    // link [text](url) / [text][ref] / footnote [^1]
    if (ch === "[") {
      if (text[i + 1] === "^") {
        const close = text.indexOf("]", i);
        if (close !== -1) {
          i = close + 1;
          continue;
        }
      }
      const close = text.indexOf("](", i);
      if (close !== -1) {
        const end = matchingParen(text, close + 1);
        if (end !== -1) {
          for (let k = i + 1; k < close; k++) out.push({ ch: text[k]!, raw: base + k });
          i = end + 1;
          continue;
        }
      }
      const ref = /^\[([^\]]*)\]\[([^\]]*)\]/.exec(text.slice(i));
      if (ref) {
        for (let k = i + 1; k < i + 1 + ref[1]!.length; k++) out.push({ ch: text[k]!, raw: base + k });
        i += ref[0].length;
        continue;
      }
      // plain `[` stays visible
      out.push({ ch, raw: base + i });
      i += 1;
      continue;
    }
    // emphasis / strikethrough markers
    if (ch === "*" || ch === "~") {
      i += 1;
      continue;
    }
    if (ch === "_") {
      const prev = text[i - 1];
      const next = text[i + 1];
      // intraword underscores (snake_case) stay visible; emphasis delimiters are stripped
      if (isAlnum(prev) && isAlnum(next)) out.push({ ch, raw: base + i });
      i += 1;
      continue;
    }
    // inline math $...$ (not a currency like $5) → KaTeX renders it; skip
    if (ch === "$" && !/\s/.test(text[i + 1] ?? "") && text[i + 1] !== undefined) {
      const close = findInlineMathClose(text, i + 1);
      if (close !== -1) {
        i = close + 1;
        continue;
      }
    }
    // html entity → one visible char (approximation: map to the entity start)
    if (ch === "&") {
      const ent = /^&[a-zA-Z#0-9]+;/.exec(text.slice(i));
      if (ent) {
        const decoded = decodeEntity(ent[0]);
        for (let k = 0; k < decoded.length; k++) out.push({ ch: decoded[k]!, raw: base + i, rawEnd: base + i + ent[0].length });
        i += ent[0].length;
        continue;
      }
    }
    out.push({ ch, raw: base + i });
    i += 1;
  }
  return out;
}

function matchingParen(text: string, open: number): number {
  let depth = 0;
  for (let k = open; k < text.length; k++) {
    if (text[k] === "(") depth++;
    else if (text[k] === ")") {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

function findInlineMathClose(text: string, from: number): number {
  for (let k = from; k < text.length; k++) {
    if (text[k] === "\\") {
      k++;
      continue;
    }
    if (text[k] === "$" && !/\s/.test(text[k - 1] ?? "")) {
      const nxt = text[k + 1];
      if (!(nxt !== undefined && /\d/.test(nxt))) return k;
    }
  }
  return -1;
}

function decodeEntity(ent: string): string {
  const named: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&nbsp;": " ", "&#39;": "'" };
  if (named[ent]) return named[ent];
  const num = /^&#(\d+);?$/.exec(ent) ?? /^&#x([0-9a-f]+);?$/i.exec(ent);
  if (num) return String.fromCodePoint(parseInt(num[1]!, num[0][2] === "x" || num[0][2] === "X" ? 16 : 10));
  return ent;
}

/** Raw line starts (offsets) of `doc` (index i → start offset of 0-based line i, plus doc.length at the end). */
export function lineStartsOf(doc: string): number[] {
  const out = [0];
  for (let i = 0; i < doc.length; i++) if (doc.charCodeAt(i) === 10) out.push(i + 1);
  out.push(doc.length + 1);
  return out;
}

/** Visible character map for source lines `[lineStart, lineEnd)` (0-based, end exclusive; undefined → whole doc). */
export function visibleMap(doc: string, lineStart?: number, lineEnd?: number, starts = lineStartsOf(doc)): VisibleChar[] {
  const lineCount = starts.length - 1;
  const from = Math.max(0, Math.min(lineStart ?? 0, lineCount));
  const to = Math.min(lineCount, lineEnd ?? lineCount);
  const out: VisibleChar[] = [];
  for (let l = from; l < to; l++) {
    const base = starts[l]!;
    const text = doc.slice(base, starts[l + 1]! - 1);
    // fenced code block lines: the fence markers are not rendered; content is verbatim
    const fence = /^\s*(`{3,}|~{3,})/.exec(text);
    if (fence) continue;
    if (isTableSeparator(text)) continue;
    out.push(...visibleCharsOfLine(text, base));
  }
  return out;
}

const isWs = (ch: string | undefined) => ch === undefined || /\s/.test(ch);

/** Whitespace-insensitive locate: `needle` inside `hay` (both stripped of whitespace). Returns haystack index or -1. */
function findIgnoringWhitespace(hay: VisibleChar[], needle: VisibleChar[]): number {
  if (needle.length === 0 || hay.length === 0) return -1;
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let k = 0; k < needle.length; k++) {
      if (hay[i + k]!.ch !== needle[k]!.ch) continue outer;
    }
    return i;
  }
  return -1;
}

export interface RawRange {
  from: number;
  to: number;
}

/**
 * Map a plain-text selection made in the rendered preview back to raw source
 * offsets. `lineStart`/`lineEnd` come from the `data-source-lines` attribute
 * of the block the selection starts/ends in (0-based source lines).
 */
export function resolveRenderedSelectionToSource(doc: string, lineStart: number | undefined, lineEnd: number | undefined, selectedText: string): RawRange | null {
  const sel = [...selectedText].filter((c) => !isWs(c));
  if (sel.length === 0) return null;
  const hay = visibleMap(doc, lineStart, lineEnd);
  const stripped = hay.filter((c) => !isWs(c.ch));
  // exact (whitespace-insensitive) match
  let at = findIgnoringWhitespace(stripped, sel.map((ch) => ({ ch, raw: 0 })));
  if (at === -1 && sel.length > 4) {
    // long selections may straddle an unwrapped element: try a prefix/suffix match
    const head = sel.slice(0, Math.min(24, sel.length));
    at = findIgnoringWhitespace(stripped, head.map((ch) => ({ ch, raw: 0 })));
    if (at === -1) return null;
    // extend over the rest by matching the tail
    const tail = sel.slice(-Math.min(24, sel.length));
    const tailAt = findIgnoringWhitespace(stripped.slice(at), tail.map((ch) => ({ ch, raw: 0 })));
    if (tailAt === -1) return null;
    const from = stripped[at]!.raw;
    const last = stripped[at + tailAt + tail.length - 1];
    return { from, to: last ? last.raw + 1 : from };
  }
  if (at === -1) return null;
  const first = stripped[at]!;
  const last = stripped[at + sel.length - 1]!;
  // expand to include raw whitespace right before/after when the selection touched them
  return { from: first.raw, to: last.raw + 1 };
}

/** Visible index (into `visibleMap(doc)`) of a raw offset, or the nearest following one. */
export function rawToVisibleIndex(map: VisibleChar[], raw: number): number {
  let lo = 0;
  let hi = map.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (map[mid]!.raw < raw) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
