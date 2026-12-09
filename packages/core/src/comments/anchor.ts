/**
 * FuzzyAnchorEngine: re-resolves TextQuoteAnchors against the current raw text with a
 * three-level fallback (exact → approximate → orphan). Pure string math, shared by the
 * Host, the stdio MCP and the editor.
 */
import search from "approx-string-match";
import { type TextQuoteAnchor, CommentThreadSchema, type CommentThread } from "./schema.js";

export const ANCHOR_CONTEXT = 48;
/** Approximate-match tolerance: 18% of the quote length, at least one edit. */
export const FUZZY_ERROR_RATE = 0.18;

export type AnchorQuality = "exact" | "fuzzy" | "none";

export interface AnchorResolution {
  from: number;
  to: number;
  /** 1-based inclusive line span. */
  startLine: number;
  endLine: number;
  quality: AnchorQuality;
  orphaned: boolean;
  /** 0..1 confidence (1 = unambiguous exact hit). */
  score: number;
}

/** Start offset of every line (index 0 is always 0). */
export function lineStartOffsets(text: string): number[] {
  const offsets = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) offsets.push(i + 1);
  }
  return offsets;
}

/** 1-based line number containing `offset`. */
export function lineOf(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** 1-based line of the last character inside [from, to). */
export function endLineOf(starts: readonly number[], from: number, to: number): number {
  return lineOf(starts, Math.max(from, to - 1));
}

/** All start offsets of `needle` in `text` (capped to stay bounded). */
export function findAll(text: string, needle: string, cap = 10000): number[] {
  const hits: number[] = [];
  if (needle.length === 0) return hits;
  let at = text.indexOf(needle);
  while (at !== -1 && hits.length < cap) {
    hits.push(at);
    at = text.indexOf(needle, at + 1);
  }
  return hits;
}

/**
 * Build a canonical anchor for the selection [from, to) of `docText`.
 * `prefix`/`suffix` carry up to `context` characters on each side (trimmed at line breaks
 * so they stay single-line and readable).
 */
export function createTextQuoteAnchor(docText: string, from: number, to: number, context = ANCHOR_CONTEXT): TextQuoteAnchor {
  const safeFrom = Math.max(0, Math.min(from, docText.length));
  const safeTo = Math.max(safeFrom, Math.min(to, docText.length));
  const starts = lineStartOffsets(docText);
  const prefix = clipContext(docText.slice(Math.max(0, safeFrom - context), safeFrom));
  const suffix = clipContext(docText.slice(safeTo, Math.min(docText.length, safeTo + context)));
  return {
    exact: docText.slice(safeFrom, safeTo),
    prefix,
    suffix,
    hintStartOffset: safeFrom,
    hintStartLine: lineOf(starts, safeFrom),
    hintEndLine: endLineOf(starts, safeFrom, safeTo),
  };
}

/** Trim context to the text after the last / before the first line break. */
function clipContext(context: string): string {
  const trimmed = context.replace(/\s*\n[\s\S]*$/, "");
  const cut = trimmed.lastIndexOf("\n");
  return cut === -1 ? trimmed : trimmed.slice(cut + 1);
}

/**
 * Build an anchor for a verbatim `quote` already present in `docText`.
 * With several occurrences the one nearest `hintLine` (1-based) wins; without a hint the first wins.
 * @returns undefined when the quote is not found verbatim.
 */
export function anchorFromQuote(
  docText: string,
  quote: string,
  hintLine?: number,
  context = ANCHOR_CONTEXT,
): TextQuoteAnchor | undefined {
  const hits = findAll(docText, quote);
  if (hits.length === 0) return undefined;
  const starts = lineStartOffsets(docText);
  let pick = hits[0]!;
  if (hintLine !== undefined && hits.length > 1) {
    let best = Infinity;
    for (const hit of hits) {
      const distance = Math.abs(lineOf(starts, hit) - hintLine);
      if (distance < best) {
        best = distance;
        pick = hit;
      }
    }
  }
  return createTextQuoteAnchor(docText, pick, pick + quote.length, context);
}

/** Fraction of equal characters between an expected context window and the actual one (right-aligned for prefixes). */
function windowSimilarity(expected: string, actual: string, align: "left" | "right"): number {
  if (expected.length === 0) return 0.5;
  const n = Math.min(expected.length, actual.length);
  let same = 0;
  for (let i = 0; i < n; i++) {
    const e = align === "right" ? expected[expected.length - 1 - i] : expected[i];
    const a = align === "right" ? actual[actual.length - 1 - i] : actual[i];
    if (e === a) same++;
  }
  return same / expected.length;
}

/** Rank exact hits by proximity to the recorded hints; first hit wins without hints. */
function pickExact(text: string, hits: readonly number[], anchor: TextQuoteAnchor): number {
  if (hits.length === 1) return hits[0]!;
  if (anchor.hintStartOffset === undefined && anchor.hintStartLine === undefined) return hits[0]!;
  const starts = lineStartOffsets(text);
  let best = hits[0]!;
  let bestDistance = Infinity;
  for (const hit of hits) {
    const offsetDistance = anchor.hintStartOffset === undefined ? 0 : Math.abs(hit - anchor.hintStartOffset);
    const lineDistance = anchor.hintStartLine === undefined ? 0 : Math.abs(lineOf(starts, hit) - anchor.hintStartLine);
    const distance = offsetDistance + lineDistance * 4;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = hit;
    }
  }
  return best;
}

export class FuzzyAnchorEngine {
  /**
   * Resolve one anchor against `docText`.
   * L1: `prefix + exact + suffix`, then bare `exact`; L2: approximate match scored by
   * surrounding context and hint distance; L3: orphan at the hinted line.
   */
  resolve(anchor: TextQuoteAnchor | undefined, docText: string): AnchorResolution {
    const starts = lineStartOffsets(docText);
    if (anchor === undefined) return this.wholeDoc(docText, starts);
    const exact = anchor.exact;
    if (exact.length === 0) {
      // Insertion-point anchor: locate the seam between `prefix` and `suffix` (fallback to either side or hint line).
      if (anchor.prefix.length > 0 && anchor.suffix.length > 0) {
        const seamHits = findAll(docText, anchor.prefix + anchor.suffix);
        if (seamHits.length > 0) {
          const pos = pickExact(docText, seamHits, anchor) + anchor.prefix.length;
          return this.hit(docText, starts, pos, pos, "exact", seamHits.length === 1 ? 1 : 0.9);
        }
      }
      if (anchor.prefix.length > 0) {
        const pHits = findAll(docText, anchor.prefix);
        if (pHits.length > 0) {
          const pos = pickExact(docText, pHits, anchor) + anchor.prefix.length;
          return this.hit(docText, starts, pos, pos, "exact", 0.85);
        }
      }
      if (anchor.suffix.length > 0) {
        const sHits = findAll(docText, anchor.suffix);
        if (sHits.length > 0) {
          const pos = pickExact(docText, sHits, anchor);
          return this.hit(docText, starts, pos, pos, "exact", 0.85);
        }
      }
      if (anchor.hintStartLine !== undefined) {
        const lineIdx = Math.max(0, Math.min(starts.length - 1, anchor.hintStartLine - 1));
        const pos = starts[lineIdx] ?? 0;
        return this.hit(docText, starts, pos, pos, "fuzzy", 0.5);
      }
      return this.wholeDoc(docText, starts);
    }

    // L1 — exact
    if (anchor.prefix.length > 0 || anchor.suffix.length > 0) {
      const hits = findAll(docText, anchor.prefix + exact + anchor.suffix);
      if (hits.length > 0) {
        const from = pickExact(docText, hits, anchor) + anchor.prefix.length;
        return this.hit(docText, starts, from, from + exact.length, "exact", hits.length === 1 ? 1 : 0.9);
      }
    }
    const exactHits = findAll(docText, exact);
    if (exactHits.length > 0) {
      const from = pickExact(docText, exactHits, anchor);
      return this.hit(docText, starts, from, from + exact.length, "exact", exactHits.length === 1 ? 0.95 : 0.85);
    }

    // L2 — approximate (bit-parallel Myers), rescored by context + hint proximity
    const maxErrors = Math.max(1, Math.floor(exact.length * FUZZY_ERROR_RATE));
    let best: AnchorResolution | undefined;
    for (const match of search(docText, exact, maxErrors)) {
      // Trim newline characters the matcher may absorb at either edge so the hit stays on its line.
      let from = match.start;
      let to = match.end;
      while (from < to && docText[from] === "\n") from++;
      while (to > from && docText[to - 1] === "\n") to--;
      if (to - from < exact.length * 0.5) continue;
      const prefixSim = anchor.prefix ? windowSimilarity(anchor.prefix, docText.slice(Math.max(0, from - anchor.prefix.length), from), "right") : 0.5;
      const suffixSim = anchor.suffix ? windowSimilarity(anchor.suffix, docText.slice(to, Math.min(docText.length, to + anchor.suffix.length)), "left") : 0.5;
      const line = lineOf(starts, from);
      const hintLine = anchor.hintStartLine;
      const lineScore = hintLine === undefined ? 0.5 : 1 - Math.min(Math.abs(line - hintLine), 50) / 50;
      const errorPenalty = 1 - match.errors / (exact.length + 1);
      const score = prefixSim * 0.3 + suffixSim * 0.3 + lineScore * 0.25 + errorPenalty * 0.15;
      if (best === undefined || score > best.score) {
        best = this.hit(docText, starts, from, to, "fuzzy", score);
      }
    }
    if (best !== undefined) return best;

    // L3 — orphan: keep the thread, park it at the hinted line (or the document top)
    const line = Math.min(Math.max(anchor.hintStartLine ?? 1, 1), starts.length);
    const from = starts[line - 1] ?? 0;
    return { from, to: from, startLine: line, endLine: line, quality: "none", orphaned: true, score: 0 };
  }

  /** Apply a resolution to a thread (persisted `resolvedRange` + runtime `orphaned`). */
  resolveThread(thread: CommentThread, docText: string): CommentThread {
    const resolution = this.resolve(thread.anchor, docText);
    return CommentThreadSchema.parse({
      ...thread,
      orphaned: resolution.orphaned,
      resolvedRange: { from: resolution.from, to: resolution.to, startLine: resolution.startLine, endLine: resolution.endLine },
    });
  }

  private wholeDoc(text: string, starts: readonly number[]): AnchorResolution {
    return { from: 0, to: text.length, startLine: 1, endLine: Math.max(1, starts.length), quality: "exact", orphaned: false, score: 1 };
  }

  private hit(text: string, starts: readonly number[], from: number, to: number, quality: AnchorQuality, score: number): AnchorResolution {
    return { from, to, startLine: lineOf(starts, from), endLine: endLineOf(starts, from, to), quality, orphaned: false, score };
  }
}

/** `±contextLines` lines around a resolved range, for agent-facing output. */
export function contextLines(docText: string, range: { startLine: number; endLine: number }, contextLines = 2): string {
  const lines = docText.split("\n");
  const from = Math.max(1, range.startLine - contextLines);
  const to = Math.min(lines.length, range.endLine + contextLines);
  return lines.slice(from - 1, to).join("\n");
}
