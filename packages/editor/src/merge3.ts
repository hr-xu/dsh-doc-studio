/**
 * Line-preserving three-way merge (diff3 semantics) used by the offline mock and
 * by the client as a safety net: the Host (`node-diff3`) is the authority.
 *
 * Changes of the local draft (A) and the disk text (B) against the approved
 * baseline are computed with `@codemirror/merge#diff`; overlapping change
 * regions are conflicts and are left untouched in the output.
 */
import { diff } from "@codemirror/merge";

export interface Merge3Result {
  merged: string;
  hasConflict: boolean;
  conflictCount: number;
}

interface Region {
  from: number;
  to: number;
  insert: string;
}

function regions(base: string, other: string): Region[] {
  return diff(base, other).map((c) => ({ from: c.fromA, to: c.toA, insert: other.slice(c.fromB, c.toB) }));
}

function lineStartOf(text: string, pos: number): number {
  const i = text.lastIndexOf("\n", pos - 1);
  return i === -1 ? 0 : i + 1;
}
function lineEndOf(text: string, pos: number): number {
  const i = text.indexOf("\n", pos);
  return i === -1 ? text.length : i + 1;
}

/** Expand a region to whole lines (merging never splices inside a line). */
function toLines(r: Region, base: string): Region {
  const from = lineStartOf(base, r.from);
  const to = Math.max(from, lineEndOf(base, r.to));
  // keep the unchanged prefix/suffix of the partial first/last line in the inserted text
  const head = base.slice(from, r.from);
  const tail = r.to < to ? base.slice(r.to, to) : "";
  return { from, to, insert: head + r.insert + tail };
}

export function merge3(base: string, local: string, disk: string): Merge3Result {
  if (local === base) return { merged: disk, hasConflict: false, conflictCount: 0 };
  if (disk === base || local === disk) return { merged: local, hasConflict: false, conflictCount: 0 };
  const a = regions(base, local).map((r) => toLines(r, base));
  const b = regions(base, disk).map((r) => toLines(r, base));
  const conflicts: Array<[Region, Region]> = [];
  for (const ra of a) {
    for (const rb of b) {
      const raEnd = ra.to > ra.from ? ra.to : ra.from + 1;
      const rbEnd = rb.to > rb.from ? rb.to : rb.from + 1;
      if (ra.from < rbEnd && rb.from < raEnd) conflicts.push([ra, rb]);
    }
  }
  // Resolve non-conflicting regions: apply B (disk) then A (local) where A does not conflict.
  const all = [...a.map((r) => ({ ...r, side: "a" as const })), ...b.map((r) => ({ ...r, side: "b" as const }))]
    .filter((r) => !(r.side === "a" && conflicts.some(([ra]) => ra === r)))
    .filter((r) => !(r.side === "b" && conflicts.some(([, rb]) => rb === r)))
    .sort((x, y) => x.from - y.from || x.to - y.to || (x.side === "a" ? -1 : 1));
  let out = "";
  let pos = 0;
  for (const r of all) {
    if (r.from < pos) continue; // overlapping non-conflict pair (adjacent edits): keep first
    out += base.slice(pos, r.from) + r.insert;
    pos = r.to;
  }
  out += base.slice(pos);
  return { merged: out, hasConflict: conflicts.length > 0, conflictCount: conflicts.length };
}
