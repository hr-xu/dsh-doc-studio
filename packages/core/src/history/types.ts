/**
 * Version history schemas & types for local document snapshots (`.ds-comments/.history/`).
 */
import { z } from "zod";

export const HISTORY_DIR = ".history";
export const MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_AUTO_SNAPSHOTS = 80;
export const DEFAULT_MANUAL_COALESCE_MS = 5 * 60 * 1000;
export const DEFAULT_MANUAL_COALESCE_LINES = 30;
export const DEFAULT_GC_GRACE_MS = 24 * 60 * 60 * 1000;
/** Thresholds for directly inlining a compact human-edit diff into AI handoff pointers. */
export const INLINE_HUMAN_DIFF_MAX_LINES = 25;
export const INLINE_HUMAN_DIFF_MAX_CHARS = 1800;

export const SNAPSHOT_REASONS = [
  "initial",
  "pre_external",
  "external",
  "sync_resolved",
  "ai_edit",
  "manual",
  "pre_restore",
  "milestone",
] as const;

export type SnapshotReason = (typeof SNAPSHOT_REASONS)[number];

export const SnapshotReasonSchema = z.enum(SNAPSHOT_REASONS);

export const SnapshotEntrySchema = z.object({
  id: z.string().min(1),
  file: z.string().min(1),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().nonnegative(),
  lines: z.number().int().nonnegative(),
  addedLines: z.number().int().nonnegative(),
  removedLines: z.number().int().nonnegative(),
  reason: SnapshotReasonSchema,
  createdAt: z.string().min(1),
  pinned: z.boolean().optional(),
  label: z.string().max(120).optional(),
  groupId: z.string().min(1).optional(),
});
export type SnapshotEntry = z.infer<typeof SnapshotEntrySchema>;

export const MilestoneGroupSchema = z.object({
  groupId: z.string().min(1),
  label: z.string().max(120),
  rootFile: z.string().min(1),
  createdAt: z.string().min(1),
  files: z.array(
    z.object({
      file: z.string().min(1),
      snapshotId: z.string().min(1),
      contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  ),
});
export type MilestoneGroup = z.infer<typeof MilestoneGroupSchema>;

export interface SnapshotWithContent {
  entry: SnapshotEntry;
  content: string;
  /** Present when requested against the current on-disk document. */
  unifiedDiff?: string;
  /** Present when the snapshot belongs to a multi-file milestone group. */
  group?: MilestoneGroup;
}

export interface HistoryRecordOptions {
  reason: SnapshotReason;
  pinned?: boolean;
  label?: string;
  groupId?: string;
  /** Record even when contentHash matches the latest snapshot (used by explicit milestones). */
  force?: boolean;
  /** Custom timestamp for deterministic testing. */
  now?: Date;
}

export interface HistoryListOptions {
  limit?: number;
  milestonesOnly?: boolean;
}

export interface HistoryRestoreResult {
  ok: true;
  file: string;
  content: string;
  baselineHash: string;
  updatedDocText?: string;
  preRestoreSnapshotId?: string;
  restoredFiles: string[];
}

export interface HistoryExportResult {
  ok: true;
  file: string;
  exportedFile: string;
  snapshotId: string;
}

/** Summary of direct human edits since the last AI/external snapshot (used for AI handoff context). */
export interface HumanEditSummary {
  baseSnapshotId: string;
  addedLines: number;
  removedLines: number;
  changedLineRanges: string[];
  /** Compact unified diff included automatically for small, substantive manual edits (omitted for noise or large rewrites). */
  inlineDiff?: string;
}
