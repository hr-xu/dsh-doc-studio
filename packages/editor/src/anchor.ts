/**
 * Text-quote anchoring in the raw text layer (browser side), aligned with
 * `packages/core/src/comments/anchor.ts` (FuzzyAnchorEngine):
 *  L1 — `prefix + exact + suffix` exact (nearest to the hint when repeated);
 *  L2 — `approx-string-match` (Myers bit-parallel) on `exact` with 18% error
 *       tolerance, ranked by context-window similarity and hint distance;
 *  L3 — undefined ⇒ caller marks the thread `orphaned` (never deleted).
 */
import search from "approx-string-match";
import type { ResolvedRange, TextQuoteAnchor } from "./types.js";

/** Context characters captured on each side of a selection. */
export const ANCHOR_CONTEXT = 48;
/** Relative edit-distance tolerance for L2 (same as core). */
export const FUZZY_TOLERANCE = 0.18;
/** Shorter fragments are too noisy for fuzzy matching. */
export const FUZZY_MIN_LENGTH = 12;

export function lineAt(doc: string, pos: number): number {
  let line = 1;
  for (let i = 0; i < pos && i < doc.length; i++) if (doc.charCodeAt(i) === 10) line++;
  return line;
}

/** Character offset of the start of a 1-based line. */
export function lineStart(doc: string, line: number): number {
  let current = 1;
  for (let i = 0; i < doc.length; i++) {
    if (current === line) return i;
    if (doc.charCodeAt(i) === 10) current++;
  }
  return doc.length;
}

/** Capture a TextQuoteAnchor plus the resolved range for `from..to` in `doc`. */
export function buildAnchor(doc: string, from: number, to: number): { anchor: TextQuoteAnchor; range: ResolvedRange } {
  const exact = doc.slice(from, to);
  const prefix = doc.slice(Math.max(0, from - ANCHOR_CONTEXT), from);
  const suffix = doc.slice(to, Math.min(doc.length, to + ANCHOR_CONTEXT));
  return {
    anchor: {
      exact,
      prefix,
      suffix,
      hintStartOffset: from,
      hintStartLine: lineAt(doc, from),
      hintEndLine: lineAt(doc, Math.max(from, to - 1)),
    },
    range: { from, to, startLine: lineAt(doc, from), endLine: lineAt(doc, Math.max(from, to - 1)) },
  };
}

function allOccurrences(haystack: string, needle: string, limit = 500): number[] {
  const out: number[] = [];
  if (needle.length === 0) return out;
  let index = haystack.indexOf(needle);
  while (index !== -1 && out.length < limit) {
    out.push(index);
    index = haystack.indexOf(needle, index + 1);
  }
  return out;
}

/** Pick the occurrence whose *selection* start (candidate + offset) is nearest the hint. */
function nearest(candidates: number[], hint: number | undefined, docLength: number, offset = 0): number | undefined {
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];
  const target = hint ?? docLength / 2;
  return candidates.reduce((best, cur) => (Math.abs(cur + offset - target) < Math.abs(best + offset - target) ? cur : best));
}

/** Bigram Jaccard similarity of two short context strings. */
function contextSimilarity(a: string, b: string): number {
  if (a.length === 0 && b.length === 0) return 1;
  const grams = (s: string) => {
    const out = new Set<string>();
    for (let i = 0; i + 1 < s.length; i++) out.add(s.slice(i, i + 2));
    return out;
  };
  const ga = grams(a);
  const gb = grams(b);
  if (ga.size === 0 || gb.size === 0) return 0;
  let common = 0;
  for (const g of ga) if (gb.has(g)) common++;
  return common / (ga.size + gb.size - common);
}

/** L2: approximate match of `exact` inside `doc`, ranked by errors + context + hint. */
export function fuzzyResolve(doc: string, anchor: TextQuoteAnchor): ResolvedRange | undefined {
  const { exact } = anchor;
  if (exact.length < FUZZY_MIN_LENGTH) return undefined;
  const maxErrors = Math.max(1, Math.floor(exact.length * FUZZY_TOLERANCE));
  const candidates = search(doc, exact, maxErrors);
  if (candidates.length === 0) return undefined;
  const windowAt = (start: number, end: number) => ({
    prefix: doc.slice(Math.max(0, start - anchor.prefix.length), start),
    suffix: doc.slice(end, Math.min(doc.length, end + anchor.suffix.length)),
  });
  const scored = candidates.map((m) => {
    const ctx = windowAt(m.start, m.end);
    const sim = (contextSimilarity(ctx.prefix, anchor.prefix) + contextSimilarity(ctx.suffix, anchor.suffix)) / 2;
    const hint = anchor.hintStartOffset ?? (anchor.hintStartLine !== undefined ? lineStart(doc, anchor.hintStartLine) : undefined);
    const distance = hint === undefined ? 0 : Math.abs(m.start - hint) / Math.max(1, doc.length);
    const lineDistance = anchor.hintStartLine === undefined ? 0 : Math.abs(lineAt(doc, m.start) - anchor.hintStartLine) / 50;
    return { m, score: sim * 2 - (m.errors / maxErrors) * 0.5 - distance - lineDistance };
  });
  scored.sort((a, b) => b.score - a.score);
  const best = scored[0]!;
  // Accept only with usable evidence: a context window that still resembles the original,
  // or a location close to the recorded hint.
  const ctx = windowAt(best.m.start, best.m.end);
  const sim = (contextSimilarity(ctx.prefix, anchor.prefix) + contextSimilarity(ctx.suffix, anchor.suffix)) / 2;
  const nearHint = anchor.hintStartLine !== undefined && Math.abs(lineAt(doc, best.m.start) - anchor.hintStartLine) <= 3;
  if (sim < 0.35 && !nearHint) return undefined;
  return { from: best.m.start, to: best.m.end, startLine: lineAt(doc, best.m.start), endLine: lineAt(doc, Math.max(best.m.start, best.m.end - 1)) };
}

/**
 * Resolve an anchor against `doc` (L1 exact → L2 fuzzy → L3 orphan).
 */
export function resolveAnchor(doc: string, anchor: TextQuoteAnchor): ResolvedRange | undefined {
  if (anchor.exact.length === 0) {
    // Insertion-point anchor: locate the seam between `prefix` and `suffix`, falling back to either side or hint line.
    if (anchor.prefix.length > 0 && anchor.suffix.length > 0) {
      const seam = nearest(allOccurrences(doc, `${anchor.prefix}${anchor.suffix}`), anchor.hintStartOffset, doc.length, anchor.prefix.length);
      if (seam !== undefined) {
        const pos = seam + anchor.prefix.length;
        const line = lineAt(doc, pos);
        return { from: pos, to: pos, startLine: line, endLine: line };
      }
    }
    if (anchor.prefix.length > 0) {
      const pHit = nearest(allOccurrences(doc, anchor.prefix), anchor.hintStartOffset, doc.length, anchor.prefix.length);
      if (pHit !== undefined) {
        const pos = pHit + anchor.prefix.length;
        const line = lineAt(doc, pos);
        return { from: pos, to: pos, startLine: line, endLine: line };
      }
    }
    if (anchor.suffix.length > 0) {
      const sHit = nearest(allOccurrences(doc, anchor.suffix), anchor.hintStartOffset, doc.length);
      if (sHit !== undefined) {
        const line = lineAt(doc, sHit);
        return { from: sHit, to: sHit, startLine: line, endLine: line };
      }
    }
    if (anchor.hintStartLine !== undefined) {
      const pos = lineStart(doc, anchor.hintStartLine);
      const line = lineAt(doc, pos);
      return { from: pos, to: pos, startLine: line, endLine: line };
    }
    return undefined;
  }
  const full = `${anchor.prefix}${anchor.exact}${anchor.suffix}`;
  let start = nearest(allOccurrences(doc, full), anchor.hintStartOffset, doc.length, anchor.prefix.length);
  let offset = anchor.prefix.length;
  if (start === undefined && (anchor.prefix || anchor.suffix)) {
    start = nearest(allOccurrences(doc, `${anchor.exact}${anchor.suffix}`), anchor.hintStartOffset, doc.length);
    offset = 0;
  }
  if (start === undefined) start = nearest(allOccurrences(doc, anchor.exact), anchor.hintStartOffset, doc.length);
  if (start === undefined) return fuzzyResolve(doc, anchor);
  const from = start + offset;
  const to = from + anchor.exact.length;
  return { from, to, startLine: lineAt(doc, from), endLine: lineAt(doc, Math.max(from, to - 1)) };
}

/**
 * Resolve every thread against `doc`, reusing the previous resolution when the
 * anchor text is still exactly where it was (cheap path for unrelated edits).
 */
export function resolveThreads(
  doc: string,
  threads: readonly { anchor?: TextQuoteAnchor; resolvedRange?: ResolvedRange }[],
): { index: number; range: ResolvedRange }[] {
  const out: { index: number; range: ResolvedRange }[] = [];
  threads.forEach((thread, index) => {
    if (!thread.anchor) return;
    const previous = thread.resolvedRange;
    if (
      previous &&
      thread.anchor.exact.length > 0 &&
      previous.to <= doc.length &&
      doc.slice(previous.from, previous.to) === thread.anchor.exact
    ) {
      out.push({ index, range: previous });
      return;
    }
    const range = resolveAnchor(doc, thread.anchor);
    if (range) out.push({ index, range });
  });
  return out;
}

/** Only an unambiguous exact match can become an active highlighter mark. */
export function resolveMark(doc: string, anchor: TextQuoteAnchor) {
  const range = resolveAnchor(doc, anchor);
  if (!range) return { orphaned: true };
  const unique = (text: string) => {
    const first = doc.indexOf(text);
    return first >= 0 && doc.indexOf(text, first + 1) < 0;
  };
  if (doc.slice(range.from, range.to) === anchor.exact &&
      (unique(anchor.exact) || unique(anchor.prefix + anchor.exact + anchor.suffix))) {
    return { orphaned: false, resolvedRange: range };
  }
  return { orphaned: true, candidate: { quote: doc.slice(range.from, range.to), range } };
}
