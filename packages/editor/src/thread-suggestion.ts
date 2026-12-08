import type { CommentThread } from "./types.js";

export interface ThreadSuggestion { original: string; replacement: string }

/** Machine-readable attachment to an ordinary AI reply. The prose before the
 * fenced block stays readable in clients that do not display review actions. */
export function readSuggestion(body: string): { text: string; edit: ThreadSuggestion } | null {
  const match = /(?:^|\n)```doc-studio-suggestion\r?\n([\s\S]*?)\r?\n```\s*$/.exec(body);
  if (!match) return null;
  try {
    const edit: unknown = JSON.parse(match[1]!);
    if (!edit || typeof edit !== "object" || !("original" in edit) || !("replacement" in edit)) return null;
    const { original, replacement } = edit;
    if (typeof original !== "string" || !original.length || typeof replacement !== "string" || original === replacement) return null;
    return { text: body.slice(0, match.index).trim(), edit: { original, replacement } };
  } catch { return null; }
}

/** Only use a unique verbatim match in the current thread's source range. */
export function proposedDocument(doc: string, thread: CommentThread, edit: ThreadSuggestion): string | null {
  if (thread.scope === "selection" && (thread.orphaned || !thread.resolvedRange)) return null;
  const from = thread.scope === "file" ? 0 : thread.resolvedRange!.from;
  const to = thread.scope === "file" ? doc.length : thread.resolvedRange!.to;
  const region = doc.slice(from, to);
  const offset = region.indexOf(edit.original);
  if (offset < 0 || region.indexOf(edit.original, offset + 1) !== -1) return null;
  const at = from + offset;
  return doc.slice(0, at) + edit.replacement + doc.slice(at + edit.original.length);
}
