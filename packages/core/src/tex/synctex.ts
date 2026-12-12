/**
 * Pure-JS SyncTeX v1 (`.synctex.gz` / `.synctex`) bidirectional mapper and
 * LaTeX-aware PDF selection → `.tex` source anchor aligner.
 *
 * Zero external `synctex` CLI dependency: works identically on TeX Live, Tectonic,
 * and read-only existing-PDF setups across macOS / Linux / Windows.
 */
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import approxMatch from "approx-string-match";
import { createTextQuoteAnchor } from "../comments/anchor.js";
import type { TextQuoteAnchor } from "../comments/schema.js";
import { isInside, toPosix } from "../paths.js";
import type { PdfRect } from "./types.js";

/** TeX scaled points per PDF big point (72 bp = 72.27 pt, 1 pt = 65536 sp). */
const SP_PER_BP = 65781.76;

export interface SyncTexNode {
  /** Workspace-relative POSIX `.tex` path (or normalized path). */
  file: string;
  /** 1-based line number in `file`. */
  line: number;
  /** 1-based page number in PDF. */
  page: number;
  /** Left X in PDF big points (origin top-left). */
  x: number;
  /** Top Y in PDF big points (origin top-left). */
  y: number;
  /** Width in PDF big points. */
  w: number;
  /** Height in PDF big points. */
  h: number;
  /** Node kind: `h` (hbox/line), `v` (vbox), `p` (point/kern/glue/math). */
  kind: "h" | "v" | "p";
}

export interface SyncTexPageSize {
  width: number;
  height: number;
}

export interface SyncTexIndex {
  /** 1-based page -> all nodes on that page. */
  pages: Map<number, SyncTexNode[]>;
  /** Estimated page dimensions in PDF big points (derived from root page vbox or fallback US Letter). */
  pageSizes: Map<number, SyncTexPageSize>;
  /** `file -> line -> SyncTexNode[]` for O(1) forward lookup. */
  byFileLine: Map<string, Map<number, SyncTexNode[]>>;
  /** Total parsed pages. */
  pageCount: number;
}

export interface ForwardSyncTarget {
  file: string;
  startLine: number;
  endLine?: number;
}

export interface ForwardSyncHit {
  page: number;
  /** Normalized `[0..1]` rects (origin top-left) ready for PDF.js overlay rendering. */
  rects: PdfRect[];
}

export interface InverseSyncResult {
  file: string;
  line: number;
  page: number;
  /** Exact or fuzzy-aligned `.tex` anchor when `selectedText` was supplied or block/line fallback built. */
  anchor?: TextQuoteAnchor;
  /** Enclosing LaTeX block environment name (e.g. `figure`, `table`, `equation`) for region annotations. */
  envName?: string;
  /** 1-based start/end lines of the resolved anchor or environment block. */
  startLine?: number;
  endLine?: number;
}

function normalizeSyncPath(rawPath: string, workdir: string, projectDir: string): string {
  const cleaned = rawPath.trim().replace(/\\/g, "/");
  // pdflatex often emits `/abs/dir/./sections/foo.tex` — `resolve` collapses `/./` cleanly.
  const abs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(projectDir, cleaned);
  if (isInside(workdir, abs)) return toPosix(relative(workdir, abs));
  // Handle macOS `/var` vs `/private/var` symlink differences
  const altWorkdir = workdir.startsWith("/private/") ? workdir.slice("/private".length) : `/private${workdir}`;
  if (isInside(altWorkdir, abs)) return toPosix(relative(altWorkdir, abs));
  return toPosix(cleaned.replace(/^\.\//, ""));
}

/**
 * Parse raw SyncTeX v1 text into an indexed bidirectional structure.
 */
export function parseSyncTexText(
  content: string,
  workdir: string,
  projectDir: string,
): SyncTexIndex {
  const inputs = new Map<number, string>();
  const pages = new Map<number, SyncTexNode[]>();
  const pageSizes = new Map<number, SyncTexPageSize>();
  const byFileLine = new Map<string, Map<number, SyncTexNode[]>>();

  let unit = 1;
  let magnification = 1000;
  let xOffset = 0;
  let yOffset = 0;
  let factor = 1 / SP_PER_BP;
  let currentPage = 0;
  let inContent = false;
  let pageCount = 0;
  let firstVboxCaptured = false;

  const updateFactor = () => {
    factor = (unit * (magnification / 1000)) / SP_PER_BP;
  };

  const addNode = (node: SyncTexNode) => {
    let list = pages.get(node.page);
    if (!list) {
      list = [];
      pages.set(node.page, list);
    }
    list.push(node);

    let fileMap = byFileLine.get(node.file);
    if (!fileMap) {
      fileMap = new Map();
      byFileLine.set(node.file, fileMap);
    }
    let lineNodes = fileMap.get(node.line);
    if (!lineNodes) {
      lineNodes = [];
      fileMap.set(node.line, lineNodes);
    }
    lineNodes.push(node);
  };

  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw) continue;
    const ch = raw.charCodeAt(0);

    if (!inContent) {
      if (raw.startsWith("Input:")) {
        const idx = raw.indexOf(":", 6);
        if (idx > 6) {
          const tag = Number(raw.slice(6, idx));
          const filePath = normalizeSyncPath(raw.slice(idx + 1), workdir, projectDir);
          if (Number.isFinite(tag)) inputs.set(tag, filePath);
        }
      } else if (raw.startsWith("Unit:")) {
        const v = Number(raw.slice(5));
        if (Number.isFinite(v) && v > 0) {
          unit = v;
          updateFactor();
        }
      } else if (raw.startsWith("Magnification:")) {
        const v = Number(raw.slice(14));
        if (Number.isFinite(v) && v > 0) {
          magnification = v;
          updateFactor();
        }
      } else if (raw.startsWith("X Offset:")) {
        const v = Number(raw.slice(9));
        if (Number.isFinite(v)) xOffset = v;
      } else if (raw.startsWith("Y Offset:")) {
        const v = Number(raw.slice(9));
        if (Number.isFinite(v)) yOffset = v;
      } else if (raw === "Content:") {
        inContent = true;
      }
      continue;
    }

    // Page open `{<n>` / close `}<n>`
    if (ch === 123 /* { */) {
      const p = Number(raw.slice(1));
      if (Number.isFinite(p) && p > 0) {
        currentPage = p;
        firstVboxCaptured = false;
        if (p > pageCount) pageCount = p;
      }
      continue;
    }
    if (ch === 125 /* } */) {
      currentPage = 0;
      continue;
    }
    if (raw.startsWith("Postamble:")) break;
    if (raw.startsWith("Input:")) {
      const idx = raw.indexOf(":", 6);
      if (idx > 6) {
        const tag = Number(raw.slice(6, idx));
        const filePath = normalizeSyncPath(raw.slice(idx + 1), workdir, projectDir);
        if (Number.isFinite(tag)) inputs.set(tag, filePath);
      }
      continue;
    }
    if (currentPage <= 0) continue;

    // Box / leaf records: `(`, `[`, `h`, `v`, `x`, `k`, `g`, `$`
    const isHbox = ch === 40 /* ( */ || ch === 104 /* h */;
    const isVbox = ch === 91 /* [ */ || ch === 118 /* v */;
    const isPoint = ch === 120 /* x */ || ch === 107 /* k */ || ch === 103 /* g */ || ch === 36 /* $ */;
    if (!isHbox && !isVbox && !isPoint) continue;

    const colon1 = raw.indexOf(":", 1);
    if (colon1 < 2) continue;
    const headParts = raw.slice(1, colon1).split(",");
    const tag = Number(headParts[0]);
    const line = Number(headParts[1]);
    if (!Number.isFinite(tag) || !Number.isFinite(line) || line <= 0) continue;
    const file = inputs.get(tag);
    if (!file) continue;

    const colon2 = raw.indexOf(":", colon1 + 1);
    const posStr = colon2 > colon1 ? raw.slice(colon1 + 1, colon2) : raw.slice(colon1 + 1);
    const commaPos = posStr.indexOf(",");
    if (commaPos < 1) continue;
    const hVal = Number(posStr.slice(0, commaPos));
    const vVal = Number(posStr.slice(commaPos + 1));
    if (!Number.isFinite(hVal) || !Number.isFinite(vVal)) continue;

    let W = 0;
    let H = 0;
    let D = 0;
    if (colon2 > colon1) {
      const dimParts = raw.slice(colon2 + 1).split(",");
      W = Number(dimParts[0]) || 0;
      H = Number(dimParts[1]) || 0;
      D = Number(dimParts[2]) || 0;
    }

    const xPt = (hVal + xOffset) * factor;
    const baselinePt = (vVal + yOffset) * factor;
    const wPt = Math.max(0, W * factor);
    const hAbovePt = Math.max(0, H * factor);
    const depthPt = Math.max(0, D * factor);
    const heightPt = isPoint ? 10 : Math.max(4, hAbovePt + depthPt);
    const topPt = isPoint ? baselinePt - 8 : baselinePt - hAbovePt;

    // Capture outermost page box hint when present (for normalizing when PDF.js page size isn't supplied)
    if (isVbox && !firstVboxCaptured && wPt > 200 && heightPt > 300) {
      firstVboxCaptured = true;
      // Add standard ~1in margins estimate if outer box is text body rather than full media box
      const estW = wPt < 550 ? 612 : wPt;
      const estH = heightPt < 720 ? 792 : heightPt;
      pageSizes.set(currentPage, { width: estW, height: estH });
    }

    // Skip huge page-container vboxes from line hit-testing so they don't shadow real lines
    if (isVbox && heightPt > 500 && wPt > 350) continue;

    addNode({
      file,
      line,
      page: currentPage,
      x: xPt,
      y: topPt,
      w: isPoint ? Math.max(wPt, 6) : wPt,
      h: heightPt,
      kind: isHbox ? "h" : isVbox ? "v" : "p",
    });
  }

  return { pages, pageSizes, byFileLine, pageCount };
}

const MAX_SYNCTEX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_SYNCTEX_CACHE_ENTRIES = 16;
const MAX_FORWARD_LINE_SPAN = 2000;

/** Load and parse a `.synctex.gz` (or uncompressed `.synctex`) file with bounded LRU caching. */
export class SyncTexStore {
  private readonly cache = new Map<string, { key: string; index: SyncTexIndex }>();

  async load(synctexPath: string, workdir: string, projectDir: string): Promise<SyncTexIndex | null> {
    let st;
    try {
      st = await stat(synctexPath);
    } catch {
      return null;
    }
    if (st.size > MAX_SYNCTEX_DECOMPRESSED_BYTES) return null;
    const key = `${Math.round(st.mtimeMs)}-${st.size}`;
    const hit = this.cache.get(synctexPath);
    if (hit && hit.key === key) {
      this.cache.delete(synctexPath);
      this.cache.set(synctexPath, hit);
      return hit.index;
    }

    const rawBytes = await readFile(synctexPath);
    const text = synctexPath.endsWith(".gz")
      ? gunzipSync(rawBytes, { maxOutputLength: MAX_SYNCTEX_DECOMPRESSED_BYTES }).toString("utf8")
      : rawBytes.toString("utf8");
    const index = parseSyncTexText(text, workdir, projectDir);
    this.cache.set(synctexPath, { key, index });
    while (this.cache.size > MAX_SYNCTEX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    return index;
  }

  clear(): void {
    this.cache.clear();
  }
}

/** Merge horizontally adjacent or overlapping rects on the same visual line into clean highlight strips. */
function mergeLineRects(rects: PdfRect[]): PdfRect[] {
  if (rects.length <= 1) return rects;
  const sorted = [...rects].sort((a, b) => a.y - b.y || a.x - b.x);
  const out: PdfRect[] = [];
  for (const r of sorted) {
    const prev = out[out.length - 1];
    if (prev && Math.abs(prev.y - r.y) <= Math.max(prev.h, r.h) * 0.55) {
      const left = Math.min(prev.x, r.x);
      const top = Math.min(prev.y, r.y);
      const right = Math.max(prev.x + prev.w, r.x + r.w);
      const bottom = Math.max(prev.y + prev.h, r.y + r.h);
      prev.x = left;
      prev.y = top;
      prev.w = right - left;
      prev.h = bottom - top;
    } else {
      out.push({ ...r });
    }
  }
  return out;
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function normalizeBox(node: SyncTexNode, pageSize: SyncTexPageSize): PdfRect {
  const x = clamp01(node.x / pageSize.width);
  const y = clamp01(node.y / pageSize.height);
  const right = clamp01((node.x + Math.max(node.w, 8)) / pageSize.width);
  const bottom = clamp01((node.y + Math.max(node.h, 8)) / pageSize.height);
  return { x, y, w: Math.max(0.005, right - x), h: Math.max(0.006, bottom - y) };
}

/**
 * Forward SyncTeX query: map one `.tex` `(file, startLine..endLine)` span to PDF page + normalized rects.
 * Optionally pass real PDF.js page sizes (in PDF points) for pixel-exact normalization.
 */
export function forwardSync(
  index: SyncTexIndex,
  target: ForwardSyncTarget,
  knownPageSizes?: ReadonlyMap<number, SyncTexPageSize>,
): ForwardSyncHit[] {
  const fileKey = toPosix(target.file).replace(/^\.\//, "");
  const fileMap = index.byFileLine.get(fileKey);
  if (!fileMap) return [];

  if (!Number.isFinite(target.startLine) || target.startLine < 1 || target.startLine > 1_000_000) return [];
  const startLine = Math.max(1, Math.floor(target.startLine));
  const rawEnd = target.endLine !== undefined && Number.isFinite(target.endLine) ? Math.floor(target.endLine) : startLine;
  const endLine = Math.min(startLine + MAX_FORWARD_LINE_SPAN, Math.max(startLine, rawEnd));

  const collectLines = (lo: number, hi: number): SyncTexNode[] => {
    const out: SyncTexNode[] = [];
    if (hi - lo > 64) {
      for (const [ln, nodes] of fileMap) {
        if (ln >= lo && ln <= hi) out.push(...nodes);
      }
      return out;
    }
    for (let ln = lo; ln <= hi; ln++) {
      const nodes = fileMap.get(ln);
      if (nodes) out.push(...nodes);
    }
    return out;
  };

  let nodes = collectLines(startLine, endLine);
  // If exact line had no boxes (e.g. blank line or macro line), search nearest lines within ±5
  if (nodes.length === 0) {
    for (let delta = 1; delta <= 5; delta++) {
      nodes = [...collectLines(startLine - delta, startLine - delta), ...collectLines(endLine + delta, endLine + delta)];
      if (nodes.length > 0) break;
    }
  }
  if (nodes.length === 0) return [];

  // Prefer `h` (text line boxes) when present, otherwise `v` / `p`
  const hNodes = nodes.filter((n) => n.kind === "h" && n.w > 2);
  const chosen = hNodes.length > 0 ? hNodes : nodes;

  const byPage = new Map<number, PdfRect[]>();
  for (const n of chosen) {
    const pageSize = knownPageSizes?.get(n.page) ?? index.pageSizes.get(n.page) ?? { width: 612, height: 792 };
    const rect = normalizeBox(n, pageSize);
    let list = byPage.get(n.page);
    if (!list) {
      list = [];
      byPage.set(n.page, list);
    }
    list.push(rect);
  }

  return [...byPage.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([page, rects]) => ({ page, rects: mergeLineRects(rects) }));
}

/**
 * Inverse SyncTeX query: map a PDF point `(page, xNorm, yNorm)` or normalized `rect`
 * back to the best-matching `(file, line)` inside the project.
 */
export function inverseSyncPoint(
  index: SyncTexIndex,
  page: number,
  xNorm: number,
  yNorm: number,
  pageSize?: SyncTexPageSize,
): { file: string; line: number; page: number } | null {
  const nodes = index.pages.get(page);
  if (!nodes || nodes.length === 0) return null;
  const size = pageSize ?? index.pageSizes.get(page) ?? { width: 612, height: 792 };
  const px = xNorm * size.width;
  const py = yNorm * size.height;

  // Pass 1 (official SyncTeX leaf-first rule): if there are inline leaf nodes (`x`/`k`/`g`/`$`)
  // on the same visual line (`dy <= 8pt`), the horizontally nearest leaf ALWAYS beats an
  // enclosing paragraph/page hbox (which TeX often attributes to `\end{document}` in main.tex).
  let bestLeaf: SyncTexNode | null = null;
  let bestLeafDist = Infinity;
  for (const n of nodes) {
    if (n.kind !== "p") continue;
    if (n.file.startsWith("/") || n.file.endsWith(".aux") || n.file.endsWith(".bbl")) continue;
    const dy = py < n.y ? n.y - py : py > n.y + n.h ? py - (n.y + n.h) : 0;
    if (dy > 8) continue;
    const dx = px < n.x ? n.x - px : px > n.x + n.w ? px - (n.x + n.w) : 0;
    if (dx > 48) continue;
    const d = dx + dy * 3;
    if (d < bestLeafDist) {
      bestLeafDist = d;
      bestLeaf = n;
    }
  }
  if (bestLeaf) {
    return { file: bestLeaf.file, line: bestLeaf.line, page };
  }

  // Pass 2: fallback to enclosing / nearest hbox & vbox nodes (figures, images, equations, margins)
  let best: SyncTexNode | null = null;
  let bestScore = Infinity;

  for (let idx = 0; idx < nodes.length; idx++) {
    const n = nodes[idx]!;
    // Ignore non-project TeX system files (like `.sty` / `.cls` outside workdir)
    if (n.file.startsWith("/") || n.file.endsWith(".aux") || n.file.endsWith(".bbl")) continue;
    const dx = px < n.x ? n.x - px : px > n.x + n.w ? px - (n.x + n.w) : 0;
    const dy = py < n.y ? n.y - py : py > n.y + n.h ? py - (n.y + n.h) : 0;
    const inside = dx === 0 && dy === 0;
    const area = Math.max(1, n.w * n.h);
    const areaPenalty = inside ? Math.log1p(area) * 0.5 : Math.log1p(area) * 0.15;
    const kindBonus = n.kind === "p" && inside ? 0 : n.kind === "h" ? 0.5 : 4;
    const dist = Math.hypot(dx, dy * 2.5);
    const score = dist + areaPenalty + kindBonus;
    if (score < bestScore || (Math.abs(score - bestScore) < 1e-6 && best !== null)) {
      bestScore = score;
      best = n;
    }
  }

  return best ? { file: best.file, line: best.line, page } : null;
}

const BLOCK_ENVS = new Set([
  "figure",
  "figure*",
  "table",
  "table*",
  "equation",
  "equation*",
  "align",
  "align*",
  "gather",
  "gather*",
  "multline",
  "multline*",
  "algorithm",
  "algorithm*",
  "algorithm2e",
  "lstlisting",
  "minted",
  "tikzpicture",
]);

/** Find the innermost enclosing figure / table / equation / algorithm environment around `line` (1-based). */
export function findEnclosingTexEnv(
  sourceText: string,
  line: number,
): { envName: string; startLine: number; endLine: number; from: number; to: number } | null {
  const lines = sourceText.split("\n");
  const idx = Math.max(0, Math.min(lines.length - 1, line - 1));
  const stack: Array<{ envName: string; startIdx: number }> = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const stripped = raw.replace(/(^|[^\\])%.*/, "$1");
    for (const m of stripped.matchAll(/\\(begin|end)\{([^}]+)\}/g)) {
      const kind = m[1]!;
      const env = m[2]!.trim();
      if (kind === "begin") {
        stack.push({ envName: env, startIdx: i });
      } else {
        for (let s = stack.length - 1; s >= 0; s--) {
          if (stack[s]!.envName === env) {
            const popped = stack.splice(s, 1)[0]!;
            if (BLOCK_ENVS.has(env) && popped.startIdx <= idx && idx <= i) {
              const starts = computeLineStarts(sourceText);
              const from = starts[popped.startIdx]!;
              const to = i + 1 < starts.length ? starts[i + 1]! - 1 : sourceText.length;
              return { envName: env, startLine: popped.startIdx + 1, endLine: i + 1, from, to };
            }
            break;
          }
        }
      }
    }
  }
  return null;
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineNumberAt(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

interface VisibleTexChar {
  ch: string;
  rawFrom: number;
  rawTo: number;
}

/** Build a lightweight visible-character stream from a `.tex` slice, stripping comments & command wrappers. */
function buildTexVisibleStream(slice: string, baseOffset: number): VisibleTexChar[] {
  const out: VisibleTexChar[] = [];
  let i = 0;
  const len = slice.length;
  const pushNorm = (ch: string, from: number, to: number) => {
    const isWs = /\s/.test(ch);
    if (isWs) {
      if (out.length > 0 && out[out.length - 1]!.ch !== " ") {
        out.push({ ch: " ", rawFrom: baseOffset + from, rawTo: baseOffset + to });
      }
    } else {
      out.push({ ch: ch.toLowerCase(), rawFrom: baseOffset + from, rawTo: baseOffset + to });
    }
  };

  while (i < len) {
    const c = slice[i]!;
    // Unescaped `%` comment to end of line
    if (c === "%") {
      const nl = slice.indexOf("\n", i);
      i = nl === -1 ? len : nl + 1;
      continue;
    }
    // Non-breaking space `~`
    if (c === "~") {
      pushNorm(" ", i, i + 1);
      i++;
      continue;
    }
    // Backslash command
    if (c === "\\") {
      const next = slice[i + 1];
      if (!next) break;
      if (!/[a-zA-Z]/.test(next)) {
        // Escaped punctuation like `\%`, `\_`, `\&`, `\{`
        if (next === "%" || next === "_" || next === "&" || next === "$" || next === "#") {
          pushNorm(next, i, i + 2);
        } else {
          pushNorm(" ", i, i + 2);
        }
        i += 2;
        continue;
      }
      let j = i + 1;
      while (j < len && /[a-zA-Z*]/.test(slice[j]!)) j++;
      const cmd = slice.slice(i + 1, j);
      // Skip non-prose metadata arguments (`\label{...}`, `\ref{...}`, `\cite{...}`, `\begin{...}`, `\end{...}`)
      if (/^(?:label|ref|eqref|pageref|autoref|cref|Cref|cite|citep|citet|citealp|begin|end|vspace|hspace|includegraphics)$/.test(cmd)) {
        let k = j;
        while (k < len && slice[k] === "[") {
          const close = slice.indexOf("]", k);
          if (close === -1) break;
          k = close + 1;
        }
        if (slice[k] === "{") {
          let depth = 1;
          k++;
          while (k < len && depth > 0) {
            if (slice[k] === "{") depth++;
            else if (slice[k] === "}") depth--;
            k++;
          }
        }
        i = k;
        continue;
      }
      // For formatting wrappers (`\textbf{...}`, `\emph{...}`, `\section{...}`, custom macros),
      // skip just the command name (and optional `[...]`) so the inner brace text flows naturally!
      let k = j;
      while (k < len && slice[k] === "[") {
        const close = slice.indexOf("]", k);
        if (close === -1) break;
        k = close + 1;
      }
      i = k;
      continue;
    }
    if (c === "{" || c === "}") {
      i++;
      continue;
    }
    pushNorm(c, i, i + 1);
    i++;
  }
  return out;
}

function normalizeQuery(text: string): string {
  return text
    .replace(/[\u00ad\u200b]/g, "")
    .replace(/-\s*\n\s*/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Align a PDF text selection onto an exact (or fuzzy) `.tex` character range around `centerLine` (1-based).
 * Falls back cleanly to the target line when macro expansion makes character alignment ambiguous.
 */
export function alignPdfSelectionToTex(
  sourceText: string,
  centerLine: number,
  selectedText: string,
): { anchor: TextQuoteAnchor; startLine: number; endLine: number; from: number; to: number } {
  const starts = computeLineStarts(sourceText);
  const totalLines = starts.length;
  const clampedLine = Math.max(1, Math.min(totalLines, centerLine));

  const query = normalizeQuery(selectedText);
  if (query.length >= 2) {
    const winStartLine = Math.max(1, clampedLine - 6);
    const winEndLine = Math.min(totalLines, clampedLine + 8);
    const winFrom = starts[winStartLine - 1]!;
    const winTo = winEndLine < totalLines ? starts[winEndLine]! - 1 : sourceText.length;
    const slice = sourceText.slice(winFrom, winTo);
    const stream = buildTexVisibleStream(slice, winFrom);
    const haystack = stream.map((c) => c.ch).join("");

    // 1. Exact normalized substring match
    let hitStart = haystack.indexOf(query);
    let hitEnd = hitStart >= 0 ? hitStart + query.length : -1;

    // 2. Fuzzy match (handles `\cite{...}` → `[1]` or custom macros inside a sentence)
    if (hitStart < 0 && query.length >= 4) {
      const maxErrors = Math.min(12, Math.max(1, Math.floor(query.length * 0.25)));
      const matches = approxMatch(haystack, query, maxErrors);
      if (matches.length > 0) {
        matches.sort((a, b) => a.errors - b.errors || a.start - b.start);
        hitStart = matches[0]!.start;
        hitEnd = matches[0]!.end;
      }
    }

    if (hitStart >= 0 && hitEnd > hitStart && hitEnd <= stream.length) {
      const rawFrom = stream[hitStart]!.rawFrom;
      const rawTo = stream[hitEnd - 1]!.rawTo;
      if (rawTo > rawFrom) {
        const anchor = createTextQuoteAnchor(sourceText, rawFrom, rawTo);
        return {
          anchor,
          startLine: anchor.hintStartLine ?? clampedLine,
          endLine: anchor.hintEndLine ?? clampedLine,
          from: rawFrom,
          to: rawTo,
        };
      }
    }
  }

  // Fallback: anchor to the non-empty content of `clampedLine`
  const lineFrom = starts[clampedLine - 1]!;
  const lineTo = clampedLine < totalLines ? starts[clampedLine]! - 1 : sourceText.length;
  const lineText = sourceText.slice(lineFrom, lineTo);
  const trimmedStart = lineFrom + (lineText.length - lineText.trimStart().length);
  const trimmedEnd = lineFrom + lineText.trimEnd().length;
  const from = trimmedEnd > trimmedStart ? trimmedStart : lineFrom;
  const to = trimmedEnd > trimmedStart ? trimmedEnd : Math.min(sourceText.length, lineFrom + Math.max(1, lineText.length));
  const anchor = createTextQuoteAnchor(sourceText, from, to);
  return {
    anchor,
    startLine: anchor.hintStartLine ?? lineNumberAt(starts, from),
    endLine: anchor.hintEndLine ?? lineNumberAt(starts, Math.max(from, to - 1)),
    from,
    to,
  };
}
