/**
 * Comment data model shared by the DSH Host, the stdio MCP server and the editor.
 * Wire-compatible with docs/architecture.md §4.3.1 (plus the runtime `resolvedRange`).
 */
import { z } from "zod";

/** W3C TextQuoteSelector-style anchor resolved against the raw plain text. */
export const TextQuoteAnchorSchema = z.object({
  exact: z.string().min(1),
  prefix: z.string(),
  suffix: z.string(),
  hintStartOffset: z.number().int().nonnegative().optional(),
  hintStartLine: z.number().int().positive().optional(),
  hintEndLine: z.number().int().positive().optional(),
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
});
export type SidecarFile = z.infer<typeof SidecarFileSchema>;

export const PLUGIN_NAME = "dsh-doc-studio";
export const API_PREFIX = "/api/doc-studio";
export const SIDECAR_DIR = ".ds-comments";
export const SUPPORTED_EXTENSIONS = [".md", ".tex"] as const;
export const CORE_VERSION = "0.1.0";
