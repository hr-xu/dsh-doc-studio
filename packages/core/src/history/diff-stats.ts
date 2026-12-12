/**
 * Lightweight line-level diff statistics & unified diff formatter.
 * Pure JS, zero external dependencies, bounded memory for very large files.
 */

export interface LineDiffStats {
  addedLines: number;
  removedLines: number;
}

/** Compact 1-based changed line ranges in `newText` (e.g. `["L12-L15", "L48"]`). */
export function computeChangedLineRanges(oldText: string, newText: string, maxRanges = 8): string[] {
  if (oldText === newText) return [];
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const ops = diffLines(a, b);
  if (!ops) {
    const { prefix, bMid } = trimCommon(a, b);
    const start = prefix + 1;
    const end = Math.max(start, prefix + bMid.length);
    return [start === end ? `L${start}` : `L${start}-L${end}`];
  }
  const ranges: Array<{ start: number; end: number }> = [];
  let bLine = 1;
  for (const op of ops) {
    if (op.kind === "eq") {
      bLine++;
      continue;
    }
    const lineNo = Math.max(1, op.kind === "add" ? bLine : Math.min(bLine, Math.max(1, b.length)));
    const prev = ranges[ranges.length - 1];
    if (prev && lineNo <= prev.end + 2) {
      prev.end = Math.max(prev.end, lineNo);
    } else {
      ranges.push({ start: lineNo, end: lineNo });
    }
    if (op.kind === "add") bLine++;
  }
  return ranges.slice(0, maxRanges).map((r) => (r.start === r.end ? `L${r.start}` : `L${r.start}-L${r.end}`));
}

type DiffOp = { kind: "eq" | "del" | "add"; line: string };

const MAX_LCS_CELLS = 4_000_000;

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

/** Trim common prefix/suffix lines so typical edits only diff the changed middle window. */
function trimCommon(a: string[], b: string[]): { prefix: number; suffix: number; aMid: string[]; bMid: string[] } {
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  return {
    prefix,
    suffix,
    aMid: a.slice(prefix, a.length - suffix),
    bMid: b.slice(prefix, b.length - suffix),
  };
}

/** Exact LCS diff on the trimmed middle window, falling back to multiset count if huge. */
function diffLines(a: string[], b: string[]): DiffOp[] | null {
  const { prefix, suffix, aMid, bMid } = trimCommon(a, b);
  const m = aMid.length;
  const n = bMid.length;
  if (m === 0 && n === 0) {
    return a.map((line) => ({ kind: "eq" as const, line }));
  }
  if (m * n > MAX_LCS_CELLS) return null;

  const stride = n + 1;
  const dp = new Uint32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i--) {
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    const ai = aMid[i]!;
    for (let j = n - 1; j >= 0; j--) {
      if (ai === bMid[j]) {
        dp[row + j] = dp[nextRow + j + 1]! + 1;
      } else {
        const down = dp[nextRow + j]!;
        const right = dp[row + j + 1]!;
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ kind: "eq", line: a[i]! });
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aMid[i] === bMid[j]) {
      ops.push({ kind: "eq", line: aMid[i]! });
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
      ops.push({ kind: "del", line: aMid[i]! });
      i++;
    } else {
      ops.push({ kind: "add", line: bMid[j]! });
      j++;
    }
  }
  while (i < m) ops.push({ kind: "del", line: aMid[i++]! });
  while (j < n) ops.push({ kind: "add", line: bMid[j++]! });
  for (let k = a.length - suffix; k < a.length; k++) ops.push({ kind: "eq", line: a[k]! });
  return ops;
}

/** Compute added / removed line counts from `prevText` to `nextText`. */
export function computeLineDiffStats(prevText: string | undefined, nextText: string): LineDiffStats {
  if (prevText === undefined) {
    return { addedLines: splitLines(nextText).length, removedLines: 0 };
  }
  if (prevText === nextText) return { addedLines: 0, removedLines: 0 };
  const a = splitLines(prevText);
  const b = splitLines(nextText);
  const ops = diffLines(a, b);
  if (ops) {
    let addedLines = 0;
    let removedLines = 0;
    for (const op of ops) {
      if (op.kind === "add") addedLines++;
      else if (op.kind === "del") removedLines++;
    }
    return { addedLines, removedLines };
  }
  // Fallback for huge middle diffs: multiset symmetric difference (O(m+n) time & memory).
  const { aMid, bMid } = trimCommon(a, b);
  const counts = new Map<string, number>();
  for (const line of aMid) counts.set(line, (counts.get(line) ?? 0) + 1);
  let matched = 0;
  for (const line of bMid) {
    const c = counts.get(line) ?? 0;
    if (c > 0) {
      counts.set(line, c - 1);
      matched++;
    }
  }
  return {
    addedLines: bMid.length - matched,
    removedLines: aMid.length - matched,
  };
}

/** Produce a compact unified diff between `oldText` and `newText` (for read-only AI inspection). */
export function formatUnifiedDiff(
  oldText: string,
  newText: string,
  oldLabel = "snapshot",
  newLabel = "current",
  context = 3,
): string {
  if (oldText === newText) return "";
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const ops = diffLines(a, b);
  if (!ops) {
    const { prefix, suffix, aMid, bMid } = trimCommon(a, b);
    const out = [
      `--- ${oldLabel}`,
      `+++ ${newLabel}`,
      `@@ -${prefix + 1},${aMid.length} +${prefix + 1},${bMid.length} @@`,
      ...aMid.slice(0, 120).map((l) => `-${l}`),
      ...(aMid.length > 120 ? [`... (${aMid.length - 120} more removed lines)`] : []),
      ...bMid.slice(0, 120).map((l) => `+${l}`),
      ...(bMid.length > 120 ? [`... (${bMid.length - 120} more added lines)`] : []),
    ];
    return out.join("\n");
  }

  // Group non-equal indices into hunks with `context` lines around them.
  const changeIdx: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.kind !== "eq") changeIdx.push(i);
  }
  if (changeIdx.length === 0) return "";

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changeIdx) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length - 1, idx + context);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end + 1) prev.end = Math.max(prev.end, end);
    else hunks.push({ start, end });
  }

  // Precompute 1-based line numbers before each op.
  const aLineAt: number[] = new Array(ops.length + 1);
  const bLineAt: number[] = new Array(ops.length + 1);
  let al = 1;
  let bl = 1;
  for (let i = 0; i < ops.length; i++) {
    aLineAt[i] = al;
    bLineAt[i] = bl;
    const kind = ops[i]!.kind;
    if (kind !== "add") al++;
    if (kind !== "del") bl++;
  }
  aLineAt[ops.length] = al;
  bLineAt[ops.length] = bl;

  const out: string[] = [`--- ${oldLabel}`, `+++ ${newLabel}`];
  for (const h of hunks) {
    let aCount = 0;
    let bCount = 0;
    const body: string[] = [];
    for (let i = h.start; i <= h.end; i++) {
      const op = ops[i]!;
      if (op.kind === "eq") {
        aCount++;
        bCount++;
        body.push(` ${op.line}`);
      } else if (op.kind === "del") {
        aCount++;
        body.push(`-${op.line}`);
      } else {
        bCount++;
        body.push(`+${op.line}`);
      }
    }
    const aStart = aCount === 0 ? Math.max(0, aLineAt[h.start]! - 1) : aLineAt[h.start]!;
    const bStart = bCount === 0 ? Math.max(0, bLineAt[h.start]! - 1) : bLineAt[h.start]!;
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`, ...body);
  }
  return out.join("\n");
}
