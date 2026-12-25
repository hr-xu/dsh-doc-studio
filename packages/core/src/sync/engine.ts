/**
 * DocSyncEngine — the 6-step file watcher pipeline of docs/architecture.md §4.4.2:
 *   1. chokidar on the parent directory (atomic `.tmp` + rename safe), realpath-guarded
 *   2. per-file debounce (180ms, max wait 900ms)
 *   3. retry reads on ENOENT / EBUSY (3 × 50ms)
 *   4. SHA-256 content comparison only (never mtime + size)
 *   5. self-write echo filter (recentSelfWriteHashes, 1.5s TTL) + shadow comparison
 *   6. per-file serial handling with node-diff3 three-way merge when the editor is dirty
 * It also owns the in-process event bus (ring buffer of 256, increasing `seq`) that the
 * 6s-rotating SSE route replays from, and watches `.ds-comments/` for external MCP writes.
 */
import chokidar, { type FSWatcher } from "chokidar";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { diff3Merge } from "node-diff3";
import { isInside, resolveDocPath, toPosix } from "../paths.js";
import { SIDECAR_DIR } from "../comments/schema.js";

export interface DocumentSyncState {
  /** Absolute path of the document. */
  filePath: string;
  /** Workspace-relative POSIX path. */
  relFile: string;
  /** realpath'd workspace root. */
  workdir: string;
  approvedBaselineText: string;
  approvedBaselineHash: string;
  diskShadowText: string;
  diskShadowHash: string;
  editorDirty: boolean;
  localDraftText?: string;
  /** Cached 3-way merge keyed by (baselineHash, diskHash, draftHash) so repeat reads stay O(1) and never lose mergedText. */
  lastMerge?: { baselineHash: string; diskHash: string; draftHash: string; mergedText: string; conflictCount: number };
  /** hash -> expiresAtMs. */
  recentSelfWriteHashes: Map<string, number>;
  /** A merge conflict waiting for the human; surfaced by checkNow until resolved or re-baselined. */
  pendingConflict?: SyncSnapshot;
}

export interface SyncSnapshot {
  workdir: string;
  file: string;
  baselineText: string;
  baselineHash: string;
  diskText: string;
  diskHash: string;
  hasExternalDiff: boolean;
  editorDirty: boolean;
  hasConflict: boolean;
  conflictCount: number;
  mergedText?: string;
}

export interface SyncEvent extends SyncSnapshot {
  type: "sync";
  seq: number;
}

export interface CommentsEvent {
  type: "comments";
  seq: number;
  workdir: string;
  /** Document the comments belong to (workspace-relative). */
  file: string;
  /** What changed: 'mutation' from this Host, 'sidecar' from an external process. */
  reason: "mutation" | "sidecar";
  /** Re-anchored threads after the change — clients apply them directly instead of re-fetching. */
  threads?: unknown[];
  storageMode?: string;
  /** Highlighter marks re-anchored with the threads (present whenever the Host published a payload). */
  marks?: unknown[];
}

export interface WatchlistEvent {
  type: "watchlist";
  seq: number;
  workdir: string;
  reason: "updated" | "dir_change";
  file?: string;
  dir?: string;
}

export type DocStudioEvent = SyncEvent | CommentsEvent | WatchlistEvent;

export interface SyncEngineOptions {
  debounceMs?: number;
  maxWaitMs?: number;
  selfWriteTtlMs?: number;
  retryCount?: number;
  retryDelayMs?: number;
  /** Event bus capacity for SSE replay. */
  bufferCapacity?: number;
}

export interface AttachOptions {
  editorDirty?: boolean;
  localDraftText?: string;
}

export interface ResolveOptions {
  /** Human-approved text to write to disk (Reject of a chunk / all). */
  content: string;
  /** New approved baseline. */
  baselineContent: string;
  /** Chunks still pending review; 0 ends the Diff mode. */
  remainingChunks: number;
}

interface SharedDirWatcher {
  key: string;
  watcher: FSWatcher;
  refs: Set<string>;
  ready: Promise<void>;
}

interface WatchedFile {
  key: string;
  absKey: string;
  state: DocumentSyncState;
  directory: string;
  dirKey: string;
  timer?: NodeJS.Timeout;
  maxWaitTimer?: NodeJS.Timeout;
  running: Promise<void> | null;
}

const transient = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "EBUSY";
};

export class DocSyncEngine {
  private readonly files = new Map<string, WatchedFile>();
  private readonly filesByAbs = new Map<string, WatchedFile>();
  private readonly dirWatchers = new Map<string, SharedDirWatcher>();
  private readonly commentWatchers = new Map<string, FSWatcher>();
  /** Latest self-written sidecar JSON hash per (workdir, relFile) to suppress chokidar echoes without swallowing external reverts. */
  private readonly recentSidecarWrites = new Map<string, { hash: string; expiresAt: number }>();
  private readonly listeners = new Set<(event: DocStudioEvent) => void>();
  private readonly buffer: DocStudioEvent[] = [];
  private seq = 0;
  private disposed = false;
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly selfWriteTtlMs: number;
  private readonly retryCount: number;
  private readonly retryDelayMs: number;
  private readonly bufferCapacity: number;
  /** Replaces the raw sidecar notification with an enriched one (set by CommentService). */
  private sidecarHandler: ((workdir: string, rel: string) => void) | null = null;
  /** Fired on external disk changes before diskShadowText is overwritten (used by HistoryService). */
  private externalChangeHandler: ((workdir: string, rel: string, previousText: string, nextText: string) => void | Promise<void>) | null = null;

  constructor(options: SyncEngineOptions = {}) {
    this.debounceMs = options.debounceMs ?? 180;
    this.maxWaitMs = options.maxWaitMs ?? 900;
    this.selfWriteTtlMs = options.selfWriteTtlMs ?? 1500;
    this.retryCount = options.retryCount ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 50;
    this.bufferCapacity = options.bufferCapacity ?? 256;
  }

  /** Current state of an attached file, if any. */
  getState(workdir: string, file: string): DocumentSyncState | undefined {
    return this.files.get(this.keyOf(workdir, file))?.state;
  }

  /** Start (or re-align) tracking for a document and watch its parent directory. */
  async attach(workdir: string, file: string, options: AttachOptions & { baselineText?: string } = {}): Promise<DocumentSyncState> {
    if (this.disposed) throw new Error("DocSyncEngine is disposed");
    const root = workdir;
    const { abs, rel } = await resolveDocPath(root, file);
    const key = this.keyOf(root, rel);
    const diskText = await this.readWithRetry(abs);
    let entry = this.files.get(key);
    if (!entry) {
      const text = options.baselineText ?? diskText ?? "";
      const state: DocumentSyncState = {
        filePath: abs,
        relFile: rel,
        workdir: root,
        approvedBaselineText: text,
        approvedBaselineHash: sha(text),
        diskShadowText: diskText ?? text,
        diskShadowHash: sha(diskText ?? text),
        editorDirty: options.editorDirty ?? false,
        ...(options.localDraftText !== undefined ? { localDraftText: options.localDraftText } : {}),
        recentSelfWriteHashes: new Map(),
      };
      const directory = dirname(abs);
      const dirKey = `${root}::${toPosix(resolve(directory))}`;
      const absKey = toPosix(resolve(abs));
      entry = { key, absKey, state, directory, dirKey, running: null };
      this.files.set(key, entry);
      this.filesByAbs.set(absKey, entry);
      try {
        await this.acquireDirectoryWatcher(dirKey, directory, root, key);
      } catch (error) {
        this.files.delete(key);
        this.filesByAbs.delete(absKey);
        throw error;
      }
    } else {
      // Ensure concurrent callers also await directory watcher readiness before returning.
      const shared = this.dirWatchers.get(entry.dirKey);
      if (shared) await shared.ready;
      entry.state.workdir = root;
      entry.state.relFile = rel;
      if (options.editorDirty === false) {
        entry.state.editorDirty = false;
        entry.state.localDraftText = undefined;
        entry.state.pendingConflict = undefined;
        entry.state.lastMerge = undefined;
      } else if (options.editorDirty === true) {
        const draft = options.localDraftText;
        if (draft !== undefined && draft === entry.state.approvedBaselineText && sha(draft) === entry.state.diskShadowHash) {
          entry.state.editorDirty = false;
          entry.state.localDraftText = undefined;
          entry.state.pendingConflict = undefined;
          entry.state.lastMerge = undefined;
        } else {
          entry.state.editorDirty = true;
          if (draft !== undefined) entry.state.localDraftText = draft;
        }
      } else if (options.localDraftText !== undefined) {
        entry.state.localDraftText = options.localDraftText;
      }
    }
    return entry.state;
  }

  /** Align the approved baseline with freshly loaded text when no external diff is pending. */
  async align(workdir: string, file: string, text: string): Promise<void> {
    const entry = this.files.get(this.keyOf(workdir, file));
    if (!entry) {
      await this.attach(workdir, file, { baselineText: text });
      return;
    }
    if (entry.state.editorDirty) return;
    if (entry.state.diskShadowHash !== entry.state.approvedBaselineHash) return;
    this.setBaseline(entry, text);
    entry.state.diskShadowText = text;
    entry.state.diskShadowHash = sha(text);
  }

  /** Record text this plugin is about to write, so the echo is filtered (call BEFORE writing). */
  recordSelfWrite(workdir: string, file: string, text: string, options: { updateBaseline?: boolean } = {}): void {
    const entry = this.files.get(this.keyOf(workdir, file));
    if (!entry) return;
    const hash = sha(text);
    entry.state.recentSelfWriteHashes.set(hash, Date.now() + this.selfWriteTtlMs);
    if (options.updateBaseline) {
      this.commitSelfWrite(workdir, file, text);
    }
  }

  /** Commit baseline & clear dirty state strictly AFTER disk write succeeds (never advances on write failure). */
  commitSelfWrite(workdir: string, file: string, text: string): void {
    const entry = this.files.get(this.keyOf(workdir, file));
    if (!entry) return;
    const hash = sha(text);
    entry.state.recentSelfWriteHashes.set(hash, Date.now() + this.selfWriteTtlMs);
    this.setBaseline(entry, text);
    entry.state.diskShadowText = text;
    entry.state.diskShadowHash = hash;
    entry.state.editorDirty = false;
    entry.state.localDraftText = undefined;
    entry.state.pendingConflict = undefined;
    entry.state.lastMerge = undefined;
    this.dropStaleSyncEvents(entry.state.filePath);
  }

  setDirty(workdir: string, file: string, dirty: boolean, localDraftText?: string): void {
    const entry = this.files.get(this.keyOf(workdir, file));
    if (!entry) return;
    this.applyDirtyState(entry, dirty, localDraftText);
  }

  private applyDirtyState(entry: WatchedFile, dirty: boolean, localDraftText?: string): void {
    if (!dirty || (localDraftText !== undefined && localDraftText === entry.state.approvedBaselineText && sha(localDraftText) === entry.state.diskShadowHash)) {
      entry.state.editorDirty = false;
      entry.state.localDraftText = undefined;
      entry.state.pendingConflict = undefined;
      entry.state.lastMerge = undefined;
      return;
    }
    if (entry.state.localDraftText !== localDraftText) {
      entry.state.pendingConflict = undefined;
    }
    entry.state.editorDirty = true;
    entry.state.localDraftText = localDraftText;
  }

  /** Stop tracking a document and release its shared directory watcher if unused. */
  detach(workdir: string, file: string): void {
    const key = this.keyOf(workdir, file);
    const entry = this.files.get(key);
    if (!entry) return;
    entry.timer && clearTimeout(entry.timer);
    entry.maxWaitTimer && clearTimeout(entry.maxWaitTimer);
    this.files.delete(key);
    this.filesByAbs.delete(entry.absKey);
    const shared = this.dirWatchers.get(entry.dirKey);
    if (shared) {
      shared.refs.delete(key);
      if (shared.refs.size === 0) {
        this.dirWatchers.delete(entry.dirKey);
        void shared.watcher.close();
      }
    }
  }

  /** Record the latest sidecar JSON body written by this Host so only that exact chokidar echo is ignored. */
  recordSidecarSelfWrite(workdir: string, relFile: string, body: string): void {
    const key = `${workdir}::${toPosix(relFile)}`;
    this.recentSidecarWrites.set(key, { hash: sha(body), expiresAt: Date.now() + this.selfWriteTtlMs });
  }

  /**
   * Run the pipeline for one file right now (serialized with any pending watcher run) and return
   * the snapshot. If this call is the first to observe a genuine external disk change, it also
   * publishes the `sync` event so other subscribers never miss it.
   *
   * Optional `callerView` carries the caller's immutable `(editorDirty, localDraftText)` inside the
   * serialized queue so concurrent dirty/clean tabs never cross-contaminate each other's mergedText.
   */
  async checkNow(
    workdir: string,
    file: string,
    callerView?: { editorDirty?: boolean; localDraftText?: string; readOnly?: boolean },
  ): Promise<SyncSnapshot> {
    const entry = this.files.get(this.keyOf(workdir, file));
    if (!entry) throw new Error(`sync: ${file} is not watched`);
    // Freeze an immutable copy of callerView for this queued request.
    const immutableView = callerView
      ? {
          editorDirty: callerView.editorDirty === true,
          localDraftText: callerView.localDraftText,
          readOnly: callerView.readOnly === true,
        }
      : undefined;
    let snapshot!: SyncSnapshot;
    const next = (entry.running ?? Promise.resolve()).then(async () => {
      if (immutableView && !immutableView.readOnly) {
        this.applyDirtyState(entry, immutableView.editorDirty, immutableView.localDraftText);
      }
      snapshot = await this.run(entry, true, immutableView);
    });
    entry.running = next.catch(() => {});
    await next;
    return snapshot;
  }

  /** Reject path: write the human-approved text back, re-baseline, remember the write. */
  async resolve(workdir: string, file: string, options: ResolveOptions, rendered?: string): Promise<SyncSnapshot> {
    const entry = this.files.get(this.keyOf(workdir, file));
    if (!entry) throw new Error(`sync: ${file} is not watched`);
    const finalText = rendered ?? options.content;
    entry.state.recentSelfWriteHashes.set(sha(finalText), Date.now() + this.selfWriteTtlMs);
    entry.state.recentSelfWriteHashes.set(sha(options.content), Date.now() + this.selfWriteTtlMs);
    await atomicWrite(entry.state.filePath, finalText);
    this.setBaseline(entry, options.baselineContent);
    entry.state.editorDirty = false;
    entry.state.localDraftText = undefined;
    entry.state.pendingConflict = undefined;
    entry.state.lastMerge = undefined;
    entry.state.diskShadowText = finalText;
    entry.state.diskShadowHash = sha(finalText);
    const snap = this.snapshot(entry, finalText, options.remainingChunks <= 0 ? false : true, 0);
    // Evict older buffered `sync` events for this file and publish the resolved state so
    // newly mounted tabs replaying from `lastEventId=0` never revive a stale diff.
    this.dropStaleSyncEvents(entry.state.filePath);
    if (options.remainingChunks <= 0) {
      this.publish({ type: "sync", ...snap });
    }
    return snap;
  }

  /** Broadcast a comments change for a document (from Host mutations or external sidecar writes). */
  publishComments(workdir: string, file: string, reason: CommentsEvent["reason"], payload?: { threads: unknown[]; storageMode: string; marks?: unknown[] }): void {
    this.publish({ type: "comments", workdir, file, reason, ...(payload ? { threads: payload.threads, storageMode: payload.storageMode, ...(payload.marks ? { marks: payload.marks } : {}) } : {}) });
  }

  /** Broadcast a lightweight workspace watchlist update (explicit add/remove/reset or dir add/unlink). */
  publishWatchlist(workdir: string, reason: WatchlistEvent["reason"], extra?: { file?: string; dir?: string }): void {
    this.publish({
      type: "watchlist",
      workdir,
      reason,
      ...(extra?.file ? { file: extra.file } : {}),
      ...(extra?.dir !== undefined ? { dir: extra.dir } : {}),
    });
  }

  /** Advance a clean file's baseline to `text` and emit a clean `sync` event so open tabs drop stale diffs. */
  rebaseline(workdir: string, file: string, text: string): boolean {
    const entry = this.files.get(this.keyOf(workdir, file));
    if (!entry || entry.state.editorDirty) return false;
    this.commitSelfWrite(workdir, file, text);
    const snap = this.snapshot(entry, text, false, 0);
    this.publish({ type: "sync", ...snap });
    return true;
  }

  /** Route sidecar-change notifications through `fn` (e.g. to attach the refreshed threads). */
  setSidecarHandler(fn: ((workdir: string, rel: string) => void) | null): void {
    this.sidecarHandler = fn;
  }

  /** Hook fired when an external process modifies a watched file on disk (before updating shadow). */
  setExternalChangeHandler(fn: ((workdir: string, rel: string, previousText: string, nextText: string) => void | Promise<void>) | null): void {
    this.externalChangeHandler = fn;
  }

  /** Watch `<workdir>/.ds-comments` so external stdio MCP writes surface as `comments` events. */
  async watchComments(workdir: string): Promise<void> {
    const dir = join(workdir, SIDECAR_DIR);
    if (this.commentWatchers.has(dir)) return;
    const watcher = chokidar.watch(dir, {
      ignoreInitial: true,
      depth: 10,
      ignored: (p) => {
        const posix = toPosix(p);
        return posix.endsWith("/.history") || posix.includes("/.history/");
      },
      awaitWriteFinish: { stabilityThreshold: 50, pollInterval: 20 },
    });
    const onChange = (path: string) => {
      if (!path.endsWith(".json")) return;
      const rel = toPosix(path.slice(dir.length + 1)).replace(/\.json$/, "");
      if (!rel || rel.startsWith("..") || rel === ".history" || rel.startsWith(".history/") || rel.startsWith(".watchlist")) return;
      const sidecarKey = `${workdir}::${rel}`;
      const latest = this.recentSidecarWrites.get(sidecarKey);
      if (latest) {
        if (latest.expiresAt <= Date.now()) {
          this.recentSidecarWrites.delete(sidecarKey);
        } else {
          void readFile(path, "utf8")
            .then((raw) => {
              const cur = this.recentSidecarWrites.get(sidecarKey);
              if (cur && cur.expiresAt > Date.now() && cur.hash === sha(raw)) return;
              if (this.sidecarHandler) this.sidecarHandler(workdir, rel);
              else this.publishComments(workdir, rel, "sidecar");
            })
            .catch(() => {
              if (this.sidecarHandler) this.sidecarHandler(workdir, rel);
              else this.publishComments(workdir, rel, "sidecar");
            });
          return;
        }
      }
      if (this.sidecarHandler) this.sidecarHandler(workdir, rel);
      else this.publishComments(workdir, rel, "sidecar");
    };
    watcher.on("add", onChange).on("change", onChange).on("unlink", onChange);
    this.commentWatchers.set(dir, watcher);
  }

  subscribe(listener: (event: DocStudioEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Latest sequence number (for the closing `rotate` frame). */
  currentSeq(): number {
    return this.seq;
  }

  /** Events after `lastSeq` for one workspace (SSE replay). */
  replay(workdir: string, lastSeq: number): DocStudioEvent[] {
    return this.buffer.filter((e) => e.workdir === workdir && e.seq > lastSeq);
  }

  private publish(event: Omit<SyncEvent, "seq"> | Omit<CommentsEvent, "seq"> | Omit<WatchlistEvent, "seq">): void {
    if (this.disposed) return;
    const seq = ++this.seq;
    const full = { ...event, seq } as DocStudioEvent;
    this.buffer.push(full);
    while (this.buffer.length > this.bufferCapacity) this.buffer.shift();
    for (const listener of this.listeners) listener(full);
  }

  private dropStaleSyncEvents(absFilePath: string): void {
    const target = toPosix(resolve(absFilePath));
    for (let i = this.buffer.length - 1; i >= 0; i--) {
      const ev = this.buffer[i]!;
      if (ev.type === "sync" && toPosix(resolve(ev.workdir, ev.file)) === target) {
        this.buffer.splice(i, 1);
      }
    }
  }

  private keyOf(workdir: string, file: string): string {
    return toPosix(resolve(workdir, file));
  }

  private setBaseline(entry: WatchedFile, text: string): void {
    entry.state.approvedBaselineText = text;
    entry.state.approvedBaselineHash = sha(text);
  }

  private snapshot(
    entry: WatchedFile,
    diskText: string,
    hasExternalDiff: boolean,
    conflictCount: number,
    mergedText?: string,
    editorDirtyOverride?: boolean,
  ): SyncSnapshot {
    const s = entry.state;
    return {
      workdir: s.workdir,
      file: s.relFile,
      baselineText: s.approvedBaselineText,
      baselineHash: s.approvedBaselineHash,
      diskText,
      diskHash: sha(diskText),
      hasExternalDiff,
      editorDirty: editorDirtyOverride ?? s.editorDirty,
      hasConflict: conflictCount > 0,
      conflictCount,
      ...(mergedText !== undefined ? { mergedText } : {}),
    };
  }

  /** Compute (or reuse cached) 3-way merge keyed by `(baselineHash, diskHash, draftHash)`. */
  private computeMergeFor(s: DocumentSyncState, draftText: string, diskText: string, diskHash: string): { mergedText: string; conflictCount: number } {
    const draftHash = sha(draftText);
    if (
      s.lastMerge &&
      s.lastMerge.baselineHash === s.approvedBaselineHash &&
      s.lastMerge.diskHash === diskHash &&
      s.lastMerge.draftHash === draftHash
    ) {
      return { mergedText: s.lastMerge.mergedText, conflictCount: s.lastMerge.conflictCount };
    }
    const merged = merge3(s.approvedBaselineText, draftText, diskText);
    s.lastMerge = { baselineHash: s.approvedBaselineHash, diskHash, draftHash, ...merged };
    return merged;
  }

  /**
   * Build caller-specific snapshot keyed on all 3 hashes `(baselineHash, diskHash, draftHash)`.
   * When `callerView` is supplied, the result is strictly computed from that caller's immutable draft
   * so concurrent tabs never receive each other's merged text, and modifying a draft to resolve a
   * conflict immediately clears the old conflict regardless of `readOnly`.
   */
  private snapshotForView(
    entry: WatchedFile,
    diskText: string,
    diskHash: string,
    callerView?: { editorDirty?: boolean; localDraftText?: string; readOnly?: boolean },
  ): SyncSnapshot {
    const s = entry.state;
    const hasExternalDiff = diskHash !== s.approvedBaselineHash;
    const effectiveDirty = callerView ? callerView.editorDirty === true : s.editorDirty;
    const effectiveDraft = callerView ? callerView.localDraftText : s.localDraftText;
    if (hasExternalDiff && effectiveDirty && effectiveDraft !== undefined && effectiveDraft !== s.approvedBaselineText) {
      const { mergedText, conflictCount } = this.computeMergeFor(s, effectiveDraft, diskText, diskHash);
      return this.snapshot(entry, diskText, true, conflictCount, mergedText, true);
    }
    return this.snapshot(entry, diskText, hasExternalDiff, 0, undefined, effectiveDirty);
  }

  /** Steps 3–6 for one file: read, hash, echo-filter, merge or emit. */
  private async run(
    entry: WatchedFile,
    emit: boolean,
    callerView?: { editorDirty?: boolean; localDraftText?: string; readOnly?: boolean },
  ): Promise<SyncSnapshot> {
    const s = entry.state;
    const diskText = await this.readWithRetry(s.filePath);
    if (diskText === undefined) return this.snapshotForView(entry, s.diskShadowText, s.diskShadowHash, callerView);
    const diskHash = sha(diskText);
    this.pruneSelfWrites(s);
    // Step 5 — self-write echo or already-known shadow: adopt silently, always computing
    // the exact 3-way merge result for `(baselineHash, diskHash, callerDraftHash)`.
    if (s.recentSelfWriteHashes.has(diskHash) || diskHash === s.diskShadowHash) {
      s.diskShadowText = diskText;
      s.diskShadowHash = diskHash;
      return this.snapshotForView(entry, diskText, diskHash, callerView);
    }
    // Step 6 — external change (brand-new disk content not yet published).
    const prevShadow = s.diskShadowText;
    if (this.externalChangeHandler && prevShadow !== diskText) {
      await Promise.resolve(this.externalChangeHandler(s.workdir, s.relFile, prevShadow, diskText)).catch(() => {});
    }
    if (!s.editorDirty || s.localDraftText === undefined || s.localDraftText === s.approvedBaselineText) {
      s.editorDirty = false;
      s.localDraftText = undefined;
      s.diskShadowText = diskText;
      s.diskShadowHash = diskHash;
      s.pendingConflict = undefined;
      s.lastMerge = undefined;
      const hostSnap = this.snapshot(entry, diskText, diskHash !== s.approvedBaselineHash, 0);
      if (emit) this.publish({ type: "sync", ...hostSnap });
      return callerView ? this.snapshotForView(entry, diskText, diskHash, callerView) : hostSnap;
    }
    const { mergedText, conflictCount } = this.computeMergeFor(s, s.localDraftText, diskText, diskHash);
    s.diskShadowText = diskText;
    s.diskShadowHash = diskHash;
    const hostSnap = this.snapshot(entry, diskText, diskHash !== s.approvedBaselineHash, conflictCount, mergedText);
    s.pendingConflict = conflictCount > 0 ? hostSnap : undefined;
    if (emit) this.publish({ type: "sync", ...hostSnap });
    return callerView ? this.snapshotForView(entry, diskText, diskHash, callerView) : hostSnap;
  }

  private pruneSelfWrites(s: DocumentSyncState): void {
    const now = Date.now();
    for (const [hash, expires] of s.recentSelfWriteHashes) if (expires <= now) s.recentSelfWriteHashes.delete(hash);
  }

  private async readWithRetry(abs: string): Promise<string | undefined> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await readFile(abs, "utf8");
      } catch (error) {
        if (!transient(error) || attempt >= this.retryCount) return undefined;
        await sleep(this.retryDelayMs);
      }
    }
  }

  private async acquireDirectoryWatcher(dirKey: string, directory: string, root: string, fileKey: string): Promise<void> {
    let shared = this.dirWatchers.get(dirKey);
    if (!shared) {
      const watcher = chokidar.watch(directory, { ignoreInitial: true, depth: 0 });
      const onChange = (path: string) => {
        if (!isInside(root, path)) return;
        const entry = this.filesByAbs.get(toPosix(resolve(path)));
        if (entry && entry.dirKey === dirKey) this.schedule(entry);
      };
      watcher.on("change", onChange).on("add", onChange).on("unlink", onChange).on("error", () => {});
      // The first edit may be an immediate atomic rename after openDoc resolves.
      // chokidar suppresses initial discovery events; wait for its subscription.
      const ready = new Promise<void>((res, rej) => {
        const onReady = () => {
          watcher.off("error", onErr);
          res();
        };
        const onErr = (error: unknown) => {
          watcher.off("ready", onReady);
          void watcher.close();
          if (this.dirWatchers.get(dirKey)?.watcher === watcher) this.dirWatchers.delete(dirKey);
          rej(error);
        };
        watcher.once("ready", onReady).once("error", onErr);
      });
      shared = { key: dirKey, watcher, refs: new Set(), ready };
      this.dirWatchers.set(dirKey, shared);
    }
    shared.refs.add(fileKey);
    await shared.ready;
  }

  /** Number of active shared directory watchers (exposed for diagnostics/tests). */
  get activeDirectoryWatcherCount(): number {
    return this.dirWatchers.size;
  }

  private schedule(entry: WatchedFile): void {
    entry.timer && clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.maxWaitTimer && clearTimeout(entry.maxWaitTimer);
      entry.maxWaitTimer = undefined;
      void this.serialize(entry);
    }, this.debounceMs);
    if (!entry.maxWaitTimer) {
      entry.maxWaitTimer = setTimeout(() => {
        entry.timer && clearTimeout(entry.timer);
        entry.timer = undefined;
        entry.maxWaitTimer = undefined;
        void this.serialize(entry);
      }, this.maxWaitMs);
    }
  }

  private serialize(entry: WatchedFile): Promise<void> {
    const next = (entry.running ?? Promise.resolve()).then(async () => {
      await this.run(entry, true);
    });
    entry.running = next.catch(() => {});
    return next;
  }

  /** Close every watcher, timer and listener. */
  dispose(): void {
    this.disposed = true;
    for (const entry of this.files.values()) {
      entry.timer && clearTimeout(entry.timer);
      entry.maxWaitTimer && clearTimeout(entry.maxWaitTimer);
    }
    this.files.clear();
    this.filesByAbs.clear();
    for (const shared of this.dirWatchers.values()) void shared.watcher.close();
    this.dirWatchers.clear();
    for (const watcher of this.commentWatchers.values()) void watcher.close();
    this.commentWatchers.clear();
    this.recentSidecarWrites.clear();
    this.listeners.clear();
  }
}

/** Standard SSE frame: `id: <seq>\nevent: <type>\ndata: <json>\n\n`. */
export function formatSse(event: DocStudioEvent | { type: "rotate"; seq: number }): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Line-level three-way merge with node-diff3 (a = local draft, o = approved baseline, b = disk). */
export function merge3(base: string, draft: string, disk: string): { mergedText: string; conflictCount: number } {
  const split = (text: string) => text.split("\n");
  const regions = diff3Merge(split(draft), split(base), split(disk), { excludeFalseConflicts: true });
  const parts: string[] = [];
  let conflictCount = 0;
  for (const region of regions) {
    if (region.ok) parts.push(region.ok.join("\n"));
    else {
      conflictCount++;
      // Keep the human's text; the disk side is surfaced through hasConflict for the banner.
      parts.push(region.conflict.a.join("\n"));
    }
  }
  return { mergedText: parts.join("\n"), conflictCount };
}

export async function atomicWrite(abs: string, text: string): Promise<void> {
  const tmp = `${abs}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, abs);
  await rm(tmp, { force: true }).catch(() => {});
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
