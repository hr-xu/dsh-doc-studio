/**
 * Explicit Watchlist data model (docs/WORKBENCH-WATCHLIST-UX-DESIGN.md §5).
 * Persisted in `<workdir>/.ds-comments/.watchlist.json`, never touching user documents.
 */
import { z } from "zod";

export const WATCHLIST_FILENAME = ".watchlist.json";
export const MAX_WATCHED_FILES = 100;

export const WatchlistManifestSchema = z.object({
  version: z.literal(1),
  files: z.array(z.string().min(1)),
  dirs: z.array(z.string()),
  ignoredFiles: z.array(z.string().min(1)).optional(),
  updatedAt: z.string(),
});
export type WatchlistManifest = {
  version: 1;
  files: string[];
  dirs: string[];
  ignoredFiles: string[];
  updatedAt: string;
};

export interface WatchedItemStatus {
  file: string;
  /** Whether this entry comes from an explicit file rule or a watched directory rule. */
  source: "file" | "dir";
  /** Set when covered by a watched directory rule (`""` means workspace root). */
  sourceDir?: string;
  /** True when the file currently exists on disk. */
  exists: boolean;
  hasExternalDiff: boolean;
  hasConflict: boolean;
  /** True when newly created inside a watched directory and not yet reviewed/re-baselined. */
  isNew: boolean;
  /** Open human-pending comment threads (excluding AI-replied threads awaiting archive). */
  openCommentCount: number;
  /** Open threads whose latest message is from an AI agent. */
  aiHandledCount: number;
  /** Actionable highlighter marks (`ai_tone` + `rewrite`). */
  actionableMarkCount: number;
  baselineHash?: string;
  diskHash?: string;
}

export interface WatchlistDirSummary {
  /** Workspace-relative POSIX directory path (`""` for workspace root). */
  dir: string;
  fileCount: number;
  exists: boolean;
}

export interface WatchlistState {
  workdir: string;
  manifest: WatchlistManifest;
  items: WatchedItemStatus[];
  dirs: WatchlistDirSummary[];
  truncated: boolean;
  limit: number;
  seq: number;
}
