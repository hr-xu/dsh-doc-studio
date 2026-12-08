/**
 * Word-level review model for prose (Google Docs "suggested edits" style).
 *
 * Code review diffs by line; an article paragraph is one long line, so a
 * three-character edit would paint the whole paragraph red and duplicate it
 * green. This module aligns the original and the candidate by BLOCKS (paragraph,
 * table row, heading, fenced code), groups nearby changes into review UNITS
 * (one decision each), and refines each unit down to word / number atoms:
 *
 *   「约 75% 的 ~~计划日~~ **样本**」   → one unit, accept or keep the original.
 *
 * `applyReview` writes back only the accepted units onto the original text.
 */
import { diff } from "@codemirror/merge";

export type SegmentType = "same" | "del" | "ins";

export interface Segment {
  type: SegmentType;
  text: string;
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
  /** Human-readable hint: the first changed words. */
  summary: string;
  segments: Segment[];
  /** Whole original lines [fromLine, toLine) covered by the unit (0-based). */
  origLines: [number, number];
  candLines: [number, number];
}

/** Atoms are never split by a diff: numbers, percentages, dates, formulas, links, Latin words, CJK characters. */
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

/**
 * Word-level diff between two strings AT the atom level: every distinct atom is
 * encoded as one unique BMP code point (the private-use area), so the character
 * differ sees whole atoms and can never split `75%` or `10.31–11.11`. A unit with
 * more distinct atoms than the area holds falls back to sharing one code point.
 */
export function wordSegments(original: string, candidate: string): Segment[] {
  if (original === candidate) return original ? [{ type: "same", text: original }] : [];
  const a = atoms(original);
  const b = atoms(candidate);
  const ids = new Map<string, number>();
  const encode = (tokens: string[]) => tokens.map(token => {
    let id = ids.get(token);
    if (id === undefined) {
      id = ids.size;
      ids.set(token, id);
    }
    // Avoid surrogate code units so a token occupies one diff offset.
    return String.fromCharCode(id < 0xd800 ? id : id + 0x800);
  }).join("");
  const left = encode(a);
  const right = encode(b);
  if (ids.size > 0xf800) return [{ type: "del", text: original }, { type: "ins", text: candidate }];
  const changes = diff(left, right, { scanLimit: 4000 });
  // an atom-level change is already atom-aligned: each code point IS one atom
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
  // Preserve the first occurrence when an insertion repeats the preceding
  // statistic (e.g. 「变化 0」→「变化 0，跨集重叠 0」).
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
  return out.filter(segment => segment.text.length > 0);
}

/** Separate independent decisions across cells, sentences and unchanged prose. */
export const MIN_SAME_ATOMS = 10;

export function buildReview(original: string, candidate: string): ReviewUnit[] {
  if (original === candidate) return [];
  const startsA = lineStarts(original);
  const startsB = lineStarts(candidate);
  const units: ReviewUnit[] = [];
  let orig = 0;
  let cand = 0;
  let unit: ReviewUnit | undefined;
  for (const segment of wordSegments(original, candidate)) {
    if (segment.type === "same") {
      orig += segment.text.length;
      cand += segment.text.length;
      if (/[|。！？；\n]/u.test(segment.text) || segment.text.length >= MIN_SAME_ATOMS) unit = undefined;
      continue;
    }
    if (!unit) {
      unit = { id: `r${units.length + 1}`, origFrom: orig, origTo: orig, candFrom: cand, candTo: cand,
        origLines: [lineOf(startsA, orig), 0], candLines: [lineOf(startsB, cand), 0], summary: "", segments: [] };
      units.push(unit);
    }
    if (unit.origTo < orig) unit.segments.push({ type: "same", text: original.slice(unit.origTo, orig) });
    unit.segments.push(segment);
    if (segment.type === "del") orig += segment.text.length;
    else cand += segment.text.length;
    unit.origTo = orig;
    unit.candTo = cand;
    unit.origLines[1] = lineOf(startsA, Math.max(unit.origFrom, orig - 1)) + 1;
    unit.candLines[1] = lineOf(startsB, Math.max(unit.candFrom, cand - 1)) + 1;
  }
  for (const u of units) {
    const removed = u.segments.filter(s => s.type === "del").map(s => s.text).join("");
    const added = u.segments.filter(s => s.type === "ins").map(s => s.text).join("");
    u.summary = `${removed} → ${added}`.slice(0, 80);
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
 * Markdown for the read view: pending units show `~~deleted~~` + `++inserted++`
 * (our own marker — `**` would collide with real bold text), decided ones show plain text.
 */
export function reviewMarkdown(original: string, units: ReviewUnit[], accepted: Set<string>, rejected: Set<string>): string {
  const sorted = [...units].sort((a, b) => a.origFrom - b.origFrom);
  let out = "";
  let pos = 0;
  for (const u of sorted) {
    out += original.slice(pos, u.origFrom);
    if (accepted.has(u.id)) {
      out += u.segments.filter((s) => s.type !== "del").map((s) => s.text).join("");
    } else if (rejected.has(u.id)) {
      out += original.slice(u.origFrom, u.origTo);
    } else {
      out += u.segments
        .map((s) => (s.type === "same" ? s.text : s.type === "del" ? `~~${escapeInline(s.text.trim())}~~` : `++${escapeInline(s.text.trim())}++`))
        .join("");
    }
    pos = u.origTo;
  }
  out += original.slice(pos);
  return out;
}

/** Escape text that would otherwise be parsed as inline markdown. */
function escapeInline(text: string): string {
  return text.replace(/([\\`*_\[\]~+])/g, "\\$1").replace(/^(\s*)([#>+-])/gm, "$1\\$2");
}
