/**
 * Two-stage adaptive block-level review model for Markdown prose.
 *
 * Stage 1 (Structural alignment):
 *   Splits `original` and `candidate` into natural Markdown blocks (headings,
 *   paragraphs, list items, fenced code, display math, tables, blockquotes) and
 *   aligns blocks first — never pulling accidental single-character matches
 *   across unrelated paragraphs. Within a multi-block changed hunk, a Dice
 *   bigram DP pairs modified paragraphs 1-to-1 while grouping unmatched runs.
 *
 * Stage 2 (Adaptive granularity):
 *   For a 1-to-1 modified prose block, runs atom-level diff, coalesces tiny
 *   accidental `same` islands (1–3 chars sandwiched between edits), and checks
 *   change density + inline Markdown boundary safety:
 *     - light edit → `"inline"` mode (clean word-level `<del>` / `<ins>`)
 *     - heavy rewrite / fragmented edit / code / math / table → `"block"` mode
 *       (top-to-bottom 原文 vs 新版 comparison)
 *
 * `applyReview` writes back only the accepted units onto `original` byte-for-byte.
 */
import { diff } from "@codemirror/merge";

export type SegmentType = "same" | "del" | "ins";

export interface Segment {
  type: SegmentType;
  text: string;
}

export type ReviewUnitMode = "inline" | "block" | "insert" | "delete";

export type BlockKind = "heading" | "paragraph" | "list" | "code" | "math" | "table" | "quote" | "hr" | "blank";

export interface DocBlock {
  from: number;
  contentTo: number;
  to: number;
  content: string;
  kind: BlockKind;
}

export interface ReviewUnit {
  /** Stable id within one review (`r1`, `r2`…). */
  id: string;
  /** Original text range (character offsets in the original). */
  origFrom: number;
  origTo: number;
  /** Candidate text range. */
  candFrom: number;
  candTo: number;
  /** Trimmed block text for display (old version). */
  origText: string;
  /** Trimmed block text for display (new version). */
  candText: string;
  /** Display mode chosen adaptively from structure and change density. */
  mode: ReviewUnitMode;
  /** Optional shared block prefix stripped before computing inline `segments` (e.g. `## `, `- `, `> `). */
  blockPrefix?: string;
  /** Human-readable hint: brief summary of the change. */
  summary: string;
  segments: Segment[];
  /** Whole original lines [fromLine, toLine) covered by the unit (0-based). */
  origLines: [number, number];
  candLines: [number, number];
}

/** Atoms are never split by a diff: math, links, numbers/percentages/dates, Latin words, CJK chars. */
const ATOM = /\$[^$\n]*\$|\[\[[^\]]*\]\([^)]*\)|\[[^\]\n]*\]\([^)\n]*\)|[\d.,%:/\-–]+|[A-Za-z0-9_]+|\s+|[\u4e00-\u9fff]|[^\s]/gu;

export function atoms(text: string): string[] {
  return text.match(ATOM) ?? [];
}

function lineStarts(text: string): number[] {
  const out = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) out.push(i + 1);
  out.push(text.length);
  return out;
}

function lineOf(starts: number[], pos: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// ---------------- Stage 1: Natural Markdown block splitter ----------------

interface RawLine {
  from: number;
  contentTo: number; // excludes \r?\n
  to: number;        // includes \n
  text: string;      // without trailing \r?\n
}

function scanLines(text: string): RawLine[] {
  const lines: RawLine[] = [];
  let i = 0;
  while (i < text.length) {
    const nl = text.indexOf("\n", i);
    const to = nl === -1 ? text.length : nl + 1;
    let contentTo = nl === -1 ? text.length : nl;
    if (contentTo > i && text.charCodeAt(contentTo - 1) === 13) contentTo--;
    lines.push({ from: i, contentTo, to, text: text.slice(i, contentTo) });
    i = to;
  }
  return lines;
}

const RE_HEADING = /^#{1,6}(?:\s|$)/;
const RE_HR = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const RE_FENCE = /^\s*(`{3,}|~{3,})/;
const RE_LIST_START = /^\s*(?:[-*+]|\d+[.)])\s+/;
const RE_QUOTE = /^\s*>/;
const RE_TABLE = /^\s*\|/;

/**
 * Partition `text` into contiguous natural Markdown blocks covering `[0, text.length]`
 * with zero gaps (`blocks[i].to === blocks[i + 1].from`). Trailing blank lines after
 * a block belong to its `[contentTo, to)` separator range.
 */
export function splitBlocks(text: string): DocBlock[] {
  if (text.length === 0) return [];
  const lines = scanLines(text);
  const blocks: DocBlock[] = [];
  let i = 0;

  // Leading blank lines at top of document
  if (lines[0] && lines[0].text.trim().length === 0) {
    const from = lines[0].from;
    while (i < lines.length && lines[i]!.text.trim().length === 0) i++;
    const to = lines[i - 1]!.to;
    blocks.push({ from, contentTo: from, to, content: "", kind: "blank" });
  }

  while (i < lines.length) {
    const startLine = lines[i]!;
    const from = startLine.from;
    const trimmed = startLine.text.trim();
    let kind: BlockKind = "paragraph";
    let endIdx = i;

    const fenceMatch = startLine.text.match(RE_FENCE);
    if (fenceMatch) {
      kind = "code";
      const markerChar = fenceMatch[1]![0]!;
      const markerLen = fenceMatch[1]!.length;
      const closeRe = new RegExp(`^\\s*${markerChar === "~" ? "~" : "`"}{${markerLen},}\\s*$`);
      endIdx = i;
      for (let j = i + 1; j < lines.length; j++) {
        endIdx = j;
        if (closeRe.test(lines[j]!.text)) break;
      }
    } else if (trimmed.startsWith("$$")) {
      kind = "math";
      const closeOnFirst = trimmed.length > 2 && trimmed.endsWith("$$");
      endIdx = i;
      if (!closeOnFirst) {
        for (let j = i + 1; j < lines.length; j++) {
          endIdx = j;
          if (lines[j]!.text.includes("$$")) break;
        }
      }
    } else if (RE_HEADING.test(startLine.text)) {
      kind = "heading";
      endIdx = i;
    } else if (RE_HR.test(startLine.text)) {
      kind = "hr";
      endIdx = i;
    } else if (RE_TABLE.test(startLine.text)) {
      kind = "table";
      endIdx = i;
      while (endIdx + 1 < lines.length && RE_TABLE.test(lines[endIdx + 1]!.text)) endIdx++;
    } else if (RE_QUOTE.test(startLine.text)) {
      kind = "quote";
      endIdx = i;
      while (endIdx + 1 < lines.length && RE_QUOTE.test(lines[endIdx + 1]!.text)) endIdx++;
    } else if (RE_LIST_START.test(startLine.text)) {
      kind = "list";
      endIdx = i;
      // Keep indented continuation lines of this list item together; split at next list item or blank line.
      while (endIdx + 1 < lines.length) {
        const next = lines[endIdx + 1]!;
        if (next.text.trim().length === 0) break;
        if (
          RE_LIST_START.test(next.text)
          || RE_HEADING.test(next.text)
          || RE_FENCE.test(next.text)
          || RE_HR.test(next.text)
          || RE_QUOTE.test(next.text)
          || RE_TABLE.test(next.text)
          || next.text.trim().startsWith("$$")
        ) {
          break;
        }
        endIdx++;
      }
    } else {
      kind = "paragraph";
      endIdx = i;
      while (endIdx + 1 < lines.length) {
        const next = lines[endIdx + 1]!;
        if (next.text.trim().length === 0) break;
        if (
          RE_HEADING.test(next.text)
          || RE_FENCE.test(next.text)
          || RE_HR.test(next.text)
          || RE_LIST_START.test(next.text)
          || RE_QUOTE.test(next.text)
          || RE_TABLE.test(next.text)
          || next.text.trim().startsWith("$$")
        ) {
          break;
        }
        endIdx++;
      }
    }

    const contentTo = lines[endIdx]!.contentTo;
    let sepEnd = endIdx;
    while (sepEnd + 1 < lines.length && lines[sepEnd + 1]!.text.trim().length === 0) sepEnd++;
    const to = lines[sepEnd]!.to;
    blocks.push({ from, contentTo, to, content: text.slice(from, contentTo), kind });
    i = sepEnd + 1;
  }

  return blocks;
}

// ---------------- Atom-level diff + noise cleanup ----------------

/**
 * Word-level diff between two strings AT the atom level: every distinct atom is
 * encoded as one unique BMP code point, so the character differ sees whole atoms
 * and can never split `75%` or `10.31–11.11`.
 */
export function wordSegments(original: string, candidate: string): Segment[] {
  if (original === candidate) return original ? [{ type: "same", text: original }] : [];
  const a = atoms(original);
  const b = atoms(candidate);
  const ids = new Map<string, number>();
  const encode = (tokens: string[]) =>
    tokens
      .map((token) => {
        let id = ids.get(token);
        if (id === undefined) {
          id = ids.size;
          ids.set(token, id);
        }
        return String.fromCharCode(id < 0xd800 ? id : id + 0x800);
      })
      .join("");
  const left = encode(a);
  const right = encode(b);
  if (ids.size > 0xf800) return [{ type: "del", text: original }, { type: "ins", text: candidate }];
  const changes = diff(left, right, { scanLimit: 4000 });
  const out: Segment[] = [];
  let ai = 0;
  const push = (type: SegmentType, text: string) => {
    if (!text) return;
    const last = out.at(-1);
    if (last && last.type === type) last.text += text;
    else out.push({ type, text });
  };
  for (const c of changes) {
    const aStart = Math.min(a.length, c.fromA);
    const aEnd = Math.min(a.length, c.toA);
    const bStart = Math.min(b.length, c.fromB);
    const bEnd = Math.min(b.length, c.toB);
    if (aStart > ai) push("same", a.slice(ai, aStart).join(""));
    if (aEnd > aStart) push("del", a.slice(aStart, aEnd).join(""));
    if (bEnd > bStart) push("ins", b.slice(bStart, bEnd).join(""));
    ai = aEnd;
  }
  if (ai < a.length) push("same", a.slice(ai).join(""));
  // Preserve the first occurrence when an insertion repeats the preceding statistic.
  for (let i = 1; i + 1 < out.length; i++) {
    const before = out[i - 1]!, added = out[i]!, after = out[i + 1]!;
    if (before.type !== "same" || added.type !== "ins" || after.type !== "same") continue;
    const parts = atoms(added.text), tail = atoms(after.text);
    let offset = 0;
    for (let j = 0; j < Math.min(parts.length, tail.length) && parts[j] === tail[j]; j++) offset += parts[j]!.length;
    const repeated = added.text.slice(0, offset);
    before.text += repeated;
    added.text = added.text.slice(offset) + repeated;
    after.text = after.text.slice(offset);
  }
  return out.filter((segment) => segment.text.length > 0);
}

/** Merge consecutive non-`same` segments into canonical `[del?, ins?]` order. */
function normalizeClusters(segments: Segment[]): Segment[] {
  const out: Segment[] = [];
  let i = 0;
  while (i < segments.length) {
    const cur = segments[i]!;
    if (cur.type === "same") {
      if (cur.text) {
        const last = out.at(-1);
        if (last && last.type === "same") last.text += cur.text;
        else out.push({ type: "same", text: cur.text });
      }
      i++;
      continue;
    }
    let del = "";
    let ins = "";
    while (i < segments.length && segments[i]!.type !== "same") {
      const seg = segments[i]!;
      if (seg.type === "del") del += seg.text;
      else ins += seg.text;
      i++;
    }
    if (del) out.push({ type: "del", text: del });
    if (ins) out.push({ type: "ins", text: ins });
  }
  return out;
}

/**
 * Coalesce tiny accidental `same` islands (1–3 non-space chars, or <= 5 chars between
 * two large edits) so prose diffs read as natural phrase replacements instead of
 * shredded character-by-character confetti.
 */
export function cleanupInlineSegments(raw: Segment[]): Segment[] {
  let segs = normalizeClusters(raw);
  let changed = true;
  while (changed) {
    changed = false;
    const next: Segment[] = [];
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      if (seg.type === "same" && i > 0 && i < segs.length - 1) {
        const visible = seg.text.replace(/\s+/g, "");
        const hasStrongBoundary = /[。！？；.!?;]/.test(seg.text) && visible.length >= 4;
        const prevLen = segs[i - 1]!.text.length;
        const nextLen = segs[i + 1]!.text.length;
        const tinyIsland = visible.length <= 3 && !hasStrongBoundary;
        const smallBridge = visible.length <= 5 && !hasStrongBoundary && prevLen >= 10 && nextLen >= 10;
        if (tinyIsland || smallBridge) {
          next.push({ type: "del", text: seg.text }, { type: "ins", text: seg.text });
          changed = true;
          continue;
        }
      }
      next.push(seg);
    }
    if (changed) segs = normalizeClusters(next);
  }
  return segs;
}

// ---------------- Block similarity & DP alignment ----------------

function bigrams(s: string): Map<string, number> {
  const clean = s.replace(/\s+/g, " ").trim();
  const map = new Map<string, number>();
  if (clean.length < 2) {
    if (clean.length === 1) map.set(clean, 1);
    return map;
  }
  for (let i = 0; i < clean.length - 1; i++) {
    const bg = clean.slice(i, i + 2);
    map.set(bg, (map.get(bg) ?? 0) + 1);
  }
  return map;
}

function diceSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const ma = bigrams(a);
  const mb = bigrams(b);
  let totalA = 0;
  let totalB = 0;
  for (const v of ma.values()) totalA += v;
  for (const v of mb.values()) totalB += v;
  if (totalA === 0 || totalB === 0) return 0;
  let inter = 0;
  for (const [k, va] of ma) {
    const vb = mb.get(k);
    if (vb) inter += Math.min(va, vb);
  }
  return (2 * inter) / (totalA + totalB);
}

function compatibleKinds(a: BlockKind, b: BlockKind): boolean {
  if (a === b) return true;
  // Allow prose paragraphs and quotes/lists only if identical kind; headings stay headings.
  return false;
}

interface BlockPair {
  aIdx: number;
  bIdx: number;
}

/** Pair similar blocks 1-to-1 inside a changed multi-block hunk using similarity-weighted DP. */
function alignSubHunk(blocksA: DocBlock[], blocksB: DocBlock[]): BlockPair[] {
  const m = blocksA.length;
  const n = blocksB.length;
  if (m === 0 || n === 0 || m * n > 2500) return [];
  const SIM_THRESHOLD = 0.32;
  const sim: number[][] = Array.from({ length: m }, (_, i) =>
    Array.from({ length: n }, (_, j) =>
      compatibleKinds(blocksA[i]!.kind, blocksB[j]!.kind)
        ? diceSimilarity(blocksA[i]!.content, blocksB[j]!.content)
        : 0,
    ),
  );
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  const back: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0)); // 1=diag, 2=up, 3=left
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      let best = dp[i - 1]![j]!;
      let dir = 2;
      if (dp[i]![j - 1]! > best) {
        best = dp[i]![j - 1]!;
        dir = 3;
      }
      const s = sim[i - 1]![j - 1]!;
      if (s >= SIM_THRESHOLD) {
        const diag = dp[i - 1]![j - 1]! + s + 0.05;
        if (diag > best) {
          best = diag;
          dir = 1;
        }
      }
      dp[i]![j] = best;
      back[i]![j] = dir;
    }
  }
  const pairs: BlockPair[] = [];
  let i = m;
  let j = n;
  while (i > 0 && j > 0) {
    const dir = back[i]![j];
    if (dir === 1) {
      pairs.push({ aIdx: i - 1, bIdx: j - 1 });
      i--;
      j--;
    } else if (dir === 2) {
      i--;
    } else {
      j--;
    }
  }
  pairs.reverse();
  return pairs;
}

// ---------------- Stage 2: Adaptive inline vs block decision ----------------

function extractSharedPrefix(a: string, b: string, kind: BlockKind): { prefix: string; bodyA: string; bodyB: string } | null {
  if (kind === "paragraph") return { prefix: "", bodyA: a, bodyB: b };
  if (kind === "heading") {
    const ma = a.match(/^(#{1,6}\s+)/);
    const mb = b.match(/^(#{1,6}\s+)/);
    if (ma && mb && ma[1] === mb[1]) {
      return { prefix: ma[1]!, bodyA: a.slice(ma[1]!.length), bodyB: b.slice(mb[1]!.length) };
    }
    return null;
  }
  if (kind === "list") {
    const ma = a.match(/^(\s*(?:[-*+]|\d+[.)])\s+)/);
    const mb = b.match(/^(\s*(?:[-*+]|\d+[.)])\s+)/);
    if (ma && mb && ma[1] === mb[1]) {
      return { prefix: ma[1]!, bodyA: a.slice(ma[1]!.length), bodyB: b.slice(mb[1]!.length) };
    }
    return null;
  }
  if (kind === "quote") {
    const ma = a.match(/^(\s*>\s?)/);
    const mb = b.match(/^(\s*>\s?)/);
    if (ma && mb && ma[1] === mb[1]) {
      return { prefix: ma[1]!, bodyA: a.slice(ma[1]!.length), bodyB: b.slice(mb[1]!.length) };
    }
    return null;
  }
  return null;
}

/** True when any diff segment cuts across an inline Markdown delimiter (`**`, `` ` ``, `$`, `[...]`). */
function hasBrokenInlineMarkdown(segments: Segment[]): boolean {
  for (const s of segments) {
    const t = s.text;
    // Unescaped backticks
    const backticks = (t.match(/(?<!\\)`/g) ?? []).length;
    if (backticks % 2 !== 0) return true;
    // Unescaped bold markers
    const bolds = (t.match(/(?<!\\)\*\*/g) ?? []).length;
    if (bolds % 2 !== 0) return true;
    // Unescaped math `$`
    const dollars = (t.match(/(?<!\\)\$/g) ?? []).length;
    if (dollars % 2 !== 0) return true;
    // Unbalanced markdown link brackets
    const openB = (t.match(/(?<!\\)\[/g) ?? []).length;
    const closeB = (t.match(/(?<!\\)\]/g) ?? []).length;
    if (openB !== closeB) return true;
  }
  return false;
}

const INLINE_ELIGIBLE_KINDS: ReadonlySet<BlockKind> = new Set(["paragraph", "heading", "list", "quote"]);

function chooseGranularity(
  blockA: DocBlock,
  blockB: DocBlock,
): { mode: "inline" | "block"; blockPrefix?: string; segments: Segment[] } {
  if (!INLINE_ELIGIBLE_KINDS.has(blockA.kind) || blockA.kind !== blockB.kind) {
    return { mode: "block", segments: [{ type: "del", text: blockA.content }, { type: "ins", text: blockB.content }] };
  }
  // Multi-line blocks (soft wraps, multi-line list items/quotes) read far cleaner as block diff.
  if (blockA.content.includes("\n") || blockB.content.includes("\n")) {
    return { mode: "block", segments: [{ type: "del", text: blockA.content }, { type: "ins", text: blockB.content }] };
  }
  const shared = extractSharedPrefix(blockA.content, blockB.content, blockA.kind);
  if (!shared) {
    return { mode: "block", segments: [{ type: "del", text: blockA.content }, { type: "ins", text: blockB.content }] };
  }

  const raw = wordSegments(shared.bodyA, shared.bodyB);
  const cleaned = cleanupInlineSegments(raw);

  const totalChars = Math.max(shared.bodyA.length, shared.bodyB.length, 1);
  let sameChars = 0;
  let changeRuns = 0;
  let inChange = false;
  for (const s of cleaned) {
    if (s.type === "same") {
      sameChars += s.text.length;
      inChange = false;
    } else if (!inChange) {
      changeRuns++;
      inChange = true;
    }
  }
  const changedRatio = 1 - sameChars / totalChars;

  // Heavy rewrite, fragmented checkerboard diff, or broken inline syntax → clean top-to-bottom block diff.
  if (
    sameChars < 6
    || changedRatio > 0.48
    || (changeRuns >= 5 && changedRatio > 0.28)
    || hasBrokenInlineMarkdown(cleaned)
  ) {
    return { mode: "block", segments: [{ type: "del", text: blockA.content }, { type: "ins", text: blockB.content }] };
  }

  return { mode: "inline", blockPrefix: shared.prefix || undefined, segments: cleaned };
}

function summarize(origText: string, candText: string, mode: ReviewUnitMode): string {
  const clean = (s: string) => s.replace(/\s+/g, " ").trim();
  const a = clean(origText);
  const b = clean(candText);
  if (mode === "insert") return `新增：${b.slice(0, 40)}${b.length > 40 ? "…" : ""}`;
  if (mode === "delete") return `删除：${a.slice(0, 40)}${a.length > 40 ? "…" : ""}`;
  return `${a.slice(0, 32)}${a.length > 32 ? "…" : ""} → ${b.slice(0, 32)}${b.length > 32 ? "…" : ""}`;
}

/** Retained for compatibility with earlier exports. */
export const MIN_SAME_ATOMS = 10;

export function buildReview(original: string, candidate: string): ReviewUnit[] {
  if (original === candidate) return [];
  const startsA = lineStarts(original);
  const startsB = lineStarts(candidate);
  const blocksA = splitBlocks(original);
  const blocksB = splitBlocks(candidate);

  // Encode block contents as unique BMP code points and run Myers diff on the block sequence.
  const ids = new Map<string, number>();
  const encodeBlock = (block: DocBlock) => {
    const key = `${block.kind}\u0000${block.content}`;
    let id = ids.get(key);
    if (id === undefined) {
      id = ids.size;
      ids.set(key, id);
    }
    return String.fromCharCode(id < 0xd800 ? id : id + 0x800);
  };
  const left = blocksA.map(encodeBlock).join("");
  const right = blocksB.map(encodeBlock).join("");
  const blockChanges = diff(left, right, { scanLimit: 4000 });

  const units: ReviewUnit[] = [];
  let lastOrigTo = 0;
  let lastCandTo = 0;

  const pushUnit = (
    aStart: number,
    aEnd: number,
    bStart: number,
    bEnd: number,
    override?: { mode: ReviewUnitMode; blockPrefix?: string; segments: Segment[] },
  ) => {
    let origFrom = aStart < blocksA.length ? blocksA[aStart]!.from : original.length;
    let origTo = aEnd > aStart ? blocksA[aEnd - 1]!.to : origFrom;
    let candFrom = bStart < blocksB.length ? blocksB[bStart]!.from : candidate.length;
    let candTo = bEnd > bStart ? blocksB[bEnd - 1]!.to : candFrom;

    // Preserve exact newline separator between the previous matched block and a pure insertion/deletion
    // so accepting all units reconstructs `candidate` byte-for-byte.
    if (aStart === aEnd && aStart > 0 && bStart > 0) {
      const prevA = blocksA[aStart - 1]!;
      const prevB = blocksB[bStart - 1]!;
      if (prevA.contentTo >= lastOrigTo && prevB.contentTo >= lastCandTo) {
        origFrom = prevA.contentTo;
        origTo = prevA.to;
        candFrom = prevB.contentTo;
      }
    } else if (bStart === bEnd && aStart > 0 && bStart > 0 && aEnd === blocksA.length) {
      const prevA = blocksA[aStart - 1]!;
      const prevB = blocksB[bStart - 1]!;
      if (prevA.contentTo >= lastOrigTo && prevB.contentTo >= lastCandTo) {
        origFrom = prevA.contentTo;
        candFrom = prevB.contentTo;
        candTo = prevB.to;
      }
    }

    const rawOrig = original.slice(origFrom, origTo);
    const rawCand = candidate.slice(candFrom, candTo);
    if (rawOrig === rawCand) return;

    const origText = rawOrig.trim();
    const candText = rawCand.trim();
    const mode: ReviewUnitMode =
      override?.mode ?? (origText.length === 0 ? "insert" : candText.length === 0 ? "delete" : "block");
    const segments: Segment[] =
      override?.segments ?? [
        ...(origText ? [{ type: "del" as const, text: origText }] : []),
        ...(candText ? [{ type: "ins" as const, text: candText }] : []),
      ];

    const origLineStart = lineOf(startsA, origFrom);
    const origLineEnd = lineOf(startsA, Math.max(origFrom, origTo - 1)) + 1;
    const candLineStart = lineOf(startsB, candFrom);
    const candLineEnd = lineOf(startsB, Math.max(candFrom, candTo - 1)) + 1;

    units.push({
      id: `r${units.length + 1}`,
      origFrom,
      origTo,
      candFrom,
      candTo,
      origText,
      candText,
      mode,
      ...(override?.blockPrefix ? { blockPrefix: override.blockPrefix } : {}),
      summary: summarize(origText, candText, mode),
      segments,
      origLines: [origLineStart, origLineEnd],
      candLines: [candLineStart, candLineEnd],
    });
    lastOrigTo = origTo;
    lastCandTo = candTo;
  };

  for (const c of blockChanges) {
    const aStart = c.fromA;
    const aEnd = c.toA;
    const bStart = c.fromB;
    const bEnd = c.toB;
    const countA = aEnd - aStart;
    const countB = bEnd - bStart;

    if (countA === 0 || countB === 0) {
      pushUnit(aStart, aEnd, bStart, bEnd);
      continue;
    }

    if (countA === 1 && countB === 1) {
      const decision = chooseGranularity(blocksA[aStart]!, blocksB[bStart]!);
      pushUnit(aStart, aEnd, bStart, bEnd, decision);
      continue;
    }

    // Multi-block changed hunk: pair matching paragraphs 1-to-1, group unmatched spans.
    const subA = blocksA.slice(aStart, aEnd);
    const subB = blocksB.slice(bStart, bEnd);
    const pairs = alignSubHunk(subA, subB);
    if (pairs.length === 0) {
      pushUnit(aStart, aEnd, bStart, bEnd);
      continue;
    }

    let curA = 0;
    let curB = 0;
    for (const pair of pairs) {
      if (pair.aIdx > curA || pair.bIdx > curB) {
        pushUnit(aStart + curA, aStart + pair.aIdx, bStart + curB, bStart + pair.bIdx);
      }
      const decision = chooseGranularity(subA[pair.aIdx]!, subB[pair.bIdx]!);
      pushUnit(aStart + pair.aIdx, aStart + pair.aIdx + 1, bStart + pair.bIdx, bStart + pair.bIdx + 1, decision);
      curA = pair.aIdx + 1;
      curB = pair.bIdx + 1;
    }
    if (curA < countA || curB < countB) {
      pushUnit(aStart + curA, aEnd, bStart + curB, bEnd);
    }
  }

  return units;
}

/**
 * Write back: accepted units take the candidate text, everything else keeps the
 * original. Works from the original so untouched Markdown is preserved byte-for-byte.
 */
export function applyReview(original: string, candidate: string, units: ReviewUnit[], accepted: Set<string>): string {
  const ranges = units.filter((u) => accepted.has(u.id)).sort((x, y) => y.origFrom - x.origFrom);
  let out = original;
  for (const u of ranges) out = out.slice(0, u.origFrom) + candidate.slice(u.candFrom, u.candTo) + out.slice(u.origTo);
  return out;
}

/** Drop units whose original range overlaps an earlier one (defensive; the split logic never produces overlaps). */
export function mergeOverlappingUnits(units: ReviewUnit[]): ReviewUnit[] {
  const sorted = [...units].sort((a, b) => a.origFrom - b.origFrom);
  return sorted.filter((u, i) => i === 0 || u.origFrom >= sorted[i - 1]!.origTo);
}

/**
 * Fallback Markdown string representation (retained for API compatibility;
 * `ReadOnlyView` renders review units structurally without relying on `~~`/`++`).
 */
export function reviewMarkdown(original: string, units: ReviewUnit[], accepted: Set<string>, rejected: Set<string>): string {
  const sorted = [...units].sort((a, b) => a.origFrom - b.origFrom);
  let out = "";
  let pos = 0;
  for (const u of sorted) {
    out += original.slice(pos, u.origFrom);
    if (accepted.has(u.id)) {
      out += u.candText ? `${u.candText}\n\n` : "";
    } else if (rejected.has(u.id)) {
      out += original.slice(u.origFrom, u.origTo);
    } else {
      out += original.slice(u.origFrom, u.origTo);
    }
    pos = u.origTo;
  }
  out += original.slice(pos);
  return out;
}
