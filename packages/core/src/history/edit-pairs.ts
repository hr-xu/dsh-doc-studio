/**
 * Extract high-signal `(AI/external draft -> human manual rewrite)` edit pairs
 * from `.ds-comments/.history/` for offline writing-style distillation.
 *
 * Filters out pure whitespace / punctuation / single-character typo noise so
 * agents receive substantive stylistic and structural preferences.
 */
import { readdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { historyRoot, type HistoryStore } from "./store.js";
import { SnapshotEntrySchema, type SnapshotEntry } from "./types.js";

export interface EditPairHunk {
  file: string;
  fileKind: "md" | "tex";
  fromSnapshotId: string;
  toSnapshotId: string;
  fromReason: string;
  toReason: string;
  createdAt: string;
  startLine: number;
  beforeAi: string;
  afterHuman: string;
  contextBefore?: string;
  contextAfter?: string;
}

const AI_ORIGIN_REASONS = new Set(["external", "ai_edit"]);
const HUMAN_EDIT_REASONS = new Set(["manual", "sync_resolved"]);

function normalizeForNoiseCheck(text: string): string {
  return text
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .toLowerCase();
}

function smallEditDistance(a: string, b: string, maxDist = 2): boolean {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return false;
  if (m > 200 || n > 200) return false;
  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = i;
    for (let j = 1; j <= n; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return false;
    [prev, curr] = [curr, prev];
  }
  return prev[n]! <= maxDist;
}

/** True when a hunk is just whitespace, punctuation, or a 1–2 char typo/spelling tweak. */
export function isLowSignalNoise(before: string, after: string): boolean {
  const a = normalizeForNoiseCheck(before);
  const b = normalizeForNoiseCheck(after);
  if (a === b) return true;
  if (Math.abs(a.length - b.length) <= 2 && (a.includes(b) || b.includes(a))) return true;
  if (smallEditDistance(a, b, 2)) return true;
  // Require at least some real prose/content change
  if (before.trim().length < 4 && after.trim().length < 4) return true;
  return false;
}

/** Extract changed hunk pairs between `oldText` and `newText` using trimmed line alignment. */
export function extractHunkPairs(
  oldText: string,
  newText: string,
): Array<{ startLine: number; beforeAi: string; afterHuman: string; contextBefore?: string; contextAfter?: string }> {
  if (oldText === newText) return [];
  const a = oldText.replace(/\r\n/g, "\n").split("\n");
  const b = newText.replace(/\r\n/g, "\n").split("\n");

  // Prefix/suffix trim FIRST so editing a few lines inside a 5,000+ line paper still extracts cleanly!
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  if (aMid.length === 0 && bMid.length === 0) return [];

  // LCS on trimmed window (bounded)
  const m = aMid.length;
  const n = bMid.length;
  if (m * n > 2_000_000) {
    const before = aMid.slice(0, 20).join("\n").trim();
    const after = bMid.slice(0, 20).join("\n").trim();
    if (isLowSignalNoise(before, after)) return [];
    return [{ startLine: prefix + 1, beforeAi: before, afterHuman: after }];
  }

  const stride = n + 1;
  const dp = new Uint32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i--) {
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j--) {
      if (aMid[i] === bMid[j]) dp[row + j] = dp[nextRow + j + 1]! + 1;
      else dp[row + j] = dp[nextRow + j]! >= dp[row + j + 1]! ? dp[nextRow + j]! : dp[row + j + 1]!;
    }
  }

  type Op = { kind: "eq" | "del" | "add"; text: string; bLine: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  let bLine = prefix + 1;
  while (i < m && j < n) {
    if (aMid[i] === bMid[j]) {
      ops.push({ kind: "eq", text: aMid[i]!, bLine });
      i++;
      j++;
      bLine++;
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
      ops.push({ kind: "del", text: aMid[i]!, bLine });
      i++;
    } else {
      ops.push({ kind: "add", text: bMid[j]!, bLine });
      j++;
      bLine++;
    }
  }
  while (i < m) ops.push({ kind: "del", text: aMid[i++]!, bLine });
  while (j < n) {
    ops.push({ kind: "add", text: bMid[j++]!, bLine });
    bLine++;
  }

  // Group adjacent del/add ops into hunks
  const out: Array<{ startLine: number; beforeAi: string; afterHuman: string; contextBefore?: string; contextAfter?: string }> = [];
  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx]!.kind === "eq") {
      idx++;
      continue;
    }
    const startIdx = idx;
    const startLine = ops[idx]!.bLine;
    const delLines: string[] = [];
    const addLines: string[] = [];
    while (idx < ops.length && ops[idx]!.kind !== "eq") {
      if (ops[idx]!.kind === "del") delLines.push(ops[idx]!.text);
      else addLines.push(ops[idx]!.text);
      idx++;
    }
    const beforeAi = delLines.join("\n").trim();
    const afterHuman = addLines.join("\n").trim();
    if (!beforeAi || !afterHuman || isLowSignalNoise(beforeAi, afterHuman)) continue;

    const ctxBefore =
      startIdx > 0
        ? ops[startIdx - 1]!.text.trim()
        : prefix > 0
          ? a[prefix - 1]!.trim()
          : undefined;
    const ctxAfter =
      idx < ops.length
        ? ops[idx]!.text.trim()
        : suffix > 0
          ? a[a.length - suffix]!.trim()
          : undefined;
    out.push({
      startLine,
      beforeAi: beforeAi.slice(0, 600),
      afterHuman: afterHuman.slice(0, 600),
      ...(ctxBefore ? { contextBefore: ctxBefore.slice(0, 200) } : {}),
      ...(ctxAfter ? { contextAfter: ctxAfter.slice(0, 200) } : {}),
    });
  }
  return out;
}

async function listTrackedFiles(workdir: string): Promise<string[]> {
  const docsDir = join(historyRoot(workdir), "docs");
  const files = new Set<string>();
  let names: string[];
  try {
    names = await readdir(docsDir);
  } catch {
    return [];
  }
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    try {
      const raw = await readFile(join(docsDir, name), "utf8");
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const rec = JSON.parse(trimmed) as { kind?: string; entry?: unknown };
          if (rec.kind === "snapshot") {
            const parsed = SnapshotEntrySchema.safeParse(rec.entry);
            if (parsed.success) {
              files.add(parsed.data.file);
              break;
            }
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
  return [...files].sort();
}

/** Collect high-signal `(AI -> human)` rewrite pairs across one file or the entire workspace. */
export async function collectAiToHumanEditPairs(
  store: HistoryStore,
  workdir: string,
  options: { file?: string; limit?: number; sinceDays?: number } = {},
): Promise<EditPairHunk[]> {
  const limit = Math.max(1, Math.min(100, options.limit ?? 30));
  const cutoffMs = options.sinceDays ? Date.now() - options.sinceDays * 86_400_000 : 0;
  const targets = options.file ? [options.file] : await listTrackedFiles(workdir);
  const collected: EditPairHunk[] = [];

  for (const rel of targets) {
    const newestFirst = await store.list(workdir, rel, { limit: 100 });
    const chrono: SnapshotEntry[] = [...newestFirst].reverse();
    const kind: "md" | "tex" = extname(rel).toLowerCase() === ".tex" ? "tex" : "md";

    for (let i = 0; i < chrono.length - 1; i++) {
      const prev = chrono[i]!;
      if (!AI_ORIGIN_REASONS.has(prev.reason)) continue;
      // Walk forward across consecutive human edits (ignoring metadata-only milestone/pre_restore entries)
      let humanEnd: SnapshotEntry | null = null;
      let j = i + 1;
      while (j < chrono.length) {
        const cur = chrono[j]!;
        if (HUMAN_EDIT_REASONS.has(cur.reason)) {
          humanEnd = cur;
          j++;
        } else if (cur.reason === "milestone" || cur.reason === "pre_restore") {
          j++;
        } else {
          break;
        }
      }
      if (!humanEnd) continue;
      i = j - 1;
      if (cutoffMs > 0 && Date.parse(humanEnd.createdAt) < cutoffMs) continue;
      if (prev.contentHash === humanEnd.contentHash) continue;

      const beforeText = await store.readObject(workdir, prev.contentHash);
      const afterText = await store.readObject(workdir, humanEnd.contentHash);
      if (beforeText === undefined || afterText === undefined) continue;

      const hunks = extractHunkPairs(beforeText, afterText);
      for (const h of hunks) {
        collected.push({
          file: rel,
          fileKind: kind,
          fromSnapshotId: prev.id,
          toSnapshotId: humanEnd.id,
          fromReason: prev.reason,
          toReason: humanEnd.reason,
          createdAt: humanEnd.createdAt,
          ...h,
        });
      }
    }
  }

  // Newest first, capped at `limit`
  collected.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return collected.slice(0, limit);
}
