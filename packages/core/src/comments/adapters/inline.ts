/**
 * InlineBlockCommentAdapter — stores threads as standalone whole-line block comments placed
 * directly above the target paragraph (docs/architecture.md §4.3.3).
 *
 *   .md : <!-- @ds-comment:start id="c_01" status="open" ... -->
 *         <!-- [human|2026-11-30T10:00:00.000Z|alice] body -->
 *         <!-- @ds-comment:end id="c_01" -->
 *   .tex: % @ds-comment:start id="c_01" ... %
 *         % [agent|2026-11-30T10:00:00.000Z|codex] body
 *         % @ds-comment:end id="c_01"
 *
 * Hard rules: never a mid-line `%` in .tex, never inside verbatim/lstlisting/minted,
 * never inside a fenced code block in .md. Saving strips every block first, then re-inserts
 * each thread above its resolved paragraph, so strip() ∘ insert() is byte-exact.
 */
import { CommentThreadSchema, type CommentSaveResult, type CommentStorageAdapter, type CommentThread, type TextQuoteAnchor } from "../schema.js";

const START_TAG = "@ds-comment:start";
const END_TAG = "@ds-comment:end";
const ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const TEX_VERBATIM = /\\begin\{(verbatim\*?|lstlisting|minted\*?)\}/;
const TEX_VERBATIM_END = /\\end\{(verbatim\*?|lstlisting|minted\*?)\}/;
const MD_FENCE = /^\s*(`{3,}|~{3,})/;

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/\r?\n/g, "&#10;");
}
function unescapeAttr(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&#10;/g, "\n").replace(/&amp;/g, "&");
}

function commentOpen(ext: string): string {
  return ext === ".tex" ? "% " : "<!-- ";
}
function commentClose(ext: string): string {
  return ext === ".tex" ? "" : " -->";
}

interface InlineBlock {
  start: number;
  end: number;
  thread?: CommentThread;
}

function matchStart(line: string): Record<string, string> | undefined {
  const trimmed = line.trim();
  if (!(trimmed.startsWith("<!--") || trimmed.startsWith("%")) || !trimmed.includes(START_TAG)) return undefined;
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z]+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed)) !== null) attrs[m[1]!] = unescapeAttr(m[2]!);
  return attrs;
}

function matchEnd(line: string): string | undefined {
  const trimmed = line.trim();
  if (!(trimmed.startsWith("<!--") || trimmed.startsWith("%")) || !trimmed.includes(END_TAG)) return undefined;
  return /id="([^"]*)"/.exec(trimmed)?.[1];
}

function parseMessage(line: string): { id?: string; role: "human" | "agent"; createdAt: string; author: string; body: string; editedAt?: string } | undefined {
  const trimmed = line.trim().replace(/^(<!--|%)\s*/, "").replace(/\s*-->$/, "");
  const m = /^\[(m_[A-Za-z0-9_]+\|)?([a-z]+)\|([^|]*)\|([^|\]]*)(?:\|([^\]]*))?\]\s?(.*)$/.exec(trimmed);
  if (!m) return undefined;
  const role = m[2];
  if (role !== "human" && role !== "agent") return undefined;
  return { ...(m[1] ? { id: m[1].slice(0, -1) } : {}), role, createdAt: m[3]!, author: m[4]!, body: m[6]!, ...(m[5] ? { editedAt: m[5] } : {}) };
}

/** Find every block in `lines`; a start without end spans only its own line. */
function findBlocks(lines: readonly string[]): InlineBlock[] {
  const blocks: InlineBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    const attrs = matchStart(lines[i]!);
    if (attrs === undefined) continue;
    const id = attrs["id"] ?? "";
    let end = i;
    for (let j = i + 1; j < lines.length; j++) {
      if (matchEnd(lines[j]!) === id) {
        end = j;
        break;
      }
      // A new start or the end of the file closes an unterminated block.
      if (matchStart(lines[j]!) !== undefined) break;
    }
    const messages: Array<{ id: string; author: string; role: "human" | "agent"; body: string; createdAt: string; editedAt?: string }> = [];
    for (let k = i + 1; k < end; k++) {
      const message = parseMessage(lines[k]!);
      if (message) {
        messages.push({ id: message.id ?? `m_${id}_${k - i}`, role: message.role, createdAt: message.createdAt, author: message.author, body: message.body, ...(message.editedAt ? { editedAt: message.editedAt } : {}) });
      } else {
        // Continuation line of a multi-line body.
        const raw = lines[k]!.trim().replace(/^(<!--|%)\s*/, "").replace(/\s*-->$/, "");
        const previous = messages.at(-1);
        if (previous) previous.body += `\n${raw}`;
      }
    }
    let anchor: TextQuoteAnchor | undefined;
    if (attrs["quote"]) {
      anchor = {
        exact: attrs["quote"],
        prefix: attrs["prefix"] ?? "",
        suffix: attrs["suffix"] ?? "",
        ...(attrs["hintStartLine"] ? { hintStartLine: Number(attrs["hintStartLine"]) } : {}),
        ...(attrs["hintEndLine"] ? { hintEndLine: Number(attrs["hintEndLine"]) } : {}),
      };
    }
    const thread = id && ID_PATTERN.test(id)
      ? CommentThreadSchema.safeParse({
        id,
        file: attrs["file"] ?? "",
        scope: attrs["scope"] === "file" ? "file" : "selection",
        anchor,
        status: attrs["status"] === "resolved" ? "resolved" : "open",
        messages,
        updatedAt: attrs["updatedAt"] ?? new Date(0).toISOString(),
      })
      : undefined;
    blocks.push({ start: i, end, thread: thread?.success ? thread.data : undefined });
    i = end;
  }
  return blocks;
}

/** Line indexes (0-based) it is unsafe to insert a comment at: inside a fenced / verbatim region. */
function forbiddenRegions(lines: readonly string[], ext: string): Array<[number, number]> {
  const regions: Array<[number, number]> = [];
  if (ext === ".md") {
    let open = -1;
    let marker = "";
    for (let i = 0; i < lines.length; i++) {
      const m = MD_FENCE.exec(lines[i]!);
      if (!m) continue;
      const fence = m[1]!;
      if (open === -1) {
        open = i;
        marker = fence;
      } else if (fence[0] === marker[0] && fence.length >= marker.length && lines[i]!.trim() === fence) {
        regions.push([open, i]);
        open = -1;
      }
    }
    if (open !== -1) regions.push([open, lines.length - 1]);
  } else {
    let open = -1;
    for (let i = 0; i < lines.length; i++) {
      if (open === -1 && TEX_VERBATIM.test(lines[i]!)) open = i;
      else if (open !== -1 && TEX_VERBATIM_END.test(lines[i]!)) {
        regions.push([open, i]);
        open = -1;
      }
    }
    if (open !== -1) regions.push([open, lines.length - 1]);
  }
  return regions;
}

function inside(regions: ReadonlyArray<readonly [number, number]>, line: number): boolean {
  return regions.some(([a, b]) => line >= a && line <= b);
}

/**
 * First line of the paragraph holding `startLine` (0-based), pushed above any fenced /
 * verbatim region so the block lands on a safe whole-line boundary.
 */
export function insertionLine(lines: readonly string[], startLine: number, ext: string): number {
  const regions = forbiddenRegions(lines, ext);
  let cursor = Math.min(Math.max(startLine, 0), Math.max(0, lines.length - 1));
  // The target sits inside a fenced / verbatim region: the block goes directly above the region.
  const enclosing = regions.find(([a, b]) => cursor >= a && cursor <= b);
  if (enclosing) return enclosing[0];
  // Otherwise walk up to the first line of the paragraph, never crossing into a region above
  // (and, for LaTeX, never above \begin{document}).
  while (cursor > 0 && lines[cursor - 1]!.trim() !== "" && !inside(regions, cursor - 1) && !TEX_DOCUMENT_BEGIN.test(lines[cursor - 1]!)) cursor--;
  return cursor;
}

const TEX_DOCUMENT_BEGIN = /\\begin\{document\}/;

function formatBlock(thread: CommentThread, ext: string): string[] {
  const open = commentOpen(ext);
  const close = commentClose(ext);
  const a = thread.anchor;
  const anchorAttrs: string[] = a
    ? [
      `quote="${escapeAttr(a.exact)}"`,
      `prefix="${escapeAttr(a.prefix)}"`,
      `suffix="${escapeAttr(a.suffix)}"`,
      ...(a.hintStartLine ? [`hintStartLine="${a.hintStartLine}"`] : []),
      ...(a.hintEndLine ? [`hintEndLine="${a.hintEndLine}"`] : []),
    ]
    : [];
  const attrs = [
    `id="${escapeAttr(thread.id)}"`,
    `status="${thread.status}"`,
    `scope="${thread.scope}"`,
    `file="${escapeAttr(thread.file)}"`,
    `updatedAt="${escapeAttr(thread.updatedAt)}"`,
    ...anchorAttrs,
  ].join(" ");
  const out = [`${open}${START_TAG} ${attrs}${close}`];
  for (const message of thread.messages) {
    const bodyLines = message.body.split(/\r?\n/);
    const stamp = `${message.createdAt}|${message.author}${message.editedAt ? `|${message.editedAt}` : ""}`;
    out.push(`${open}[${message.id}|${message.role}|${stamp}] ${bodyLines[0] ?? ""}${close}`);
    for (const extra of bodyLines.slice(1)) out.push(`${open}${extra}${close}`);
  }
  out.push(`${open}${END_TAG} id="${thread.id}"${close}`);
  return out;
}

export class InlineBlockCommentAdapter implements CommentStorageAdapter {
  readonly mode = "inline" as const;

  async load(filePath: string, _docText: string): Promise<CommentThread[]> {
    return this.parse(_docText, filePath);
  }

  /** Parse threads from text (file path only decides the comment syntax). */
  parse(docText: string, filePath: string): CommentThread[] {
    return findBlocks(docText.split("\n")).flatMap((b) => (b.thread ? [b.thread] : []));
  }

  async save(filePath: string, docText: string, threads: CommentThread[]): Promise<CommentSaveResult> {
    return { updatedDocText: this.render(docText, filePath, threads) };
  }

  /** Strip every existing block, then re-insert `threads` (those with a `resolvedRange`) bottom-up. */
  render(docText: string, filePath: string, threads: readonly CommentThread[]): string {
    const ext = extensionOf(filePath);
    const lines = this.strip(docText).split("\n");
    const insertable = threads
      .filter((t) => t.resolvedRange !== undefined && ID_PATTERN.test(t.id))
      .sort((a, b) => (b.resolvedRange!.startLine - a.resolvedRange!.startLine) || (b.resolvedRange!.from - a.resolvedRange!.from));
    for (const thread of insertable) {
      const at = insertionLine(lines, thread.resolvedRange!.startLine - 1, ext);
      lines.splice(at, 0, ...formatBlock(thread, ext));
    }
    return lines.join("\n");
  }

  /** Remove all @ds-comment blocks, leaving the surrounding text byte-identical. */
  strip(docText: string): string {
    const lines = docText.split("\n");
    const blocks = findBlocks(lines);
    const drop = new Set<number>();
    for (const block of blocks) for (let i = block.start; i <= block.end; i++) drop.add(i);
    return lines.filter((_, i) => !drop.has(i)).join("\n");
  }

  /**
   * Function mapping an offset in `strip(docText)` back to the same character in `docText`.
   * Used to resolve anchors on the clean text while reporting ranges on the text the editor shows.
   */
  offsetMapper(docText: string): (strippedOffset: number) => number {
    const lines = docText.split("\n");
    const drop = new Set<number>();
    for (const block of findBlocks(lines)) for (let i = block.start; i <= block.end; i++) drop.add(i);
    const originalStarts = [0];
    for (const line of lines) originalStarts.push(originalStarts.at(-1)! + line.length + 1);
    const strippedStarts = [0];
    const kept: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (drop.has(i)) continue;
      kept.push(i);
      strippedStarts.push(strippedStarts.at(-1)! + lines[i]!.length + 1);
    }
    const starts = strippedStarts;
    return (offset) => {
      let lo = 0;
      let hi = kept.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid]! <= offset) lo = mid;
        else hi = mid - 1;
      }
      const line = Math.max(0, Math.min(lo, kept.length - 1));
      return (originalStarts[kept[line] ?? 0] ?? 0) + (offset - (starts[line] ?? 0));
    };
  }
}

export function extensionOf(filePath: string): ".md" | ".tex" | "" {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return ".md";
  if (lower.endsWith(".tex")) return ".tex";
  return "";
}
