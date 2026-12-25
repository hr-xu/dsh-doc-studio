/**
 * Comment data model shared by the DSH Host, the stdio MCP server and the editor.
 * Wire-compatible with docs/architecture.md §4.3.1 (plus the runtime `resolvedRange`).
 */
import { z } from "zod";

/** Scale-independent normalized `[0..1]` rectangle on a PDF page (origin top-left). */
export const PdfRectSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().min(0).max(1),
  h: z.number().min(0).max(1),
});

/** Optional PDF visual hint stored alongside a `.tex` anchor (for PDF word/region overlays). */
export const PdfAnchorHintSchema = z.object({
  page: z.number().int().positive(),
  rects: z.array(PdfRectSchema),
  kind: z.enum(["text", "region"]),
  /** PDF build version (`mtime-size`) at creation time; stale hints fall back to live SyncTeX rects. */
  pdfVersion: z.string().optional(),
});

/** W3C TextQuoteSelector-style anchor resolved against the raw plain text (`exact: ""` marks an insertion point). */
export const TextQuoteAnchorSchema = z.object({
  exact: z.string(),
  prefix: z.string(),
  suffix: z.string(),
  hintStartOffset: z.number().int().nonnegative().optional(),
  hintStartLine: z.number().int().positive().optional(),
  hintEndLine: z.number().int().positive().optional(),
  pdfHint: PdfAnchorHintSchema.optional(),
});
export type TextQuoteAnchor = z.infer<typeof TextQuoteAnchorSchema>;

export const CommentMessageSchema = z.object({
  id: z.string().min(1),
  author: z.string().min(1),
  role: z.enum(["human", "agent"]),
  body: z.string(),
  createdAt: z.string(),
  /** Set when a human edited the body afterwards. */
  editedAt: z.string().optional(),
});
export type CommentMessage = z.infer<typeof CommentMessageSchema>;

/** Latest resolved span of an anchor; offsets are UTF-16 indices into the current doc text. */
export const ResolvedRangeSchema = z.object({
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
});
export type ResolvedRange = z.infer<typeof ResolvedRangeSchema>;

export const CommentThreadSchema = z.object({
  id: z.string().min(1),
  file: z.string().min(1),
  scope: z.enum(["selection", "file"]),
  anchor: TextQuoteAnchorSchema.optional(),
  status: z.enum(["open", "resolved"]),
  /** Runtime only: fuzzy anchoring failed; never persisted as authoritative. */
  orphaned: z.boolean().optional(),
  resolvedRange: ResolvedRangeSchema.optional(),
  messages: z.array(CommentMessageSchema),
  updatedAt: z.string(),
});
export type CommentThread = z.infer<typeof CommentThreadSchema>;

/**
 * Highlighter mark:
 *  - Reference signals (persistent attributes of the text):
 *    - `keep`: hard constraint — the wording must survive verbatim.
 *    - `like`: style preference — keep it and write new text in this voice.
 *    - `note`: attention — keep the detail accurate; mention it when a change touches it.
 *  - Actionable rewrite flags (auto-cleared once the passage is rewritten and accepted):
 *    - `ai_tone`: sounds overly AI-generated / cliché / stiff — rewrite naturally and concretely (align with `like` marks when present).
 *    - `rewrite`: awkward, weak or poorly written — rewrite for clarity, flow and substance.
 */
export const MarkKindSchema = z.enum(["keep", "like", "note", "ai_tone", "rewrite"]);
export type MarkKind = z.infer<typeof MarkKindSchema>;
export const MARK_KINDS: readonly MarkKind[] = ["keep", "like", "note", "ai_tone", "rewrite"];
export const ACTIONABLE_MARK_KINDS: readonly MarkKind[] = ["ai_tone", "rewrite"];
export const REFERENCE_MARK_KINDS: readonly MarkKind[] = ["keep", "like", "note"];
export function isActionableMarkKind(kind: MarkKind): boolean {
  return kind === "ai_tone" || kind === "rewrite";
}
export const MARK_LABELS: Record<MarkKind, string> = {
  keep: "保留",
  like: "佳作",
  note: "留意",
  ai_tone: "AI 味重",
  rewrite: "需重写",
};
/** Short machine-facing gloss of each kind, used in prompts and tool output. */
export const MARK_MEANINGS: Record<MarkKind, string> = {
  keep: "must stay verbatim; never reword, shorten or move it unless the human explicitly asks",
  like: "a style the human likes; keep it and match its voice when writing nearby text",
  note: "a detail the human cares about; keep it accurate and say so when a change touches it",
  ai_tone: "sounds overly AI-generated (cliché, stiff, inflated or formulaic); rewrite to sound natural, specific and human, matching any 'like' passages",
  rewrite: "poorly phrased, awkward or weak; diagnose the issue and rewrite cleanly (following the optional note when present)",
};
export const MarkNoteMaxLength = 500;

export const MarkSchema = z.object({
  id: z.string().min(1),
  /** Workspace-relative path. */
  file: z.string().min(1),
  kind: MarkKindSchema,
  anchor: TextQuoteAnchorSchema.extend({ exact: z.string().min(1) }),
  originalQuote: z.string().min(1).optional(),
  candidate: z.object({ quote: z.string(), range: ResolvedRangeSchema }).optional(),
  /** Optional one-line reason from the human; the most valuable part for a model. */
  note: z.string().max(MarkNoteMaxLength).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Runtime only: fuzzy anchoring failed. */
  orphaned: z.boolean().optional(),
  /** Runtime only: latest resolved span in the current document text. */
  resolvedRange: ResolvedRangeSchema.optional(),
});
export type Mark = z.infer<typeof MarkSchema>;

export type StorageMode = "sidecar" | "inline";
export const StorageModeSchema = z.enum(["sidecar", "inline"]);
export const ThreadStatusSchema = z.enum(["open", "resolved"]);
export const ListStatusSchema = z.enum(["open", "resolved", "all"]);

/** What a storage driver returns after persisting threads against a document. */
export interface CommentSaveResult {
  /** Only the inline driver returns the rewritten body; the sidecar driver leaves the document untouched. */
  updatedDocText?: string;
}

/** Storage driver contract; both drivers persist the same `CommentThread[]`. */
export interface CommentStorageAdapter {
  readonly mode: StorageMode;
  load(filePath: string, docText: string): Promise<CommentThread[]>;
  save(filePath: string, docText: string, threads: CommentThread[]): Promise<CommentSaveResult>;
}

/** Shape persisted in a sidecar JSON file. */
export const SidecarFileSchema = z.object({
  version: z.literal(1),
  file: z.string(),
  threads: z.array(CommentThreadSchema),
  /** Highlighter marks. Absent in files written before marks existed; optional so those still parse. */
  marks: z.array(MarkSchema).optional(),
});
export type SidecarFile = z.infer<typeof SidecarFileSchema>;

export const PLUGIN_NAME = "dsh-doc-studio";
export const API_PREFIX = "/api/doc-studio";
export const SIDECAR_DIR = ".ds-comments";
export const SUPPORTED_EXTENSIONS = [".md", ".markdown", ".tex"] as const;
export const CORE_VERSION = "0.1.0";
