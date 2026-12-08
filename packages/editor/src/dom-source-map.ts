import { lineStartsOf, visibleMap, type RawRange } from "./markdown-source-map.js";

export interface DomRawPoint {
  raw: number;
  rawEnd?: number;
  node: Text;
  offset: number;
}

const SKIP_SELECTOR = ".katex, .ds-mermaid, .ds-mermaid-loading, .ds-mermaid-error, script, style, input";

/** Pair every visible source character of a block with its text-node position in the rendered DOM. */
export function buildDomSourceMap(article: HTMLElement, doc: string): DomRawPoint[] {
  const points: DomRawPoint[] = [];
  // outermost blocks only (nested blocks' text is included through their ancestor)
  const blocks = Array.from(article.querySelectorAll<HTMLElement>("[data-source-lines]")).filter((el) => !el.parentElement?.closest("[data-source-lines]"));
  const starts = lineStartsOf(doc);
  for (const block of blocks) {
    const [s, e] = (block.dataset.sourceLines ?? "").split(":").map(Number);
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
    const vis = visibleMap(doc, s, e, starts).filter((c) => !/\s/.test(c.ch));
    // text nodes of the block, skipping rendered math / diagrams
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => (node.parentElement?.closest(SKIP_SELECTOR) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    const nodes: Text[] = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if ((n as Text).textContent && (n as Text).textContent!.trim()) nodes.push(n as Text);
    let vi = 0;
    let ni = 0;
    let ci = 0;
    let stalled = 0;
    while (vi < vis.length && ni < nodes.length) {
      const node = nodes[ni]!;
      const text = node.textContent ?? "";
      if (ci >= text.length) {
        ni++;
        ci = 0;
        continue;
      }
      const ch = text[ci]!;
      if (/\s/.test(ch)) {
        ci++;
        continue;
      }
      if (ch === vis[vi]!.ch) {
        points.push({ raw: vis[vi]!.raw, rawEnd: vis[vi]!.rawEnd, node, offset: ci });
        vi++;
        ci++;
        stalled = 0;
        continue;
      }
      // resync: advance the DOM side for a bounded number of characters (e.g. rendered tokens we do not model)
      stalled++;
      if (stalled > 40) break;
      ci++;
    }
  }
  return points;
}

/** Binary search: first mapped point with raw offset >= `raw` (the points are sorted by raw). */
export function pointAtRaw(points: DomRawPoint[], raw: number): DomRawPoint | undefined {
  return points[firstMappedIndex(points, raw)];
}

function firstMappedIndex(points: DomRawPoint[], raw: number): number {
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid]!.raw < raw) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function domRangeOf(points: DomRawPoint[], from: number, to: number): Range | null {
  const first = pointAtRaw(points, from);
  const last = points[firstMappedIndex(points, to) - 1];
  if (!first || !last || first.raw >= to || last.raw < from) return null;
  const range = document.createRange();
  try {
    range.setStart(first.node, first.offset);
    range.setEnd(last.node, Math.min(last.offset + 1, last.node.textContent?.length ?? last.offset + 1));
  } catch {
    return null;
  }
  return range;
}

/** DOM ranges are ordered even when the user drags backwards. Require a complete
 * match so an unmapped fragment never silently attaches to identical text elsewhere. */
export function sourceRangeForSelection(points: readonly DomRawPoint[], range: Range): RawRange | null {
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const point = points[mid]!;
    if (range.comparePoint(point.node, point.offset) < 0) lo = mid + 1;
    else hi = mid;
  }
  const first = points[lo];
  if (!first) return null;
  let last: DomRawPoint | undefined;
  const chars: string[] = [];
  for (let i = lo; i < points.length; i++) {
    const p = points[i]!;
    if (range.comparePoint(p.node, p.offset + 1) > 0) break;
    chars.push(p.node.data[p.offset]!);
    last = p;
  }
  if (!last || chars.join("") !== range.toString().replace(/\s/g, "")) return null;
  return { from: first.raw, to: last.rawEnd ?? last.raw + 1 };
}

