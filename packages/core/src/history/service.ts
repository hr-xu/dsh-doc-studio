/**
 * HistoryService — high-level version history coordinator shared by CommentService,
 * DocSyncEngine, Host HTTP routes, and read-only MCP tools.
 */
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { CommentService } from "../comments/service.js";
import { ServiceError } from "../comments/service.js";
import { resolveDocPath, shortId, toPosix } from "../paths.js";
import { atomicWrite } from "../sync/engine.js";
import { discoverTexProject } from "../tex/project.js";
import { computeChangedLineRanges, computeLineDiffStats, formatUnifiedDiff } from "./diff-stats.js";
import { collectAiToHumanEditPairs, isLowSignalNoise, type EditPairHunk } from "./edit-pairs.js";
import { HistoryStore, type HistoryStoreOptions } from "./store.js";
import { INLINE_HUMAN_DIFF_MAX_CHARS, INLINE_HUMAN_DIFF_MAX_LINES, MAX_SNAPSHOT_BYTES } from "./types.js";
import type {
  HistoryExportResult,
  HistoryListOptions,
  HistoryRecordOptions,
  HistoryRestoreResult,
  HumanEditSummary,
  MilestoneGroup,
  SnapshotEntry,
  SnapshotWithContent,
} from "./types.js";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatExportStamp(d: Date): string {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

export class HistoryService {
  readonly store: HistoryStore;
  private comments?: CommentService;

  constructor(options: HistoryStoreOptions = {}) {
    this.store = new HistoryStore(options);
  }

  attachComments(service: CommentService): void {
    this.comments = service;
  }

  private async resolveTarget(workdir: string | undefined, file: string): Promise<{ root: string; rel: string; abs: string }> {
    const root = this.comments ? await this.comments.workdir(workdir) : workdir ?? "";
    if (!root) throw new ServiceError("workdir is required", 400, "WORKDIR_REQUIRED");
    const { rel, abs } = await resolveDocPath(root, file);
    return { root, rel, abs };
  }

  /** Record a snapshot for a document; resolves paths relative to workspace root. */
  async record(workdir: string | undefined, file: string, content: string, options: HistoryRecordOptions): Promise<SnapshotEntry | null> {
    const { root, rel } = await this.resolveTarget(workdir, file);
    return this.store.record(root, rel, content, options);
  }

  /** Best-effort snapshot capture for automatic hooks (never blocks document load/save). */
  async captureQuietly(root: string, rel: string, content: string, options: HistoryRecordOptions): Promise<SnapshotEntry | null> {
    try {
      return await this.store.record(root, rel, content, options);
    } catch {
      return null;
    }
  }

  /** Called by DocSyncEngine whenever an external process changes the file on disk. */
  async captureExternalChange(root: string, rel: string, previousText: string, nextText: string): Promise<void> {
    if (previousText !== nextText) {
      await this.captureQuietly(root, rel, previousText, { reason: "pre_external" });
      await this.captureQuietly(root, rel, nextText, { reason: "external" });
    }
  }

  async listSnapshots(
    workdir: string | undefined,
    file: string,
    options: HistoryListOptions = {},
  ): Promise<{ file: string; snapshots: SnapshotEntry[]; humanEditsSinceLastAi: HumanEditSummary | null }> {
    const { root, rel } = await this.resolveTarget(workdir, file);
    const snapshots = await this.store.list(root, rel, options);
    const humanEditsSinceLastAi = await this.detectHumanEditsSinceLastAi(root, rel).catch(() => null);
    return { file: rel, snapshots, humanEditsSinceLastAi };
  }

  /**
   * Detect whether the human has directly edited the file since the most recent AI/external
   * baseline (`external`, `ai_edit`, `sync_resolved`, or `initial`). Returns `null` when unchanged.
   */
  async detectHumanEditsSinceLastAi(root: string, rel: string): Promise<HumanEditSummary | null> {
    const all = await this.store.list(root, rel, { limit: 120 });
    if (all.length === 0) return null;
    // Find the newest baseline produced by AI/external/resolved/initial BEFORE any manual edits.
    // Skip non-mutating milestone / pre_restore metadata markers while scanning back.
    let sawManual = false;
    let base: SnapshotEntry | undefined;
    for (const snap of all) {
      if (snap.reason === "manual") {
        sawManual = true;
        continue;
      }
      if (snap.reason === "milestone" || snap.reason === "pre_restore") {
        continue;
      }
      if (snap.reason === "external" || snap.reason === "ai_edit" || snap.reason === "sync_resolved" || snap.reason === "initial") {
        base = snap;
        break;
      }
    }
    if (!sawManual || !base) return null;
    const baseText = await this.store.readObject(root, base.contentHash);
    if (baseText === undefined) return null;
    let currentText: string;
    try {
      currentText = await readFile(join(root, rel), "utf8");
    } catch {
      return null;
    }
    if (baseText === currentText) return null;
    const stats = computeLineDiffStats(baseText, currentText);
    if (stats.addedLines === 0 && stats.removedLines === 0) return null;
    let inlineDiff: string | undefined;
    if (stats.addedLines + stats.removedLines <= INLINE_HUMAN_DIFF_MAX_LINES) {
      const candidate = formatUnifiedDiff(baseText, currentText, `${rel}@${base.id}`, `${rel} (current)`, 1);
      if (candidate.length > 0 && candidate.length <= INLINE_HUMAN_DIFF_MAX_CHARS) {
        const diffLines = candidate.split("\n");
        const removedLines: string[] = [];
        const addedLines: string[] = [];
        let inHunk = false;
        for (const l of diffLines) {
          if (l.startsWith("@@")) {
            inHunk = true;
            continue;
          }
          if (!inHunk) continue;
          if (l.startsWith("-")) removedLines.push(l.slice(1));
          else if (l.startsWith("+")) addedLines.push(l.slice(1));
        }
        if (!isLowSignalNoise(removedLines.join("\n"), addedLines.join("\n"))) {
          inlineDiff = candidate;
        }
      }
    }
    return {
      baseSnapshotId: base.id,
      addedLines: stats.addedLines,
      removedLines: stats.removedLines,
      changedLineRanges: computeChangedLineRanges(baseText, currentText, 6),
      ...(inlineDiff ? { inlineDiff } : {}),
    };
  }

  async getSnapshot(
    workdir: string | undefined,
    file: string,
    snapshotId: string,
    options: { diffWithCurrent?: boolean } = {},
  ): Promise<SnapshotWithContent> {
    const { root, rel, abs } = await this.resolveTarget(workdir, file);
    const found = await this.store.get(root, rel, snapshotId);
    if (!found) throw new ServiceError(`snapshot ${snapshotId} not found for ${rel}`, 404, "SNAPSHOT_NOT_FOUND");
    let unifiedDiff: string | undefined;
    if (options.diffWithCurrent) {
      let current = "";
      try {
        current = await readFile(abs, "utf8");
      } catch {
        current = "";
      }
      unifiedDiff = formatUnifiedDiff(found.content, current, `${rel}@${found.entry.id}`, `${rel} (current)`);
    }
    const group = found.entry.groupId ? await this.store.getMilestoneGroup(root, found.entry.groupId) : undefined;
    return {
      entry: found.entry,
      content: found.content,
      ...(unifiedDiff !== undefined ? { unifiedDiff } : {}),
      ...(group ? { group } : {}),
    };
  }

  /** Create a named milestone (permanently pinned). Optionally snapshots every `.tex` file in the TeX project. */
  async createMilestone(input: {
    workdir?: string;
    file: string;
    label: string;
    includeTexProject?: boolean;
  }): Promise<{ entry: SnapshotEntry; group?: MilestoneGroup }> {
    const label = input.label.trim().slice(0, 120);
    if (!label) throw new ServiceError("milestone label must not be empty", 400, "BAD_REQUEST");
    const { root, rel, abs } = await this.resolveTarget(input.workdir, input.file);

    const isTex = rel.toLowerCase().endsWith(".tex");
    if (input.includeTexProject && isTex) {
      const project = await discoverTexProject(root, rel).catch(() => null);
      const files = project && project.projectFiles.length > 1 ? project.projectFiles : [rel];
      if (files.length > 1) {
        const groupId = shortId("ms");
        const now = new Date();
        const groupFiles: MilestoneGroup["files"] = [];
        let primaryEntry: SnapshotEntry | null = null;
        for (const f of files) {
          let text: string;
          try {
            text = await readFile(join(root, f), "utf8");
          } catch {
            continue;
          }
          const snap = await this.store.record(root, f, text, {
            reason: "milestone",
            pinned: true,
            label,
            groupId,
            force: true,
            now,
          });
          if (!snap) continue;
          groupFiles.push({ file: f, snapshotId: snap.id, contentHash: snap.contentHash });
          if (f === rel) primaryEntry = snap;
        }
        if (!primaryEntry) {
          const text = await readFile(abs, "utf8");
          primaryEntry = await this.store.record(root, rel, text, {
            reason: "milestone",
            pinned: true,
            label,
            groupId,
            force: true,
            now,
          });
        }
        if (!primaryEntry) throw new ServiceError("document exceeds snapshot size limit", 413, "PAYLOAD_TOO_LARGE");
        const group: MilestoneGroup = {
          groupId,
          label,
          rootFile: project?.rootFile ?? rel,
          createdAt: now.toISOString(),
          files: groupFiles,
        };
        await this.store.recordMilestoneGroup(root, group);
        return { entry: primaryEntry, group };
      }
    }

    let content: string;
    try {
      content = await readFile(abs, "utf8");
    } catch (err) {
      throw new ServiceError(`cannot read ${rel}: ${(err as Error).message}`, 404, "FILE_NOT_FOUND");
    }
    const entry = await this.store.record(root, rel, content, {
      reason: "milestone",
      pinned: true,
      label,
      force: true,
    });
    if (!entry) throw new ServiceError("document exceeds snapshot size limit", 413, "PAYLOAD_TOO_LARGE");
    return { entry };
  }

  async updateSnapshot(input: {
    workdir?: string;
    file: string;
    snapshotId: string;
    pinned?: boolean;
    label?: string | null;
  }): Promise<SnapshotEntry> {
    const { root, rel } = await this.resolveTarget(input.workdir, input.file);
    const updated = await this.store.update(root, rel, input.snapshotId, {
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      ...(input.label !== undefined ? { label: input.label } : {}),
    });
    if (!updated) throw new ServiceError(`snapshot ${input.snapshotId} not found for ${rel}`, 404, "SNAPSHOT_NOT_FOUND");
    return updated;
  }

  /**
   * Restore either a full historical snapshot (`snapshotId`) or a cherry-picked merged document (`content`).
   * ALWAYS records a `pre_restore` snapshot of the current on-disk file(s) before writing.
   */
  async restore(input: {
    workdir?: string;
    file: string;
    snapshotId?: string;
    content?: string;
    expectedHash?: string;
    restoreGroup?: boolean;
  }): Promise<HistoryRestoreResult> {
    if (!this.comments) throw new ServiceError("comment service not attached to history service", 503, "SERVICE_UNAVAILABLE");
    if (input.snapshotId === undefined && input.content === undefined) {
      throw new ServiceError("either snapshotId or content is required", 400, "BAD_REQUEST");
    }
    const { root, rel, abs } = await this.resolveTarget(input.workdir, input.file);

    let targetContent = input.content;
    let snapEntry: SnapshotEntry | undefined;
    if (input.snapshotId !== undefined) {
      const found = await this.store.get(root, rel, input.snapshotId);
      if (!found) throw new ServiceError(`snapshot ${input.snapshotId} not found for ${rel}`, 404, "SNAPSHOT_NOT_FOUND");
      snapEntry = found.entry;
      if (targetContent === undefined) targetContent = found.content;
    }
    if (targetContent === undefined) {
      throw new ServiceError("missing target content for restore", 400, "BAD_REQUEST");
    }

    // Preflight: validate every target file's path, current readability, and mandatory pre_restore backup eligibility
    // BEFORE mutating any file on disk (prevents partial restore or unbacked overwrite).
    interface RestorePlanItem {
      rel: string;
      abs: string;
      currentContent: string;
      targetContent: string;
      expectedHash?: string;
    }
    const readCurrentChecked = async (targetRel: string, targetAbs: string): Promise<string> => {
      let cur: string;
      try {
        cur = await readFile(targetAbs, "utf8");
      } catch (err) {
        throw new ServiceError(`cannot read ${targetRel}: ${(err as Error).message}`, 404, "FILE_NOT_FOUND");
      }
      if (Buffer.byteLength(cur, "utf8") > MAX_SNAPSHOT_BYTES) {
        throw new ServiceError(
          `${targetRel} exceeds the 10 MB snapshot backup limit; restore aborted to avoid overwriting without backup`,
          413,
          "BACKUP_TOO_LARGE",
        );
      }
      return cur;
    };

    const primaryCurrent = await readCurrentChecked(rel, abs);
    const plan: RestorePlanItem[] = [
      {
        rel,
        abs,
        currentContent: primaryCurrent,
        targetContent,
        ...(input.expectedHash !== undefined ? { expectedHash: input.expectedHash } : {}),
      },
    ];

    if (input.restoreGroup && snapEntry?.groupId) {
      const group = await this.store.getMilestoneGroup(root, snapEntry.groupId);
      if (!group) {
        throw new ServiceError(`milestone group ${snapEntry.groupId} not found`, 404, "GROUP_NOT_FOUND");
      }
      for (const item of group.files) {
        if (item.file === rel) continue;
        const resolvedSibling = await resolveDocPath(root, item.file);
        const siblingSnap = await this.store.get(root, resolvedSibling.rel, item.snapshotId);
        if (!siblingSnap) {
          throw new ServiceError(
            `milestone snapshot ${item.snapshotId} missing for ${resolvedSibling.rel}; project restore aborted`,
            404,
            "SNAPSHOT_NOT_FOUND",
          );
        }
        const sibCurrent = await readCurrentChecked(resolvedSibling.rel, resolvedSibling.abs);
        plan.push({
          rel: resolvedSibling.rel,
          abs: resolvedSibling.abs,
          currentContent: sibCurrent,
          targetContent: siblingSnap.content,
        });
      }
    }

    // Phase 1: mandatory `pre_restore` backups for every file in the plan (abort if any fails).
    const backups = new Map<string, string>();
    for (const item of plan) {
      const backup = await this.store.record(root, item.rel, item.currentContent, { reason: "pre_restore" });
      if (!backup) {
        throw new ServiceError(`failed to create mandatory pre_restore backup for ${item.rel}`, 500, "BACKUP_FAILED");
      }
      backups.set(item.rel, backup.id);
    }

    // Phase 2: write every file and record the restored state so subsequent loads never misclassify it as `external`.
    const primaryItem = plan[0]!;
    const saved = await this.comments.saveDoc(root, primaryItem.rel, primaryItem.targetContent, {
      expectedHash: primaryItem.expectedHash,
      skipHistory: true,
    });
    if (saved.content !== primaryItem.currentContent) {
      await this.store.record(root, primaryItem.rel, saved.content, { reason: "sync_resolved", force: true });
    }

    const restoredFiles = [primaryItem.rel];
    const failedSiblings: string[] = [];
    for (const item of plan.slice(1)) {
      try {
        const sibSaved = await this.comments.saveDoc(root, item.rel, item.targetContent, { skipHistory: true });
        if (sibSaved.content !== item.currentContent) {
          await this.store.record(root, item.rel, sibSaved.content, { reason: "sync_resolved", force: true });
        }
        restoredFiles.push(item.rel);
      } catch (err) {
        failedSiblings.push(`${item.rel}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (failedSiblings.length > 0) {
      throw new ServiceError(
        `project milestone restore partially failed (${failedSiblings.join("; ")}); pre_restore backups were created for all files`,
        500,
        "PARTIAL_RESTORE",
        { restoredFiles, failedSiblings },
      );
    }

    return {
      ok: true,
      file: primaryItem.rel,
      content: saved.content,
      baselineHash: saved.baselineHash,
      ...(saved.updatedDocText ? { updatedDocText: saved.updatedDocText } : {}),
      ...(backups.get(primaryItem.rel) ? { preRestoreSnapshotId: backups.get(primaryItem.rel) } : {}),
      restoredFiles,
    };
  }

  /** Export a historical snapshot as a sibling copy without touching the active document. */
  async exportCopy(input: { workdir?: string; file: string; snapshotId: string }): Promise<HistoryExportResult> {
    const { root, rel } = await this.resolveTarget(input.workdir, input.file);
    const found = await this.store.get(root, rel, input.snapshotId);
    if (!found) throw new ServiceError(`snapshot ${input.snapshotId} not found for ${rel}`, 404, "SNAPSHOT_NOT_FOUND");

    const dir = dirname(rel);
    const ext = extname(rel);
    const stem = basename(rel, ext);
    const stamp = formatExportStamp(new Date(found.entry.createdAt));

    let candidate = "";
    for (let n = 0; n < 100; n++) {
      const suffix = n === 0 ? "" : `-${n + 1}`;
      const name = `${stem}.${stamp}${suffix}${ext}`;
      const relCandidate = toPosix(dir === "." ? name : join(dir, name));
      const absCandidate = join(root, relCandidate);
      try {
        await stat(absCandidate);
      } catch {
        candidate = relCandidate;
        break;
      }
    }
    if (!candidate) throw new ServiceError("could not pick a unique export filename", 409, "CONFLICT");

    const resolved = await resolveDocPath(root, candidate);
    await atomicWrite(resolved.abs, found.content);
    return {
      ok: true,
      file: rel,
      exportedFile: resolved.rel,
      snapshotId: found.entry.id,
    };
  }

  /** Extract high-signal `(AI draft -> human rewrite)` pairs across one file or the whole workspace. */
  async extractEditPairs(input: { workdir?: string; file?: string; limit?: number; sinceDays?: number } = {}): Promise<{ pairs: EditPairHunk[]; total: number }> {
    const root = this.comments ? await this.comments.workdir(input.workdir) : input.workdir ?? "";
    if (!root) throw new ServiceError("workdir is required", 400, "WORKDIR_REQUIRED");
    const rel = input.file ? (await resolveDocPath(root, input.file)).rel : undefined;
    const pairs = await collectAiToHumanEditPairs(this.store, root, {
      ...(rel ? { file: rel } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.sinceDays !== undefined ? { sinceDays: input.sinceDays } : {}),
    });
    return { pairs, total: pairs.length };
  }
}
