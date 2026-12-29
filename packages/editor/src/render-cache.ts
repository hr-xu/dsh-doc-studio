/**
 * Bounded LRU render & layout-metrics caches shared across CodeMirror Live Preview,
 * Math Preview, Mermaid diagrams, Tables, and Images.
 *
 * Eliminates repeated synchronous KaTeX / Mermaid / Table HTML re-parsing and height
 * collapse/reflow when scrolling back and forth across CM6's virtual viewport.
 */

export interface CacheStats {
  hits: number;
  misses: number;
  evictions: number;
  size: number;
  bytes: number;
}

interface CacheEntry<V> {
  value: V;
  bytes: number;
}

/**
 * O(1) Map-backed bounded LRU cache enforcing both entry count and approximate byte limits.
 */
export class BoundedLruCache<V> {
  private readonly map = new Map<string, CacheEntry<V>>();
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number,
  ) {}

  get size(): number {
    return this.map.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get(key: string): V | undefined {
    const entry = this.map.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    // Promote to MRU end.
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, bytes: number): void {
    // Always charge at least the UTF-16 key footprint so large string keys cannot bypass `maxBytes`.
    const safeBytes = Math.max(1, bytes, key.length * 2);
    const existing = this.map.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.map.delete(key);
    }
    if (safeBytes > this.maxBytes) return;
    this.map.set(key, { value, bytes: safeBytes });
    this.totalBytes += safeBytes;
    while (this.map.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey)!;
      this.map.delete(oldestKey);
      this.totalBytes = Math.max(0, this.totalBytes - oldest.bytes);
      this.evictions += 1;
    }
  }

  delete(key: string): void {
    const existing = this.map.get(key);
    if (!existing) return;
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }

  resetStats(): void {
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
  }

  stats(): CacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      size: this.map.size,
      bytes: this.totalBytes,
    };
  }
}

export interface WidgetMetrics {
  height: number;
  naturalWidth?: number;
  naturalHeight?: number;
}

/** KaTeX rendered HTML cache (512 entries / 6 MiB). */
export const katexHtmlCache = new BoundedLruCache<string>(512, 6 * 1024 * 1024);

/** Mermaid rendered SVG cache (32 diagrams / 8 MiB). */
export const mermaidSvgCache = new BoundedLruCache<string>(32, 8 * 1024 * 1024);

/** Markdown Table rendered HTML cache (128 tables / 4 MiB). */
export const tableHtmlCache = new BoundedLruCache<string>(128, 4 * 1024 * 1024);

/** Measured heights & natural media aspect ratios for stable CM6 `estimatedHeight` (512 entries). */
export const widgetMetricsCache = new BoundedLruCache<WidgetMetrics>(512, 256 * 1024);

/** Stable O(1) signature for a `macros` record (memoized by object identity). */
const macroSigCache = new WeakMap<Record<string, string>, string>();

export function macroSignature(macros?: Record<string, string>): string {
  if (!macros) return "";
  const cached = macroSigCache.get(macros);
  if (cached !== undefined) return cached;
  const keys = Object.keys(macros).sort();
  const sig = keys.map((k) => `${k}=${macros[k]}`).join("\x1f");
  macroSigCache.set(macros, sig);
  return sig;
}

/** Compact collision-resistant dual-FNV-1a key so caches never retain raw Data URLs or large markdown blocks. */
export function shortHashKey(prefix: string, raw: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i & 0xff) << 8);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${prefix}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}:${raw.length}`;
}

/**
 * Single-pass SVG ID scoping for cached Mermaid diagrams mounted multiple times concurrently.
 * Rewrites `id="..."`, `url(#...)`, `href`/`xlink:href="#..."`, `aria-labelledby`/`aria-describedby`,
 * AND `#id` CSS selectors inside `<style>...</style>` blocks (critical for Mermaid 12.x root-scoped CSS).
 */
export function scopeSvgIds(svg: string, scopePrefix: string): string {
  const ids = new Set<string>();
  const idRe = /\bid="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = idRe.exec(svg)) !== null) {
    if (m[1]) ids.add(m[1]);
  }
  if (ids.size === 0) return svg;

  const rewriteStyleBody = (body: string): string =>
    body.replace(
      /url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)|#([A-Za-z_][A-Za-z0-9_-]*)/g,
      (full, q: string | undefined, urlId: string | undefined, cssId: string | undefined) => {
        if (urlId !== undefined) {
          return ids.has(urlId) ? `url(${q ?? ""}#${scopePrefix}-${urlId}${q ?? ""})` : full;
        }
        if (cssId !== undefined) {
          return ids.has(cssId) ? `#${scopePrefix}-${cssId}` : full;
        }
        return full;
      },
    );

  const rewriteMarkup = (chunk: string): string =>
    chunk.replace(
      /\b(id|href|xlink:href|aria-labelledby|aria-describedby)="([^"]+)"|url\(\s*(['"]?)#([^)'"\s]+)\3\s*\)/g,
      (
        full,
        attr: string | undefined,
        val: string | undefined,
        q: string | undefined,
        urlId: string | undefined,
      ) => {
        if (urlId !== undefined) {
          return ids.has(urlId) ? `url(${q ?? ""}#${scopePrefix}-${urlId}${q ?? ""})` : full;
        }
        if (!attr || val === undefined) return full;
        if (attr === "id") {
          return ids.has(val) ? `id="${scopePrefix}-${val}"` : full;
        }
        if (attr === "href" || attr === "xlink:href") {
          if (val.startsWith("#") && ids.has(val.slice(1))) {
            return `${attr}="#${scopePrefix}-${val.slice(1)}"`;
          }
          return full;
        }
        // Space-separated IDREF list (`aria-labelledby`, `aria-describedby`)
        const parts = val.split(/\s+/).map((tok) => (ids.has(tok) ? `${scopePrefix}-${tok}` : tok));
        return `${attr}="${parts.join(" ")}"`;
      },
    );

  const styleRe = /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi;
  let out = "";
  let last = 0;
  let sm: RegExpExecArray | null;
  while ((sm = styleRe.exec(svg)) !== null) {
    if (sm.index > last) out += rewriteMarkup(svg.slice(last, sm.index));
    out += sm[1]! + rewriteStyleBody(sm[2]!) + sm[3]!;
    last = sm.index + sm[0].length;
  }
  if (last < svg.length) out += rewriteMarkup(svg.slice(last));
  return out;
}
