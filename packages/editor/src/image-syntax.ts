/**
 * Pure image syntax helpers shared by Live Preview (`md-live-preview.ts`) and
 * Preview mode (`ReadOnlyView.tsx`):
 *
 *  - CommonMark refuses unescaped spaces inside `![alt](dest)` unless wrapped in `<...>`,
 *    which breaks Typora / Obsidian image paths like
 *    `![img](/Users/.../Application Support/typora-user-images/foo.png)`.
 *  - Preview mode keeps `html: false` for XSS safety, so Typora's `<img src="..." style="zoom:50%" />`
 *    would otherwise render as literal escaped text.
 *
 * These helpers parse both forms strictly, linearly (bounded O(n) even on adversarial lines),
 * and safely (allowlisted schemes/extensions and numeric-only `width` / `zoom` hints — never raw HTML or arbitrary CSS).
 */

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif|bmp|ico|svg)$/i;
const UPLOAD_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif|bmp)$/i;
const TEX_UNSAFE_IMAGE_EXT_RE = /\.(?:webp|avif|svg|gif)$/i;
const UPLOAD_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/bmp",
]);
export const MAX_IMAGE_UPLOAD_BYTES = 20 * 1024 * 1024;
/** Upper bounds to prevent quadratic fallback scanning on degenerate/minified lines. */
export const MAX_FALLBACK_LINE_CHARS = 20_000;
export const MAX_IMAGE_TOKEN_CHARS = 4_096;
export const MAX_FALLBACK_IMAGES_PER_LINE = 128;

const SAFE_REMOTE_IMAGE_RE = /^(?:https?:\/\/\S+|data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+)$/i;
const DANGEROUS_SCHEME_RE = /^(?:javascript|vbscript|data):/i;

export interface ParsedHtmlImg {
  src: string;
  alt: string;
  /** Validated CSS width hint from `width` attribute or `style="width: ..."` (e.g. `"50%"` or `"420px"`). */
  widthHint?: string;
  /** Validated CSS zoom hint from Typora `style="zoom: 50%;"` (scales intrinsic size without enlarging small icons). */
  zoomHint?: string;
}

export interface FallbackImageMatch {
  from: number;
  to: number;
  src: string;
  alt: string;
  widthHint?: string;
  zoomHint?: string;
  kind: "markdown" | "html";
}

function decodeBasicEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

/**
 * Extract the image destination path/URL from inside `![alt](...)`:
 *  - Unwraps `<...>` (dropping any optional trailing title after `>`).
 *  - Strips an optional trailing quoted title (` "title"` or ` 'title'`) while keeping
 *    unescaped spaces inside the path intact.
 */
export function parseMarkdownImageDest(rawDest: string): string {
  const trimmed = rawDest.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("<")) {
    const close = trimmed.indexOf(">");
    if (close > 1) return trimmed.slice(1, close).trim();
  }
  return trimmed.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "").trim();
}

/**
 * Returns true when `src` is a safe image URL or a local path with a known image extension.
 * Rejects dangerous URI schemes (`javascript:`, `vbscript:`, non-image `data:`).
 */
export function looksLikeImageSrc(src: string): boolean {
  const clean = src.trim().replace(/^<|>$/g, "");
  if (!clean) return false;
  if (SAFE_REMOTE_IMAGE_RE.test(clean)) return true;
  if (DANGEROUS_SCHEME_RE.test(clean)) return false;
  const pathPart = clean.split(/[?#]/, 1)[0] ?? "";
  return IMAGE_EXT_RE.test(pathPart);
}

function formatClampedWidth(value: number, unit: "%" | "px"): string | undefined {
  if (!Number.isFinite(value) || value <= 0) return undefined;
  if (unit === "%") {
    const clamped = Math.min(100, Math.max(1, Math.round(value * 100) / 100));
    return `${clamped}%`;
  }
  const clamped = Math.min(4096, Math.max(1, Math.round(value)));
  return `${clamped}px`;
}

function formatClampedZoom(percent: number): string | undefined {
  if (!Number.isFinite(percent) || percent <= 0) return undefined;
  const clamped = Math.min(200, Math.max(5, Math.round(percent * 100) / 100));
  return `${clamped}%`;
}

/**
 * Strictly extract safe numeric `width` and `zoom` hints separately so Typora's
 * `style="zoom:50%"` scales intrinsic image size instead of stretching small icons to 50% container width.
 */
export function parseSafeImageSizing(
  widthAttr?: string | null,
  styleAttr?: string | null,
): { widthHint?: string; zoomHint?: string } {
  let widthHint: string | undefined;
  let zoomHint: string | undefined;
  if (styleAttr) {
    const styleWidth = /(?:^|;)\s*width\s*:\s*(\d+(?:\.\d+)?)\s*(%|px)\s*(?:;|$)/i.exec(styleAttr);
    if (styleWidth) {
      widthHint = formatClampedWidth(Number(styleWidth[1]), styleWidth[2]!.toLowerCase() as "%" | "px");
    }
    const styleZoomPct = /(?:^|;)\s*zoom\s*:\s*(\d+(?:\.\d+)?)\s*%\s*(?:;|$)/i.exec(styleAttr);
    if (styleZoomPct) {
      zoomHint = formatClampedZoom(Number(styleZoomPct[1]));
    } else {
      const styleZoomDec = /(?:^|;)\s*zoom\s*:\s*(\d+(?:\.\d+)?)\s*(?:;|$)/i.exec(styleAttr);
      if (styleZoomDec) {
        const ratio = Number(styleZoomDec[1]);
        if (Number.isFinite(ratio) && ratio > 0 && ratio <= 2) {
          zoomHint = formatClampedZoom(ratio * 100);
        }
      }
    }
  }
  if (!widthHint && widthAttr) {
    const w = widthAttr.trim();
    const match = /^(\d+(?:\.\d+)?)\s*(%|px)?$/i.exec(w);
    if (match) {
      const unit = (match[2]?.toLowerCase() as "%" | "px" | undefined) ?? "px";
      widthHint = formatClampedWidth(Number(match[1]), unit);
    }
  }
  return {
    ...(widthHint ? { widthHint } : {}),
    ...(zoomHint ? { zoomHint } : {}),
  };
}

/** Backwards-compatible width/zoom hint helper. */
export function parseSafeWidthHint(widthAttr?: string | null, styleAttr?: string | null): string | undefined {
  const { widthHint, zoomHint } = parseSafeImageSizing(widthAttr, styleAttr);
  return widthHint ?? zoomHint;
}

/** Build validated inline CSS string for an `<img>` element from `widthHint` / `zoomHint`. */
export function buildSafeImageStyle(widthHint?: string, zoomHint?: string): string | undefined {
  const parts: string[] = [];
  if (widthHint) parts.push(`width: ${widthHint}`);
  if (zoomHint) parts.push(`zoom: ${zoomHint}`);
  if (parts.length === 0) return undefined;
  parts.push("max-width: 100%");
  return `${parts.join("; ")};`;
}

/**
 * Parse a single `<img ...>` tag safely without executing HTML or forwarding event attributes.
 */
export function parseHtmlImgTag(tag: string): ParsedHtmlImg | null {
  if (!/^<img(?:\s|\/?>)/i.test(tag) || !tag.endsWith(">")) return null;
  const inner = tag.slice(4, tag.endsWith("/>") ? -2 : -1);
  const attrs = new Map<string, string>();
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(inner)) !== null) {
    const name = m[1]!.toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? "";
    if (!attrs.has(name)) attrs.set(name, decodeBasicEntities(val));
  }
  const rawSrc = attrs.get("src")?.trim() ?? "";
  if (!rawSrc || !looksLikeImageSrc(rawSrc)) return null;
  const alt = attrs.get("alt") ?? "";
  const { widthHint, zoomHint } = parseSafeImageSizing(attrs.get("width"), attrs.get("style"));
  return {
    src: rawSrc,
    alt,
    ...(widthHint ? { widthHint } : {}),
    ...(zoomHint ? { zoomHint } : {}),
  };
}

/**
 * Match a Typora-style `![alt](dest)` starting at `start` within `text` (single line, bounded length).
 * Supports unescaped spaces and balanced parentheses inside `dest` (e.g. `img (1).png`).
 */
export function matchMarkdownImageAt(
  text: string,
  start: number,
  maxPos: number = text.length,
): { end: number; alt: string; rawDest: string; src: string } | null {
  if (start + 4 > maxPos || text.charCodeAt(start) !== 33 /* ! */ || text.charCodeAt(start + 1) !== 91 /* [ */) {
    return null;
  }
  const bound = Math.min(maxPos, start + MAX_IMAGE_TOKEN_CHARS);
  let i = start + 2;
  let closeBracket = -1;
  while (i < bound) {
    const ch = text.charCodeAt(i);
    if (ch === 10 || ch === 13) return null;
    if (ch === 92 /* \ */) {
      i += 2;
      continue;
    }
    if (ch === 93 /* ] */) {
      closeBracket = i;
      break;
    }
    i++;
  }
  if (closeBracket === -1 || closeBracket + 1 >= bound || text.charCodeAt(closeBracket + 1) !== 40 /* ( */) {
    return null;
  }

  let j = closeBracket + 2;
  let parenDepth = 0;
  let closeParen = -1;
  while (j < bound) {
    const ch = text.charCodeAt(j);
    if (ch === 10 || ch === 13) return null;
    if (ch === 92 /* \ */) {
      j += 2;
      continue;
    }
    if (ch === 40 /* ( */) {
      parenDepth += 1;
    } else if (ch === 41 /* ) */) {
      if (parenDepth === 0) {
        closeParen = j;
        break;
      }
      parenDepth -= 1;
    }
    j++;
  }
  if (closeParen === -1) return null;

  const alt = text.slice(start + 2, closeBracket);
  const rawDest = text.slice(closeBracket + 2, closeParen);
  const src = parseMarkdownImageDest(rawDest);
  if (!src || !looksLikeImageSrc(src)) return null;
  return { end: closeParen + 1, alt, rawDest, src };
}

/**
 * Match a single-line `<img ...>` tag starting at `start` within `text` (bounded length).
 */
export function matchHtmlImgAt(
  text: string,
  start: number,
  maxPos: number = text.length,
): ({ end: number } & ParsedHtmlImg) | null {
  if (start + 5 > maxPos || text.charCodeAt(start) !== 60 /* < */) return null;
  const prefix = text.slice(start, Math.min(maxPos, start + 5)).toLowerCase();
  if (!prefix.startsWith("<img") || (prefix.length > 4 && !/\s/.test(prefix[4]!))) return null;

  const bound = Math.min(maxPos, start + MAX_IMAGE_TOKEN_CHARS);
  let i = start + 4;
  let quote: number | null = null;
  let closeAngle = -1;
  while (i < bound) {
    const ch = text.charCodeAt(i);
    if (ch === 10 || ch === 13) return null;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === 34 /* " */ || ch === 39 /* ' */) {
      quote = ch;
    } else if (ch === 62 /* > */) {
      closeAngle = i;
      break;
    }
    i++;
  }
  if (closeAngle === -1) return null;
  const parsed = parseHtmlImgTag(text.slice(start, closeAngle + 1));
  if (!parsed) return null;
  return { end: closeAngle + 1, ...parsed };
}

/**
 * Scan one line of Markdown text for fallback images (unescaped-space `![alt](dest)`
 * and safe `<img ...>` tags) in guaranteed linear time.
 * Callers should skip ranges already owned by AST `Image`, `InlineCode`, `CodeBlock`, `FencedCode`, or math nodes.
 */
export function scanFallbackImagesOnLine(lineText: string): FallbackImageMatch[] {
  const len = lineText.length;
  if (len === 0 || len > MAX_FALLBACK_LINE_CHARS) return [];
  const lastCloseParen = lineText.lastIndexOf(")");
  const lastCloseAngle = lineText.lastIndexOf(">");
  const canHaveMd = lastCloseParen !== -1 && lineText.includes("![");
  const canHaveHtml = lastCloseAngle !== -1 && /<img\s/i.test(lineText);
  if (!canHaveMd && !canHaveHtml) return [];

  const matches: FallbackImageMatch[] = [];
  let i = 0;
  let nextCloseBracket = canHaveMd ? lineText.indexOf("]") : -1;
  let nextCloseAngle = canHaveHtml ? lineText.indexOf(">") : -1;

  while (i < len && matches.length < MAX_FALLBACK_IMAGES_PER_LINE) {
    const ch = lineText.charCodeAt(i);
    if (ch === 92 /* \ */) {
      i += 2;
      continue;
    }
    if (canHaveMd && ch === 33 /* ! */ && i + 1 < len && lineText.charCodeAt(i + 1) === 91 /* [ */) {
      if (i > lastCloseParen) {
        i += 2;
        continue;
      }
      if (nextCloseBracket !== -1 && nextCloseBracket < i + 2) {
        nextCloseBracket = lineText.indexOf("]", i + 2);
      }
      if (nextCloseBracket === -1) {
        // No `]` remains anywhere later on this line — skip directly to next token type or end.
        i += 2;
        continue;
      }
      const m = matchMarkdownImageAt(lineText, i, len);
      if (m) {
        matches.push({ from: i, to: m.end, src: m.src, alt: m.alt, kind: "markdown" });
        i = m.end;
        continue;
      }
    } else if (canHaveHtml && ch === 60 /* < */) {
      if (i > lastCloseAngle) {
        i += 1;
        continue;
      }
      if (nextCloseAngle !== -1 && nextCloseAngle < i + 4) {
        nextCloseAngle = lineText.indexOf(">", i + 4);
      }
      if (nextCloseAngle === -1) {
        i += 1;
        continue;
      }
      const m = matchHtmlImgAt(lineText, i, len);
      if (m) {
        matches.push({
          from: i,
          to: m.end,
          src: m.src,
          alt: m.alt,
          ...(m.widthHint ? { widthHint: m.widthHint } : {}),
          ...(m.zoomHint ? { zoomHint: m.zoomHint } : {}),
          kind: "html",
        });
        i = m.end;
        continue;
      }
    }
    i++;
  }
  return matches;
}

/** Returns true when a pasted or dropped `File` is a supported uploadable image. */
export function isSupportedImageFile(file: { type?: string; name?: string } | null | undefined): boolean {
  if (!file) return false;
  const mime = (file.type ?? "").trim().toLowerCase().split(";")[0] ?? "";
  if (mime) {
    if (UPLOAD_IMAGE_MIMES.has(mime)) return true;
    // If the browser reports an explicit non-generic MIME that isn't an image, reject it.
    if (mime !== "application/octet-stream") return false;
  }
  const name = (file.name ?? "").trim();
  return Boolean(name && UPLOAD_IMAGE_EXT_RE.test(name));
}

/**
 * Inspect a `DataTransfer` during `dragover` without reading file contents.
 * Returns `false` when the browser exposes non-image file MIME types exclusively;
 * returns `true` when at least one image item exists or when the browser hides MIME types during dragover.
 */
export function hasDragImageCandidate(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false;
  const hasFilesType = dt.types ? Array.from(dt.types).includes("Files") : Boolean(dt.files && dt.files.length > 0);
  if (!hasFilesType) return false;
  if (dt.items && dt.items.length > 0) {
    let sawFileItem = false;
    let sawUnknownType = false;
    for (let i = 0; i < dt.items.length; i++) {
      const item = dt.items[i];
      if (!item || item.kind !== "file") continue;
      sawFileItem = true;
      const mime = (item.type ?? "").trim().toLowerCase().split(";")[0] ?? "";
      if (!mime || mime === "application/octet-stream") {
        sawUnknownType = true;
      } else if (UPLOAD_IMAGE_MIMES.has(mime)) {
        return true;
      }
    }
    if (sawFileItem) return sawUnknownType;
  }
  return true;
}

function collectTransferFiles(dt: DataTransfer | null | undefined): { images: File[]; skippedCount: number } {
  if (!dt) return { images: [], skippedCount: 0 };
  const all: File[] = [];
  const seen = new Set<File>();
  if (dt.items && dt.items.length > 0) {
    for (let i = 0; i < dt.items.length; i++) {
      const item = dt.items[i];
      if (!item || item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file && !seen.has(file)) {
        seen.add(file);
        all.push(file);
      }
    }
  }
  if (all.length === 0 && dt.files && dt.files.length > 0) {
    for (let i = 0; i < dt.files.length; i++) {
      const file = dt.files[i];
      if (file && !seen.has(file)) {
        seen.add(file);
        all.push(file);
      }
    }
  }
  const images: File[] = [];
  let skippedCount = 0;
  for (const f of all) {
    if (isSupportedImageFile(f)) images.push(f);
    else skippedCount += 1;
  }
  return { images, skippedCount };
}

function normalizeClipboardNameCandidate(raw: string): string {
  let text = raw.trim();
  if (/^file:\/\//i.test(text)) {
    text = text.replace(/^file:\/\//i, "");
  }
  try {
    text = decodeURIComponent(text);
  } catch {
    // keep raw text when not valid percent-encoding
  }
  return text.split(/[\\/]/).pop()?.trim() ?? text;
}

/**
 * Extract image files from a clipboard paste event while avoiding false positives when
 * copying rich prose (e.g. Word/web pages that attach a fallback PNG thumbnail alongside text).
 * Allows macOS Finder / Windows Explorer image file copies whose `text/plain` lists filenames or `file://` URLs.
 */
export function extractPastedImageFiles(clipboard: DataTransfer | null | undefined): File[] {
  const { images } = collectTransferFiles(clipboard);
  if (images.length === 0 || !clipboard) return [];
  const plain = (typeof clipboard.getData === "function" ? clipboard.getData("text/plain") : "").trim();
  if (!plain) return images;
  const names = new Set(images.map((f) => f.name.trim()).filter(Boolean));
  if (names.size === 0) return [];
  const lines = plain
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return images;
  const allMatchImageNames = lines.every((line) => {
    const base = normalizeClipboardNameCandidate(line);
    return names.has(line) || names.has(base);
  });
  return allMatchImageNames ? images : [];
}

/** Inspect dropped files, returning uploadable images plus count of skipped non-image files. */
export function inspectDroppedFiles(dt: DataTransfer | null | undefined): { images: File[]; skippedCount: number } {
  return collectTransferFiles(dt);
}

/** Extract uploadable image files from a drag-and-drop `DataTransfer`. */
export function extractDroppedImageFiles(dt: DataTransfer | null | undefined): File[] {
  return collectTransferFiles(dt).images;
}

/**
 * Compute the LaTeX `\includegraphics` path relative to the TeX project's `rootFile`
 * directory (so pasting into a subfile like `chapters/results.tex` emits
 * `chapters/.assets/image-xxx.png` instead of `.assets/image-xxx.png`).
 */
export function computeTexImagePath(
  workspaceRelPath: string,
  rootFile?: string | null,
  fallbackRelPath?: string,
): string {
  const target = workspaceRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!target) return fallbackRelPath ?? "";
  if (!rootFile) return fallbackRelPath ?? target;
  const normalizedRoot = rootFile.replace(/\\/g, "/").replace(/^\/+/, "");
  const rootParts = normalizedRoot.split("/");
  rootParts.pop(); // root directory parts
  const targetParts = target.split("/");
  let common = 0;
  while (common < rootParts.length && common < targetParts.length - 1 && rootParts[common] === targetParts[common]) {
    common += 1;
  }
  const up = rootParts.slice(common).map(() => "..");
  const down = targetParts.slice(common);
  return [...up, ...down].join("/") || fallbackRelPath || target;
}

/** Returns true for image extensions that standard pdfLaTeX / XeLaTeX engines typically cannot include directly. */
export function isTexEngineUnsafeImageExt(path: string): boolean {
  return TEX_UNSAFE_IMAGE_EXT_RE.test(path.trim());
}

/** Build the Markdown or LaTeX snippet for one or more uploaded `.assets/...` paths. */
export function buildInsertedImageSnippet(kind: "md" | "tex", relPaths: readonly string[]): string {
  if (kind === "tex") {
    return relPaths.map((p) => `\\includegraphics[width=\\linewidth]{${p}}`).join("\n\n");
  }
  return relPaths.map((p) => `![](${p})`).join("\n\n");
}
