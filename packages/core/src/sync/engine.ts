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

export type DocStudioEvent = SyncEvent | CommentsEvent;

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

interface WatchedFile {
  state: DocumentSyncState;
  directory: string;
  watcher: FSWatcher;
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
  private readonly commentWatchers = new Map<string, FSWatcher>();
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
      entry = { state, directory: dirname(abs), watcher: await this.watchDirectory(dirname(abs), root), running: null };
      this.files.set(key, entry);
    } else {
      entry.state.workdir = root;
      entry.state.relFile = rel;
      if (options.editorDirty === false) {
        entry.state.editorDirty = false;
        entry.state.localDraftText = undefined;
        entry.state.pendingConflict = undefined;
      } else if (options.editorDirty === true) {
        const draft = options.localDraftText;
        if (draft !== undefined && draft === entry.state.approvedBaselineText && sha(draft) === entry.state.diskShadowHash) {
          entry.state.editorDirty = false;
          entry.state.localDraftText = undefined;
          entry.state.pendingConflict = undefined;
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
    this.dropStaleSyncEvents(entry.state.filePath);
  }

  setDirty(workdir: string, file: string, dirty: boolean, localDraftText?: string): void {
    const entry = this.files.get(this.keyOf(workdir, file));
    if (!entry) return;
    if (!dirty || (localDraftText !== undefined && localDraftText === entry.state.approvedBaselineText && sha(localDraftText) === entry.state.diskShadowHash)) {
      entry.state.editorDirty = false;
      entry.state.localDraftText = undefined;
      entry.state.pendingConflict = undefined;
      return;
    }
    entry.state.editorDirty = true;
    entry.state.localDraftText = localDraftText;
  }

  /** Run the pipeline for one file right now and return the resulting snapshot (no event emitted). */
  async checkNow(workdir: string, file: string): Promise<SyncSnapshot> {
    const entry = this.files.get(this.keyOf(workdir, file));
    if (!entry) throw new Error(`sync: ${file} is not watched`);
    return this.run(entry, false);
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
      if (!rel || rel.startsWith("..") || rel === ".history" || rel.startsWith(".history/")) return;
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

  private publish(event: Omit<SyncEvent, "seq"> | Omit<CommentsEvent, "seq">): void {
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

  private snapshot(entry: WatchedFile, diskText: string, hasExternalDiff: boolean, conflictCount: number, mergedText?: string): SyncSnapshot {
    const s = entry.state;
    return {
      workdir: s.workdir,
      file: s.relFile,
      baselineText: s.approvedBaselineText,
      baselineHash: s.approvedBaselineHash,
      diskText,
      diskHash: sha(diskText),
      hasExternalDiff,
      editorDirty: s.editorDirty,
      hasConflict: conflictCount > 0,
      conflictCount,
      ...(mergedText !== undefined ? { mergedText } : {}),
    };
  }

  /** Steps 3–6 for one file: read, hash, echo-filter, merge or emit. */
  private async run(entry: WatchedFile, emit: boolean): Promise<SyncSnapshot> {
    const s = entry.state;
    const diskText = await this.readWithRetry(s.filePath);
    if (diskText === undefined) return this.snapshot(entry, s.diskShadowText, s.diskShadowHash !== s.approvedBaselineHash, 0);
    const diskHash = sha(diskText);
    this.pruneSelfWrites(s);
    // Step 5 — self-write echo or already-known shadow: adopt silently.
    if (s.recentSelfWriteHashes.has(diskHash) || diskHash === s.diskShadowHash) {
      s.diskShadowText = diskText;
      s.diskShadowHash = diskHash;
      if (s.pendingConflict) return { ...s.pendingConflict, editorDirty: s.editorDirty };
      return this.snapshot(entry, diskText, diskHash !== s.approvedBaselineHash, 0);
    }
    // Step 6 — external change.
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
      const snap = this.snapshot(entry, diskText, diskHash !== s.approvedBaselineHash, 0);
      if (emit) this.publish({ type: "sync", ...snap });
      return snap;
    }
    const { mergedText, conflictCount } = merge3(s.approvedBaselineText, s.localDraftText, diskText);
    s.diskShadowText = diskText;
    s.diskShadowHash = diskHash;
    const snap = this.snapshot(entry, diskText, diskHash !== s.approvedBaselineHash, conflictCount, mergedText);
    s.pendingConflict = conflictCount > 0 ? snap : undefined;
    if (emit) this.publish({ type: "sync", ...snap });
    return snap;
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

  private async watchDirectory(directory: string, root: string): Promise<FSWatcher> {
    const watcher = chokidar.watch(directory, { ignoreInitial: true, depth: 0 });
    const onChange = (path: string) => {
      if (!isInside(root, path)) return;
      for (const entry of this.files.values()) {
        if (entry.directory === directory && entry.state.filePath === path) this.schedule(entry);
      }
    };
    watcher.on("change", onChange).on("add", onChange).on("unlink", onChange).on("error", () => {});
    // The first edit may be an immediate atomic rename after openDoc resolves.
    // chokidar suppresses initial discovery events; wait for its subscription.
    await new Promise<void>((resolve, reject) => {
      const ready = () => { watcher.off("error", failed); resolve(); };
      const failed = (error: unknown) => { watcher.off("ready", ready); void watcher.close(); reject(error); };
      watcher.once("ready", ready).once("error", failed);
    });
    return watcher;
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
      void entry.watcher.close();
    }
    this.files.clear();
    for (const watcher of this.commentWatchers.values()) void watcher.close();
    this.commentWatchers.clear();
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
