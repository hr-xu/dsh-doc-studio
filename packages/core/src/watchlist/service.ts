/**
 * WatchlistService — explicit, persistent file & directory tracking decoupled from open UI tabs.
 *
 * - Persists rules in `<workdir>/.ds-comments/.watchlist.json` (atomic writes, symlink-guarded).
 * - Never overwrites a corrupted manifest silently (raises 409 WATCHLIST_CORRUPTED).
 * - Reuses `DocSyncEngine`'s shared directory watchers for existing tracked files and adds
 *   lightweight directory-add/unlink watchers only for watched `dirs` to catch AI-created files.
 * - Reads `.ds-comments/*.json` summaries directly for counts without parsing full documents.
 */
import chokidar, { type FSWatcher } from "chokidar";
import { copyFile, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { SidecarJsonAdapter } from "../comments/adapters/sidecar.js";
import { isActionableMarkKind, SIDECAR_DIR, SUPPORTED_EXTENSIONS } from "../comments/schema.js";
import { serialize } from "../comments/lock.js";
import { ServiceError } from "../comments/service.js";
import { isInside, PathError, resolveDocPath, resolveWorkdir, toPosix } from "../paths.js";
import { atomicWrite, type DocSyncEngine } from "../sync/engine.js";
import {
  MAX_WATCHED_FILES,
  WATCHLIST_FILENAME,
  WatchlistManifestSchema,
  type WatchedItemStatus,
  type WatchlistDirSummary,
  type WatchlistManifest,
  type WatchlistState,
} from "./types.js";

const SKIP_DIRS = new Set(["node_modules", ".git", ".ds-comments", ".DS_Store"]);
const MAX_SCAN_DEPTH = 12;

function isSupportedDocPath(rel: string): boolean {
  const lower = rel.toLowerCase();
  return SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function emptyManifest(): WatchlistManifest {
  return { version: 1, files: [], dirs: [], ignoredFiles: [], updatedAt: "" };
}

function normalizeDirInput(raw: string): string {
  const trimmed = toPosix(raw.trim()).replace(/^\/+/, "").replace(/\/+$/, "");
  if (trimmed === "" || trimmed === ".") return "";
  return trimmed.replace(/^\.\//, "");
}

function fileMatchesDir(file: string, dir: string): boolean {
  if (dir === "") return true;
  return file.startsWith(`${dir}/`);
}

function hasHiddenSegment(relPath: string): boolean {
  return relPath.split("/").some((seg) => seg.startsWith(".") || SKIP_DIRS.has(seg));
}

async function assertWithinRoot(root: string, target: string): Promise<void> {
  if (!isInside(root, target)) throw new PathError(`path escapes workdir: ${target}`);
  let current = target;
  for (;;) {
    try {
      const real = await realpath(current);
      if (!isInside(root, real)) throw new PathError(`path escapes workdir through a symlink: ${target}`);
      return;
    } catch (error) {
      if (error instanceof PathError) throw error;
      const parent = resolve(current, "..");
      if (parent === current) throw new PathError(`path cannot be verified inside workdir: ${target}`);
      current = parent;
    }
  }
}

interface ActiveDirWatch {
  dir: string;
  watcher: FSWatcher;
  ready: Promise<void>;
}

export class WatchlistService {
  private sync?: DocSyncEngine;
  private disposed = false;
  /** workdir -> (dir -> ActiveDirWatch) */
  private readonly dirWatchers = new Map<string, Map<string, ActiveDirWatch>>();
  /** workdir -> (dir -> set of rel paths known when the dir was initialized/scanned) */
  private readonly knownDirFiles = new Map<string, Map<string, Set<string>>>();
  /** workdir -> set of rel paths newly created inside watched dirs and not yet reviewed/re-baselined */
  private readonly newFiles = new Map<string, Set<string>>();
  /** workdir -> files removed from watchlist while non-clean/dirty so re-adding establishes a fresh baseline without clobbering active un-watched tab diffs (R-1 + P0-2 + R-4). */
  private readonly staleRemoved = new Map<string, Set<string>>();
  /** workdir -> cached SidecarJsonAdapter for lightweight annotation counts */
  private readonly sidecars = new Map<string, SidecarJsonAdapter>();
  /** workdir -> fallback default workdir */
  private readonly defaultWorkdir?: string;
  /** Optional hook called when `resetBaseline` accepts current disk text (e.g. capture a history snapshot). */
  private rebaselineHandler: ((workdir: string, relFile: string, diskText: string) => void | Promise<void>) | null = null;

  constructor(options: { defaultWorkdir?: string } = {}) {
    this.defaultWorkdir = options.defaultWorkdir;
  }

  attachSync(engine: DocSyncEngine | undefined): void {
    this.sync = engine;
  }

  setRebaselineHandler(fn: ((workdir: string, relFile: string, diskText: string) => void | Promise<void>) | null): void {
    this.rebaselineHandler = fn;
  }

  /** Clear the `isNew` marker once a human saves or finishes reviewing a newly created file. */
  markSeen(workdir: string, relFile: string): void {
    const set = this.newFiles.get(workdir);
    if (!set) return;
    if (set.delete(toPosix(relFile))) {
      this.sync?.publishWatchlist(workdir, "updated", { file: toPosix(relFile) });
    }
  }

  /** Current status of all explicitly tracked files & watched directories for a workspace. */
  async getStatus(workdir?: string): Promise<WatchlistState> {
    const root = await this.resolveRoot(workdir);
    return serialize(`watchlist:${root}`, () => this.computeStateUnlocked(root));
  }

  /** Explicitly add a single file or directory to the workspace watchlist. */
  async add(workdir: string | undefined, target: { file?: string; dir?: string }): Promise<WatchlistState> {
    const root = await this.resolveRoot(workdir);
    if (!target.file && target.dir === undefined) {
      throw new ServiceError("either file or dir is required", 400, "BAD_REQUEST");
    }
    return serialize(`watchlist:${root}`, async () => {
      const manifest = await this.readManifest(root);
      const prevExpanded = await this.expandManifest(root, manifest);
      const prevCovered = new Set(prevExpanded.ordered.map((e) => e.file));
      let changed = false;
      let eventFile: string | undefined;
      let eventDir: string | undefined;

      if (target.file !== undefined) {
        const { abs, rel } = await resolveDocPath(root, target.file);
        if (!isSupportedDocPath(rel)) {
          throw new ServiceError(`unsupported document type: ${rel}`, 400, "UNSUPPORTED_FILE");
        }
        let info;
        try {
          info = await stat(abs);
        } catch {
          throw new ServiceError(`file not found: ${rel}`, 404, "FILE_NOT_FOUND");
        }
        if (!info.isFile()) throw new ServiceError(`not a file: ${rel}`, 400, "NOT_A_FILE");
        if (manifest.ignoredFiles.includes(rel)) {
          manifest.ignoredFiles = manifest.ignoredFiles.filter((f) => f !== rel);
          changed = true;
        }
        const coveredByDir = manifest.dirs.some((d) => fileMatchesDir(rel, d));
        if (!coveredByDir && !manifest.files.includes(rel)) {
          manifest.files = [...manifest.files, rel].sort();
          changed = true;
        }
        eventFile = rel;
      }

      if (target.dir !== undefined) {
        const relDir = await this.resolveWatchDir(root, target.dir);
        if (!manifest.dirs.includes(relDir)) {
          manifest.dirs = [...manifest.dirs, relDir].sort();
          changed = true;
        }
        eventDir = relDir;
      }

      if (changed) {
        manifest.updatedAt = new Date().toISOString();
        await this.writeManifest(root, manifest);
      }

      // R-1 + P0-2: Only rebaseline files that were previously removed while holding stale diffs/drafts
      // (`staleRemoved`). Never clobber an already-open tab's active pending diff when first adding it!
      const nextExpanded = await this.expandManifest(root, manifest);
      const newSet = this.newFiles.get(root);
      const staleSet = this.staleRemoved.get(root);
      for (const entry of nextExpanded.ordered) {
        if (prevCovered.has(entry.file)) continue;
        newSet?.delete(entry.file);
        const wasRemovedStale = staleSet?.delete(entry.file) === true;
        if (!wasRemovedStale) continue;
        const existing = this.sync?.getState(root, entry.file);
        if (existing && !existing.editorDirty) {
          const abs = join(root, entry.file);
          try {
            await assertWithinRoot(root, abs);
            const diskText = await readFile(abs, "utf8");
            this.sync?.rebaseline(root, entry.file, diskText);
          } catch {
            // ignore missing/transient file
          }
        }
      }

      const state = await this.computeStateUnlocked(root, manifest);
      if (changed) {
        this.sync?.publishWatchlist(root, "updated", {
          ...(eventFile ? { file: eventFile } : {}),
          ...(eventDir !== undefined ? { dir: eventDir } : {}),
        });
      }
      return { ...state, seq: this.sync?.currentSeq() ?? 0 };
    });
  }

  /** Explicitly remove a single file or directory rule from the workspace watchlist. */
  async remove(workdir: string | undefined, target: { file?: string; dir?: string }): Promise<WatchlistState> {
    const root = await this.resolveRoot(workdir);
    if (!target.file && target.dir === undefined) {
      throw new ServiceError("either file or dir is required", 400, "BAD_REQUEST");
    }
    return serialize(`watchlist:${root}`, async () => {
      const manifest = await this.readManifest(root);
      const prevExpanded = await this.expandManifest(root, manifest);
      let changed = false;
      let eventFile: string | undefined;
      let eventDir: string | undefined;

      if (target.file !== undefined) {
        const norm = toPosix(target.file).replace(/^\.\//, "");
        const nextFiles = manifest.files.filter((f) => f !== norm);
        if (nextFiles.length !== manifest.files.length) {
          manifest.files = nextFiles;
          changed = true;
          eventFile = norm;
        }
        // If still covered by a watched directory, add to `ignoredFiles` so single-file unwatch always works.
        const coveredByDir = manifest.dirs.some((d) => fileMatchesDir(norm, d));
        if (coveredByDir && !manifest.ignoredFiles.includes(norm)) {
          manifest.ignoredFiles = [...manifest.ignoredFiles, norm].sort();
          changed = true;
          eventFile = norm;
        }
      }

      if (target.dir !== undefined) {
        const normDir = normalizeDirInput(target.dir);
        const nextDirs = manifest.dirs.filter((d) => d !== normDir);
        if (nextDirs.length !== manifest.dirs.length) {
          manifest.dirs = nextDirs;
          // Drop ignoredFiles no longer covered by any remaining directory rule.
          manifest.ignoredFiles = manifest.ignoredFiles.filter((f) => nextDirs.some((d) => fileMatchesDir(f, d)));
          changed = true;
          eventDir = normDir;
        }
      }

      if (changed) {
        manifest.updatedAt = new Date().toISOString();
        await this.writeManifest(root, manifest);
      }

      const nextExpanded = await this.expandManifest(root, manifest);
      const keptSet = new Set(nextExpanded.ordered.map((entry) => entry.file));
      const newSet = this.newFiles.get(root);
      let staleSet = this.staleRemoved.get(root);
      for (const prev of prevExpanded.ordered) {
        if (keptSet.has(prev.file)) continue;
        newSet?.delete(prev.file);
        const st = this.sync?.getState(root, prev.file);
        if (!st) continue;
        if (!st.editorDirty && st.diskShadowHash === st.approvedBaselineHash) {
          // Clean & idle: safe to detach watcher immediately.
          this.sync?.detach(root, prev.file);
        } else {
          // R-4 + P0-2: Keep active/dirty sync entry alive for any open tab, but remember it was
          // explicitly removed so re-adding later establishes a fresh baseline instead of reviving old diff.
          if (!staleSet) {
            staleSet = new Set();
            this.staleRemoved.set(root, staleSet);
          }
          staleSet.add(prev.file);
        }
      }

      const state = await this.computeStateUnlocked(root, manifest);
      if (changed) {
        this.sync?.publishWatchlist(root, "updated", {
          ...(eventFile ? { file: eventFile } : {}),
          ...(eventDir !== undefined ? { dir: eventDir } : {}),
        });
      }
      return { ...state, seq: this.sync?.currentSeq() ?? 0 };
    });
  }

  /** Re-baseline selected (or all) watched files to their current disk content; skips dirty editors. */
  async resetBaseline(
    workdir: string | undefined,
    files?: readonly string[],
  ): Promise<WatchlistState & { resetCount: number; skippedDirtyCount: number }> {
    const root = await this.resolveRoot(workdir);
    return serialize(`watchlist:${root}`, async () => {
      const manifest = await this.readManifest(root);
      const expanded = await this.expandManifest(root, manifest);
      const targetSet = files && files.length > 0 ? new Set(files.map((f) => toPosix(f).replace(/^\.\//, ""))) : null;
      let resetCount = 0;
      let skippedDirtyCount = 0;
      const newSet = this.newFiles.get(root);

      for (const item of expanded.ordered) {
        if (targetSet && !targetSet.has(item.file)) continue;
        const abs = join(root, item.file);
        let diskText: string;
        try {
          await assertWithinRoot(root, abs);
          diskText = await readFile(abs, "utf8");
        } catch {
          continue;
        }
        const existing = this.sync?.getState(root, item.file);
        if (existing?.editorDirty) {
          skippedDirtyCount += 1;
          continue;
        }
        if (this.sync) {
          if (!existing) {
            await this.sync.attach(root, item.file, { baselineText: diskText });
          } else {
            this.sync.rebaseline(root, item.file, diskText);
          }
        }
        if (this.rebaselineHandler) {
          await Promise.resolve(this.rebaselineHandler(root, item.file, diskText)).catch(() => {});
        }
        newSet?.delete(item.file);
        resetCount += 1;
      }

      const state = await this.computeStateUnlocked(root, manifest);
      if (resetCount > 0) {
        this.sync?.publishWatchlist(root, "updated");
      }
      return { ...state, resetCount, skippedDirtyCount, seq: this.sync?.currentSeq() ?? 0 };
    });
  }

  /** Remove clean single-file entries (no diff, no conflict, not new, no open comments/marks). Keeps dir rules intact. */
  async clearClean(workdir?: string): Promise<WatchlistState & { removedCount: number }> {
    const root = await this.resolveRoot(workdir);
    return serialize(`watchlist:${root}`, async () => {
      const manifest = await this.readManifest(root);
      const current = await this.computeStateUnlocked(root, manifest);
      const byFile = new Map(current.items.map((item) => [item.file, item]));
      const nextFiles: string[] = [];
      let removedCount = 0;
      for (const file of manifest.files) {
        const st = byFile.get(file);
        const isClean =
          !st ||
          (!st.hasExternalDiff &&
            !st.hasConflict &&
            !st.isNew &&
            st.openCommentCount === 0 &&
            st.aiHandledCount === 0 &&
            st.actionableMarkCount === 0);
        if (isClean) {
          removedCount += 1;
          const coveredByDir = manifest.dirs.some((d) => fileMatchesDir(file, d));
          if (!coveredByDir) {
            const syncSt = this.sync?.getState(root, file);
            if (syncSt && !syncSt.editorDirty && syncSt.diskShadowHash === syncSt.approvedBaselineHash) {
              this.sync?.detach(root, file);
            }
          }
        } else {
          nextFiles.push(file);
        }
      }
      if (removedCount > 0) {
        manifest.files = nextFiles;
        manifest.updatedAt = new Date().toISOString();
        await this.writeManifest(root, manifest);
      }
      const state = await this.computeStateUnlocked(root, manifest);
      if (removedCount > 0) {
        this.sync?.publishWatchlist(root, "updated");
      }
      return { ...state, removedCount, seq: this.sync?.currentSeq() ?? 0 };
    });
  }

  /** Backup a corrupted `.watchlist.json` and reset to a clean empty manifest so users are never stuck. */
  async recoverCorrupted(workdir?: string): Promise<WatchlistState & { backupFile: string | null }> {
    const root = await this.resolveRoot(workdir);
    return serialize(`watchlist:${root}`, async () => {
      // R-5: Refuse to wipe a healthy manifest — only allow recovery when manifest is genuinely corrupted.
      let isCorrupted = false;
      try {
        await this.readManifest(root);
      } catch (error) {
        if (error instanceof ServiceError && error.code === "WATCHLIST_CORRUPTED") {
          isCorrupted = true;
        } else {
          throw error;
        }
      }
      if (!isCorrupted) {
        throw new ServiceError("Watchlist manifest is not corrupted", 409, "WATCHLIST_NOT_CORRUPTED");
      }
      const target = this.manifestPath(root);
      await assertWithinRoot(root, target);
      let backupFile: string | null = null;
      try {
        await stat(target);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        // R-3: Non-`.json` extension prevents sidecar watcher from mistaking backups for comment files.
        const backupRel = `${SIDECAR_DIR}/.watchlist.corrupted.${stamp}.bak`;
        const backupAbs = join(root, backupRel);
        await assertWithinRoot(root, backupAbs);
        await copyFile(target, backupAbs);
        backupFile = backupRel;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
      }
      const fresh = emptyManifest();
      fresh.updatedAt = new Date().toISOString();
      await this.writeManifest(root, fresh);
      const state = await this.computeStateUnlocked(root, fresh);
      this.sync?.publishWatchlist(root, "updated");
      return { ...state, backupFile, seq: this.sync?.currentSeq() ?? 0 };
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const dirMap of this.dirWatchers.values()) {
      for (const entry of dirMap.values()) {
        void entry.watcher.close();
      }
    }
    this.dirWatchers.clear();
    this.knownDirFiles.clear();
    this.newFiles.clear();
    this.staleRemoved.clear();
    this.sidecars.clear();
  }

  // ---- internals ----

  private async resolveRoot(workdir?: string): Promise<string> {
    const target = workdir ?? this.defaultWorkdir;
    if (!target) throw new ServiceError("workdir is required", 400, "WORKDIR_REQUIRED");
    return resolveWorkdir(target);
  }

  private async resolveWatchDir(root: string, rawDir: string): Promise<string> {
    const norm = normalizeDirInput(rawDir);
    if (norm === "") return "";
    const { abs, rel } = await resolveDocPath(root, norm);
    let info;
    try {
      info = await stat(abs);
    } catch {
      throw new ServiceError(`directory not found: ${rel}`, 404, "DIR_NOT_FOUND");
    }
    if (!info.isDirectory()) throw new ServiceError(`not a directory: ${rel}`, 400, "NOT_A_DIRECTORY");
    return rel;
  }

  private manifestPath(root: string): string {
    return join(root, SIDECAR_DIR, WATCHLIST_FILENAME);
  }

  private async readManifest(root: string): Promise<WatchlistManifest> {
    const path = this.manifestPath(root);
    await assertWithinRoot(root, path);
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return emptyManifest();
      throw error;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      throw new ServiceError(
        `Watchlist manifest ${SIDECAR_DIR}/${WATCHLIST_FILENAME} is corrupted; please inspect or remove it manually.`,
        409,
        "WATCHLIST_CORRUPTED",
      );
    }
    const parsed = WatchlistManifestSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new ServiceError(
        `Watchlist manifest ${SIDECAR_DIR}/${WATCHLIST_FILENAME} has an invalid schema; please inspect or remove it manually.`,
        409,
        "WATCHLIST_CORRUPTED",
      );
    }
    return {
      version: 1,
      files: [...new Set(parsed.data.files.map((f) => toPosix(f).replace(/^\.\//, "")))].sort(),
      dirs: [...new Set(parsed.data.dirs.map(normalizeDirInput))].sort(),
      ignoredFiles: [...new Set((parsed.data.ignoredFiles ?? []).map((f) => toPosix(f).replace(/^\.\//, "")))].sort(),
      updatedAt: parsed.data.updatedAt,
    };
  }

  private async writeManifest(root: string, manifest: WatchlistManifest): Promise<void> {
    const dir = join(root, SIDECAR_DIR);
    await assertWithinRoot(root, dir);
    await mkdir(dir, { recursive: true });
    await assertWithinRoot(root, dir);
    const target = this.manifestPath(root);
    await assertWithinRoot(root, target);
    const persisted = {
      version: 1 as const,
      files: manifest.files,
      dirs: manifest.dirs,
      ...(manifest.ignoredFiles.length > 0 ? { ignoredFiles: manifest.ignoredFiles } : {}),
      updatedAt: manifest.updatedAt,
    };
    const body = `${JSON.stringify(persisted, null, 2)}\n`;
    await atomicWrite(target, body);
  }

  private sidecarFor(root: string): SidecarJsonAdapter {
    let adapter = this.sidecars.get(root);
    if (!adapter) {
      adapter = new SidecarJsonAdapter(root);
      this.sidecars.set(root, adapter);
    }
    return adapter;
  }

  private async scanDirDocs(root: string, relDir: string, budget: number): Promise<{ files: string[]; exists: boolean; truncated: boolean }> {
    const baseAbs = relDir === "" ? root : join(root, relDir);
    try {
      await assertWithinRoot(root, baseAbs);
      const info = await stat(baseAbs);
      if (!info.isDirectory()) return { files: [], exists: false, truncated: false };
    } catch {
      return { files: [], exists: false, truncated: false };
    }
    const out: string[] = [];
    let truncated = false;
    const walk = async (dirAbs: string, depth: number): Promise<void> => {
      if (depth > MAX_SCAN_DEPTH) return;
      let entries;
      try {
        entries = await readdir(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        const abs = join(dirAbs, entry.name);
        if (entry.isDirectory()) {
          try {
            const real = await realpath(abs);
            if (!isInside(root, real)) continue;
          } catch {
            continue;
          }
          await walk(abs, depth + 1);
          if (truncated) return;
        } else if (entry.isFile() && isSupportedDocPath(entry.name)) {
          if (out.length >= budget) {
            truncated = true;
            return;
          }
          out.push(toPosix(relative(root, abs)));
        }
      }
    };
    await walk(baseAbs, 0);
    return { files: out, exists: true, truncated };
  }

  private async expandManifest(
    root: string,
    manifest: WatchlistManifest,
  ): Promise<{
    ordered: Array<{ file: string; source: "file" | "dir"; sourceDir?: string }>;
    dirSummaries: WatchlistDirSummary[];
    truncated: boolean;
  }> {
    const seen = new Map<string, { file: string; source: "file" | "dir"; sourceDir?: string }>();
    let truncated = false;

    for (const file of manifest.files) {
      if (seen.size >= MAX_WATCHED_FILES) {
        truncated = true;
        break;
      }
      const coveringDir = manifest.dirs.find((d) => fileMatchesDir(file, d));
      seen.set(file, {
        file,
        source: "file",
        ...(coveringDir !== undefined ? { sourceDir: coveringDir } : {}),
      });
    }

    const dirSummaries: WatchlistDirSummary[] = [];
    const ignoredSet = new Set(manifest.ignoredFiles);
    for (const dir of manifest.dirs) {
      const remaining = Math.max(0, MAX_WATCHED_FILES - seen.size);
      const scanned = await this.scanDirDocs(root, dir, Math.max(remaining + ignoredSet.size, 1));
      if (scanned.truncated) truncated = true;
      let dirCount = 0;
      for (const file of scanned.files) {
        if (ignoredSet.has(file)) continue;
        dirCount += 1;
        const existing = seen.get(file);
        if (existing) {
          if (existing.sourceDir === undefined) existing.sourceDir = dir;
          continue;
        }
        if (seen.size >= MAX_WATCHED_FILES) {
          truncated = true;
          continue;
        }
        seen.set(file, { file, source: "dir", sourceDir: dir });
      }
      dirSummaries.push({ dir, fileCount: dirCount, exists: scanned.exists });
    }

    return { ordered: [...seen.values()], dirSummaries, truncated };
  }

  private async syncDirWatchers(root: string, dirs: readonly string[]): Promise<void> {
    if (this.disposed) return;
    let map = this.dirWatchers.get(root);
    const wanted = new Set(dirs);
    const knownMap = this.knownDirFiles.get(root);

    if (map) {
      for (const [dir, entry] of map) {
        if (!wanted.has(dir)) {
          void entry.watcher.close();
          map.delete(dir);
          knownMap?.delete(dir);
        }
      }
      if (map.size === 0 && wanted.size === 0) {
        this.dirWatchers.delete(root);
        this.knownDirFiles.delete(root);
        return;
      }
    }
    if (wanted.size === 0) return;
    if (!map) {
      map = new Map();
      this.dirWatchers.set(root, map);
    }

    const pendingReady: Promise<void>[] = [];
    for (const dir of wanted) {
      const existing = map.get(dir);
      if (existing) {
        pendingReady.push(existing.ready);
        continue;
      }
      const absDir = dir === "" ? root : join(root, dir);
      const watcher = chokidar.watch(absDir, {
        ignoreInitial: true,
        depth: MAX_SCAN_DEPTH,
        ignored: (watchedPath) => {
          const rel = toPosix(relative(root, watchedPath));
          if (!rel || rel === ".") return false;
          if (rel.startsWith("..")) return true;
          return hasHiddenSegment(rel);
        },
      });
      const ready = new Promise<void>((res) => {
        const done = () => res();
        watcher.once("ready", done).once("error", done);
      });
      watcher
        .on("add", (absPath) => {
          void this.handleDirAdd(root, dir, absPath);
        })
        .on("unlink", (absPath) => {
          void this.handleDirUnlink(root, dir, absPath);
        })
        .on("error", () => {});
      map.set(dir, { dir, watcher, ready });
      pendingReady.push(ready);
    }
    if (pendingReady.length > 0) await Promise.all(pendingReady);
  }

  private async handleDirAdd(root: string, dir: string, absPath: string): Promise<void> {
    if (this.disposed) return;
    await serialize(`watchlist:${root}`, async () => {
      if (this.disposed) return;
      try {
        const real = await realpath(absPath);
        if (!isInside(root, real)) return;
        const rel = toPosix(relative(root, real));
        if (!isSupportedDocPath(rel) || hasHiddenSegment(rel)) return;
        const knownSet = this.knownDirFiles.get(root)?.get(dir);
        if (knownSet?.has(rel)) return;
        let newSet = this.newFiles.get(root);
        if (!newSet) {
          newSet = new Set();
          this.newFiles.set(root, newSet);
        }
        if (this.sync && !this.sync.getState(root, rel)) {
          // Respect MAX_WATCHED_FILES cap & ignoredFiles; fail closed if manifest cannot be read.
          const manifest = await this.readManifest(root).catch(() => null);
          if (!manifest) return;
          if (manifest.ignoredFiles.includes(rel)) return;
          const expanded = await this.expandManifest(root, manifest);
          const allowed = expanded.ordered.some((entry) => entry.file === rel);
          if (!allowed) return;
          // Attach with empty baseline so opening the AI-created file shows all content as reviewable additions.
          await this.sync.attach(root, rel, { baselineText: "" });
          newSet.add(rel);
        }
        knownSet?.add(rel);
        this.sync?.publishWatchlist(root, "dir_change", { file: rel, dir });
      } catch {
        // Transient file or outside workspace
      }
    });
  }

  private async handleDirUnlink(root: string, dir: string, absPath: string): Promise<void> {
    if (this.disposed) return;
    await serialize(`watchlist:${root}`, async () => {
      if (this.disposed) return;
      const rel = toPosix(relative(root, resolve(absPath)));
      if (!isSupportedDocPath(rel) || rel.startsWith("..")) return;
      this.newFiles.get(root)?.delete(rel);
      this.knownDirFiles.get(root)?.get(dir)?.delete(rel);
      this.sync?.publishWatchlist(root, "dir_change", { file: rel, dir });
    });
  }

  private async computeStateUnlocked(root: string, preloadedManifest?: WatchlistManifest): Promise<WatchlistState> {
    const manifest = preloadedManifest ?? (await this.readManifest(root));
    await this.syncDirWatchers(root, manifest.dirs);
    const { ordered, dirSummaries, truncated } = await this.expandManifest(root, manifest);
    const sidecar = this.sidecarFor(root);
    let newSet = this.newFiles.get(root);
    let knownByDir = this.knownDirFiles.get(root);
    if (!knownByDir && manifest.dirs.length > 0) {
      knownByDir = new Map();
      this.knownDirFiles.set(root, knownByDir);
    }

    if (this.sync && ordered.length > 0) {
      await this.sync.watchComments(root).catch(() => {});
    }

    // Track which watched dirs are being seeded for the first time vs already initialized.
    const newlySeededDirs = new Set<string>();
    if (knownByDir) {
      for (const dir of manifest.dirs) {
        if (!knownByDir.has(dir)) {
          knownByDir.set(dir, new Set());
          newlySeededDirs.add(dir);
        }
      }
    }

    const items: WatchedItemStatus[] = [];
    for (const entry of ordered) {
      const abs = join(root, entry.file);
      let exists = false;
      try {
        await assertWithinRoot(root, abs);
        const info = await stat(abs);
        exists = info.isFile();
      } catch {
        exists = false;
      }

      const dirKey = entry.sourceDir;
      const knownSet = dirKey !== undefined ? knownByDir?.get(dirKey) : undefined;
      const isFreshDirDiscovery =
        exists &&
        dirKey !== undefined &&
        !newlySeededDirs.has(dirKey) &&
        knownSet !== undefined &&
        !knownSet.has(entry.file);

      if (exists && this.sync && !this.sync.getState(root, entry.file)) {
        try {
          if (isFreshDirDiscovery) {
            await this.sync.attach(root, entry.file, { baselineText: "" });
            if (!newSet) {
              newSet = new Set();
              this.newFiles.set(root, newSet);
            }
            newSet.add(entry.file);
            this.sync.publishWatchlist(root, "dir_change", { file: entry.file, dir: dirKey });
          } else {
            // Initial snapshot for existing watched files: baseline = current disk content.
            await this.sync.attach(root, entry.file);
          }
        } catch {
          // Ignore transient read errors
        }
      }
      if (exists && knownSet) knownSet.add(entry.file);

      const syncState = this.sync?.getState(root, entry.file);
      const hasExternalDiff = Boolean(
        exists && syncState && syncState.diskShadowHash !== syncState.approvedBaselineHash,
      );
      const hasConflict = Boolean(exists && syncState?.pendingConflict);
      const isNew = Boolean(exists && newSet?.has(entry.file));

      // Lightweight sidecar summary (no full document read or fuzzy anchoring).
      let openCommentCount = 0;
      let aiHandledCount = 0;
      let actionableMarkCount = 0;
      const sidecarData = await sidecar.read(entry.file);
      if (sidecarData) {
        for (const thread of sidecarData.threads) {
          if (thread.status !== "open") continue;
          const last = thread.messages[thread.messages.length - 1];
          if (last?.role === "agent") aiHandledCount += 1;
          else openCommentCount += 1;
        }
        for (const mark of sidecarData.marks ?? []) {
          if (isActionableMarkKind(mark.kind)) actionableMarkCount += 1;
        }
      }

      items.push({
        file: entry.file,
        source: entry.source,
        ...(entry.sourceDir !== undefined ? { sourceDir: entry.sourceDir } : {}),
        exists,
        hasExternalDiff,
        hasConflict,
        isNew,
        openCommentCount,
        aiHandledCount,
        actionableMarkCount,
        ...(syncState
          ? {
              baselineHash: syncState.approvedBaselineHash,
              diskHash: syncState.diskShadowHash,
            }
          : {}),
      });
    }

    return {
      workdir: root,
      manifest,
      items,
      dirs: dirSummaries,
      truncated,
      limit: MAX_WATCHED_FILES,
      seq: this.sync?.currentSeq() ?? 0,
    };
  }
}
