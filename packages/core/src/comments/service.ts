/**
 * CommentService — the host-agnostic façade over the two storage drivers, re-anchoring
 * threads on every read and guarding every path against workspace escapes.
 * Shared verbatim by the DSH Host routes/tools and the stdio MCP server.
 */
import { createHash } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { FuzzyAnchorEngine, anchorFromQuote, createTextQuoteAnchor, contextLines, endLineOf, lineOf, lineStartOffsets, type AnchorResolution } from "./anchor.js";
import { InlineBlockCommentAdapter } from "./adapters/inline.js";
import { atomicWrite } from "../sync/engine.js";
import { serialize, withFileLock } from "./lock.js";
import { SidecarJsonAdapter } from "./adapters/sidecar.js";
import { HistoryService } from "../history/service.js";
import type { SnapshotReason } from "../history/types.js";
import { WatchlistService } from "../watchlist/service.js";
import {
  type CommentMessage,
  CommentMessageSchema,
  type CommentThread,
  CommentThreadSchema,
  ListStatusSchema,
  MARK_KINDS,
  isActionableMarkKind,
  type Mark,
  type MarkKind,
  MarkNoteMaxLength,
  MarkSchema,
  type StorageMode,
  SUPPORTED_EXTENSIONS,
  type TextQuoteAnchor,
  TextQuoteAnchorSchema,
} from "./schema.js";
import { PathError, resolveDocPath, resolveWorkdir, shortId, toPosix } from "../paths.js";
import { type DocStudioEvent, type DocSyncEngine, formatSse, type ResolveOptions, type SyncSnapshot } from "../sync/engine.js";

export class ServiceError extends Error {
  readonly status: number;
  readonly code: string;
  /** Machine-readable context (e.g. the current document on a version conflict). */
  readonly details?: Record<string, unknown>;

  constructor(message: string, status = 400, code = "DOC_STUDIO", details?: Record<string, unknown>) {
    super(message);
    this.name = "ServiceError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface LoadedDoc {
  file: string;
  /** Canonical absolute filesystem path of this document. */
  absPath: string;
  /** Properly percent-encoded `file://` URL for copying/opening links. */
  fileUrl: string;
  content: string;
  storageMode: StorageMode;
  threads: CommentThread[];
  /** Highlighter marks resolved against `content` (always stored in the sidecar). */
  marks: Mark[];
  /** SHA-256 of `content`; the client's approved baseline. */
  baselineHash: string;
}

export interface ThreadMutationResult {
  thread: CommentThread;
  threads: CommentThread[];
  /** Present only when the inline driver rewrote the document. */
  updatedDocText?: string;
}

export interface ServiceOptions {
  /** Fallback workspace when a call omits `workdir`. */
  defaultWorkdir?: string;
  /** Custom HistoryService instance, or `false` to disable automatic version snapshots. */
  history?: HistoryService | false;
}

const SKIP_DIRS = new Set(["node_modules", ".git", ".ds-comments", ".DS_Store"]);
const MAX_FILES = 5000;

export class CommentService {
  private readonly engine = new FuzzyAnchorEngine();
  private readonly adapters = new Map<string, { sidecar: SidecarJsonAdapter; inline: InlineBlockCommentAdapter }>();

  private sync?: DocSyncEngine;
  readonly history?: HistoryService;
  readonly watchlist: WatchlistService;

  constructor(private readonly options: ServiceOptions = {}) {
    this.watchlist = new WatchlistService({ defaultWorkdir: options.defaultWorkdir });
    if (options.history !== false) {
      this.history = options.history ?? new HistoryService();
      this.history.attachComments(this);
      const history = this.history;
      this.watchlist.setRebaselineHandler(async (root, rel, diskText) => {
        await history.captureQuietly(root, rel, diskText, { reason: "sync_resolved" });
      });
    }
  }

  /** Connect the DocSyncEngine: every write then registers a self-write and mutations broadcast `comments`. */
  attachSync(engine: DocSyncEngine | undefined): void {
    this.sync = engine;
    this.watchlist.attachSync(engine);
    // External sidecar writes (stdio MCP) arrive as bare notifications; enrich them with the
    // re-anchored threads so clients apply one self-contained, ordered event.
    engine?.setSidecarHandler((workdir, rel) => {
      void this.loadDoc(workdir, rel)
        .then((doc) => engine.publishComments(workdir, rel, "sidecar", { threads: doc.threads, storageMode: doc.storageMode, marks: doc.marks }))
        .catch(() => engine.publishComments(workdir, rel, "sidecar"));
    });
    if (this.history) {
      const history = this.history;
      engine?.setExternalChangeHandler((workdir, rel, prev, next) => history.captureExternalChange(workdir, rel, prev, next));
    }
  }

  /** Latest event sequence (clients drop responses older than what they already applied). */
  currentSeq(): number {
    return this.sync?.currentSeq() ?? 0;
  }

  /** Resolve and validate a workspace root (falls back to the configured default). */
  async workdir(workdir?: string): Promise<string> {
    const target = workdir ?? this.options.defaultWorkdir;
    if (!target) throw new ServiceError("workdir is required", 400, "WORKDIR_REQUIRED");
    return resolveWorkdir(target);
  }

  /** All `.md` / `.tex` files under the workspace as POSIX-relative paths. */
  async listFiles(workdir?: string): Promise<string[]> {
    const root = await this.workdir(workdir);
    const out: string[] = [];
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 12 || out.length >= MAX_FILES) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (out.length >= MAX_FILES) return;
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(abs, depth + 1);
        } else if (SUPPORTED_EXTENSIONS.some((ext) => entry.name.toLowerCase().endsWith(ext))) {
          out.push(toPosix(abs.slice(root.length + 1)));
        }
      }
    };
    await walk(root, 0);
    return out;
  }

  /**
   * Storage mode in force for a document: an explicit inline marker wins (a sidecar file may
   * exist beside it for the marks, which are never embedded), then the sidecar file, then
   * inline blocks, then the default.
   */
  async detectMode(root: string, rel: string, content: string): Promise<StorageMode> {
    const adapters = this.adaptersFor(root);
    if ((await adapters.sidecar.readModeMarker(rel)) === "inline") return "inline";
    if (await adapters.sidecar.exists(rel)) return "sidecar";
    if (content.includes("@ds-comment:start")) return "inline";
    return "sidecar";
  }

  async loadDoc(workdir: string | undefined, file: string): Promise<LoadedDoc> {
    const root = await this.workdir(workdir);
    const { rel } = await resolveDocPath(root, file);
    const abs = join(root, rel);
    let content: string;
    try {
      content = await readFile(abs, "utf8");
    } catch (error) {
      throw new ServiceError(`cannot read ${rel}: ${(error as Error).message}`, 404, "FILE_NOT_FOUND");
    }
    const storageMode = await this.detectMode(root, rel, content);
    const raw = await this.adaptersFor(root)[storageMode].load(rel, content);
    const threads = await this.resolveThreads(root, rel, content, raw, storageMode);
    const marks = await this.marksOf(root, rel, content, storageMode);
    if (this.sync) {
      await this.sync.align(root, rel, content);
      await this.sync.watchComments(root).catch(() => {});
    }
    if (this.history) {
      const latest = await this.history.store.latest(root, rel).catch(() => undefined);
      await this.history.captureQuietly(root, rel, content, { reason: latest ? "external" : "initial" });
    }
    return {
      file: rel,
      absPath: abs,
      fileUrl: pathToFileURL(abs).href,
      content,
      storageMode,
      threads,
      marks,
      baselineHash: sha256(content),
    };
  }

  /**
   * Lightweight read-only annotation snapshot for one document (single file read,
   * resolves threads + marks together, no sync.align or history snapshot side effects).
   */
  async loadDocAnnotations(
    workdir: string | undefined,
    file: string,
  ): Promise<{ file: string; storageMode: StorageMode; threads: CommentThread[]; marks: Mark[] }> {
    const root = await this.workdir(workdir);
    const { rel } = await resolveDocPath(root, file);
    const abs = join(root, rel);
    let content: string;
    try {
      content = await readFile(abs, "utf8");
    } catch (error) {
      throw new ServiceError(`cannot read ${rel}: ${(error as Error).message}`, 404, "FILE_NOT_FOUND");
    }
    const storageMode = await this.detectMode(root, rel, content);
    const raw = await this.adaptersFor(root)[storageMode].load(rel, content);
    const threads = await this.resolveThreads(root, rel, content, raw, storageMode);
    const marks = await this.marksOf(root, rel, content, storageMode);
    return { file: rel, storageMode, threads, marks };
  }

  /**
   * Lightweight dependency watch registration for LaTeX `\input` subfiles:
   * attaches them to DocSyncEngine (reusing shared directory watchers) without
   * triggering `loadDoc` parsing or creating history snapshots.
   */
  async watchTexProjectFiles(workdir: string | undefined, projectFiles: readonly string[]): Promise<void> {
    if (!this.sync || projectFiles.length === 0) return;
    const root = await this.workdir(workdir);
    for (const file of projectFiles) {
      try {
        const { rel } = await resolveDocPath(root, file);
        if (!this.sync.getState(root, rel)) {
          await this.sync.attach(root, rel);
        }
      } catch {
        // Ignore missing or external files
      }
    }
  }

  /**
   * Save edited content. Pass `expectedHash` (the loaded baselineHash) to refuse overwriting a
   * document someone else changed meanwhile: the call then fails with 409 VERSION_CONFLICT and
   * the current disk content in `details`.
   */
  async saveDoc(
    workdir: string | undefined,
    file: string,
    content: string,
    options: { expectedHash?: string; skipHistory?: boolean; historyReason?: SnapshotReason } = {},
  ): Promise<{ ok: true; baselineHash: string; content: string; updatedDocText?: string }> {
    const root = await this.workdir(workdir);
    const { rel } = await resolveDocPath(root, file);
    const current = await readOptional(join(root, rel));
    if (current === undefined) throw new ServiceError(`cannot read ${rel}`, 404, "FILE_NOT_FOUND");
    this.assertUnchanged(options.expectedHash, current, rel);
    const res = await this.writeDoc(root, rel, current, content);
    if (this.history && !options.skipHistory) {
      await this.history.captureQuietly(root, rel, current, { reason: "initial" });
      await this.history.captureQuietly(root, rel, res.content, { reason: options.historyReason ?? "manual" });
    }
    this.watchlist.markSeen(root, rel);
    return res;
  }

  /**
   * Run a read-modify-write for one document exclusively: in-process serialisation plus a
   * cross-process lock file, so Host routes, DSH tools and an external stdio MCP process take
   * turns instead of overwriting each other's threads.
   */
  private async exclusive<T>(workdir: string | undefined, file: string, fn: () => Promise<T>): Promise<T> {
    const root = await this.workdir(workdir);
    const { rel } = await resolveDocPath(root, file);
    return this.locked(root, rel, fn);
  }

  private locked<T>(root: string, rel: string, fn: () => Promise<T>): Promise<T> {
    return serialize(`${root}::${rel}`, () => withFileLock(join(root, rel), fn));
  }

  /** Fail with 409 when the document on disk no longer matches the version the caller saw. */
  private assertUnchanged(expectedHash: string | undefined, current: string, rel: string): void {
    if (expectedHash !== undefined && sha256(current) !== expectedHash) {
      throw new ServiceError(`${rel} changed on disk since it was loaded`, 409, "VERSION_CONFLICT", {
        file: rel,
        expectedHash,
        currentHash: sha256(current),
        currentContent: current,
      });
    }
  }

  /**
   * Apply a candidate revision (e.g. from ⌘K or an AI rewrite) hunk by hunk onto the version the
   * caller reviewed: `baseHash` must equal the document on disk, otherwise 409 VERSION_CONFLICT.
   * Each edit replaces [from, to) of that base text; edits are applied back-to-front.
   */
  async applyRevision(input: { workdir?: string; file: string; baseHash: string; edits: Array<{ from: number; to: number; insert: string }> }): Promise<{ ok: true; baselineHash: string; content: string; updatedDocText?: string }> {
    if (!Array.isArray(input.edits) || input.edits.length === 0) throw new ServiceError("edits must not be empty", 400, "BAD_REQUEST");
    const root = await this.workdir(input.workdir);
    const { rel } = await resolveDocPath(root, input.file);
    const current = await readOptional(join(root, rel));
    if (current === undefined) throw new ServiceError(`cannot read ${rel}`, 404, "FILE_NOT_FOUND");
    this.assertUnchanged(input.baseHash, current, rel);
    let content = current;
    const sorted = [...input.edits].sort((a, b) => b.from - a.from);
    for (let i = 0; i < sorted.length; i++) {
      const { from, to, insert } = sorted[i]!;
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to > content.length) {
        throw new ServiceError(`edit ${i} is out of range`, 400, "BAD_REQUEST");
      }
      if (i > 0 && sorted[i - 1]!.from < to) throw new ServiceError(`edit ${i} overlaps another edit`, 400, "BAD_REQUEST");
      content = content.slice(0, from) + insert + content.slice(to);
    }
    if (this.history) {
      await this.history.captureQuietly(root, rel, current, { reason: "initial" });
    }
    const res = await this.writeDoc(root, rel, current, content);
    if (this.history) {
      await this.history.captureQuietly(root, rel, res.content, { reason: "ai_edit" });
    }
    return res;
  }

  /** Atomically write new document text, re-embed inline comment blocks and refresh the baseline. */
  private async writeDoc(root: string, rel: string, current: string, content: string, expectedHash?: string): Promise<{ ok: true; baselineHash: string; content: string; updatedDocText?: string }> {
    return this.locked(root, rel, async () => {
    // Re-read under the lock so the version check and the write are one atomic step.
    const latest = await readOptional(join(root, rel));
    if (latest === undefined) throw new ServiceError(`cannot read ${rel}`, 404, "FILE_NOT_FOUND");
    this.assertUnchanged(expectedHash ?? sha256(current), latest, rel);
    current = latest;
    const storageMode = await this.detectMode(root, rel, current);
    const raw = await this.adaptersFor(root)[storageMode].load(rel, current);
    // Register echo hash before writing; only advance baseline & clear dirty AFTER atomicWrite succeeds.
    this.sync?.recordSelfWrite(root, rel, content);
    await atomicWrite(join(root, rel), content);
    this.sync?.commitSelfWrite(root, rel, content);
    await this.pruneResolvedActionableMarks(root, rel, content, storageMode);
    const persisted = await this.persist(root, rel, content, raw, storageMode);
    return { ok: true, content: persisted.content, baselineHash: sha256(persisted.content), ...(persisted.updatedDocText ? { updatedDocText: persisted.updatedDocText } : {}) };
    });
  }

  async listThreads(
    workdir: string | undefined,
    file: string | undefined,
    options: { status?: z.infer<typeof ListStatusSchema>; includeContext?: boolean } = {},
  ): Promise<Array<CommentThread & { currentStartLine?: number; currentEndLine?: number; context?: string }>> {
    const root = await this.workdir(workdir);
    const files = file !== undefined ? [(await resolveDocPath(root, file)).rel] : await this.filesWithComments(root);
    const status = options.status ?? "open";
    const out: Array<CommentThread & { currentStartLine?: number; currentEndLine?: number; context?: string }> = [];
    for (const rel of files) {
      const doc = await this.loadDoc(root, rel);
      for (const thread of doc.threads) {
        if (status !== "all" && thread.status !== status) continue;
        const range = thread.resolvedRange;
        out.push({
          ...thread,
          ...(range ? { currentStartLine: range.startLine, currentEndLine: range.endLine } : {}),
          ...(options.includeContext && range ? { context: contextLines(doc.content, range) } : {}),
        });
      }
    }
    return out;
  }

  async addThread(input: {
    workdir?: string;
    file: string;
    scope?: "selection" | "file";
    anchor?: TextQuoteAnchor;
    quote?: string;
    hintLine?: number;
    body: string;
    author?: string;
    role?: "human" | "agent";
  }): Promise<ThreadMutationResult> {
    return this.exclusive(input.workdir, input.file, async () => {
    const doc = await this.loadDoc(input.workdir, input.file);
    let anchor = input.anchor;
    const scope = input.scope ?? "selection";
    if (!anchor && scope === "selection") {
      const quote = input.quote ?? "";
      if (quote.length === 0) throw new ServiceError("selection threads need an anchor or a quote", 400, "ANCHOR_REQUIRED");
      anchor = anchorFromQuote(doc.content, quote, input.hintLine) ?? undefined;
      if (!anchor) throw new ServiceError(`quote not found in ${doc.file}: ${JSON.stringify(quote.slice(0, 60))}`, 400, "QUOTE_NOT_FOUND");
    }
    if (scope === "selection" && !anchor) throw new ServiceError("selection threads need an anchor", 400, "ANCHOR_REQUIRED");
    const now = new Date().toISOString();
    const role = input.role ?? "human";
    const thread: CommentThread = {
      id: shortId("c"),
      file: doc.file,
      scope,
      ...(anchor ? { anchor } : {}),
      status: "open",
      messages: [{ id: shortId("m"), author: input.author ?? "user", role, body: input.body, createdAt: now }],
      updatedAt: now,
    };
    const result = await this.persist(input.workdir, doc.file, doc.content, [...doc.threads, thread], doc.storageMode);
    return { ...result, thread: result.threads.find((t) => t.id === thread.id)! };
    });
  }

  async replyThread(input: { workdir?: string; file: string; threadId: string; body: string; author?: string; role?: "human" | "agent" }): Promise<ThreadMutationResult> {
    return this.exclusive(input.workdir, input.file, async () => {
    const doc = await this.loadDoc(input.workdir, input.file);
    const target = doc.threads.find((t) => t.id === input.threadId);
    if (!target) throw new ServiceError(`thread ${input.threadId} not found in ${doc.file}`, 404, "THREAD_NOT_FOUND");
    const role = input.role ?? "agent";
    const now = new Date().toISOString();
    const thread: CommentThread = {
      ...target,
      // An agent reply always hands the thread back to the human for review.
      status: role === "agent" ? "open" : target.status,
      messages: [...target.messages, { id: shortId("m"), author: input.author ?? (role === "agent" ? "agent" : "user"), role, body: input.body, createdAt: now }],
      updatedAt: now,
    };
    const result = await this.persist(input.workdir, doc.file, doc.content, doc.threads.map((t) => (t.id === thread.id ? thread : t)), doc.storageMode);
    return { ...result, thread: result.threads.find((t) => t.id === thread.id)! };
    });
  }

  async resolveThread(input: { workdir?: string; file: string; threadId: string; status?: "resolved" | "open"; resolutionNote?: string }): Promise<ThreadMutationResult> {
    return this.exclusive(input.workdir, input.file, async () => {
    const doc = await this.loadDoc(input.workdir, input.file);
    const target = doc.threads.find((t) => t.id === input.threadId);
    if (!target) throw new ServiceError(`thread ${input.threadId} not found in ${doc.file}`, 404, "THREAD_NOT_FOUND");
    const status = input.status ?? "resolved";
    const now = new Date().toISOString();
    const messages = input.resolutionNote
      ? [...target.messages, { id: shortId("m"), author: "user", role: "human" as const, body: input.resolutionNote, createdAt: now }]
      : target.messages;
    const thread: CommentThread = { ...target, status, messages, updatedAt: now };
    const result = await this.persist(input.workdir, doc.file, doc.content, doc.threads.map((t) => (t.id === thread.id ? thread : t)), doc.storageMode);
    return { ...result, thread: result.threads.find((t) => t.id === thread.id)! };
    });
  }

  /** Edit the body of one message (human or agent). */
  async editMessage(input: { workdir?: string; file: string; threadId: string; messageId: string; body: string }): Promise<ThreadMutationResult> {
    return this.exclusive(input.workdir, input.file, async () => {
    if (typeof input.body !== "string" || input.body.trim().length === 0) throw new ServiceError("message body must not be empty", 400, "BAD_REQUEST");
    const doc = await this.loadDoc(input.workdir, input.file);
    const target = doc.threads.find((t) => t.id === input.threadId);
    if (!target) throw new ServiceError(`thread ${input.threadId} not found in ${doc.file}`, 404, "THREAD_NOT_FOUND");
    if (!target.messages.some((m) => m.id === input.messageId)) throw new ServiceError(`message ${input.messageId} not found`, 404, "MESSAGE_NOT_FOUND");
    const now = new Date().toISOString();
    const thread: CommentThread = {
      ...target,
      messages: target.messages.map((m) => (m.id === input.messageId ? { ...m, body: input.body, editedAt: now } : m)),
      updatedAt: now,
    };
    const result = await this.persist(input.workdir, doc.file, doc.content, doc.threads.map((t) => (t.id === thread.id ? thread : t)), doc.storageMode);
    return { ...result, thread: result.threads.find((t) => t.id === thread.id)! };
    });
  }

  /** Delete one message; a thread left without messages is removed as a whole (snapshot returned for undo). */
  async deleteMessage(input: { workdir?: string; file: string; threadId: string; messageId: string }): Promise<{ threads: CommentThread[]; thread: CommentThread | null; removedThread: CommentThread | null; deletedMessage: CommentMessage; updatedDocText?: string }> {
    return this.exclusive(input.workdir, input.file, async () => {
    const doc = await this.loadDoc(input.workdir, input.file);
    const target = doc.threads.find((t) => t.id === input.threadId);
    if (!target) throw new ServiceError(`thread ${input.threadId} not found in ${doc.file}`, 404, "THREAD_NOT_FOUND");
    if (!target.messages.some((m) => m.id === input.messageId)) throw new ServiceError(`message ${input.messageId} not found`, 404, "MESSAGE_NOT_FOUND");
    const now = new Date().toISOString();
    const remaining = target.messages.filter((m) => m.id !== input.messageId);
    const deletedMessage = target.messages.find((m) => m.id === input.messageId)!;
    if (remaining.length === 0) {
      const removed = await this.removeThreads(input.workdir, doc, [target]);
      return { ...removed, thread: null, deletedMessage };
    }
    const thread: CommentThread = { ...target, messages: remaining, updatedAt: now };
    const result = await this.persist(input.workdir, doc.file, doc.content, doc.threads.map((t) => (t.id === thread.id ? thread : t)), doc.storageMode);
    return { threads: result.threads, thread: result.threads.find((t) => t.id === thread.id)!, removedThread: null, deletedMessage, ...(result.updatedDocText ? { updatedDocText: result.updatedDocText } : {}) };
    });
  }

  /** Delete whole threads; the returned snapshots are what `restoreThread` accepts to undo. */
  async deleteThread(input: { workdir?: string; file: string; threadId: string }): Promise<{ threads: CommentThread[]; removed: CommentThread; updatedDocText?: string }> {
    return this.exclusive(input.workdir, input.file, async () => {
    const doc = await this.loadDoc(input.workdir, input.file);
    const target = doc.threads.find((t) => t.id === input.threadId);
    if (!target) throw new ServiceError(`thread ${input.threadId} not found in ${doc.file}`, 404, "THREAD_NOT_FOUND");
    const result = await this.removeThreads(input.workdir, doc, [target]);
    return { threads: result.threads, removed: result.removedThread!, ...(result.updatedDocText ? { updatedDocText: result.updatedDocText } : {}) };
    });
  }

  /** Undo a deletion: re-insert a thread snapshot (anchor is re-resolved against the current text). */
  async restoreThread(input: { workdir?: string; file: string; thread: CommentThread }): Promise<ThreadMutationResult> {
    return this.exclusive(input.workdir, input.file, async () => {
    const doc = await this.loadDoc(input.workdir, input.file);
    const { orphaned: _o, resolvedRange: _r, ...snapshot } = input.thread;
    const parsed = CommentThreadSchema.safeParse(snapshot);
    if (!parsed.success) throw new ServiceError("invalid thread snapshot", 400, "BAD_REQUEST");
    const thread: CommentThread = parsed.data;
    if (doc.threads.some((t) => t.id === thread.id)) throw new ServiceError(`thread ${thread.id} already exists`, 409, "THREAD_EXISTS");
    const result = await this.persist(input.workdir, doc.file, doc.content, [...doc.threads, thread], doc.storageMode);
    return { ...result, thread: result.threads.find((t) => t.id === thread.id)! };
    });
  }

  /** Undo a single deleted message: re-insert it into its thread (re-creating the thread if it was removed). */
  async restoreMessage(input: { workdir?: string; file: string; thread: CommentThread; message: CommentMessage }): Promise<ThreadMutationResult> {
    const snapshot = CommentMessageSchema.safeParse(input.message);
    if (!snapshot.success) throw new ServiceError("invalid message snapshot", 400, "BAD_REQUEST");
    const restoredMessage = snapshot.data;
    return this.exclusive(input.workdir, input.file, async () => {
    const doc = await this.loadDoc(input.workdir, input.file);
    const { orphaned: _o, resolvedRange: _r, ...head } = input.thread;
    const existing = doc.threads.find((t) => t.id === input.thread.id);
    const parsed = CommentThreadSchema.safeParse(head);
    if (!parsed.success) throw new ServiceError("invalid thread snapshot", 400, "BAD_REQUEST");
    const now = new Date().toISOString();
    const thread: CommentThread = existing
      ? { ...existing, messages: existing.messages.some((m) => m.id === restoredMessage.id) ? existing.messages : [...existing.messages, restoredMessage].sort((a, b) => a.createdAt.localeCompare(b.createdAt)), updatedAt: now }
      : { ...parsed.data, messages: [restoredMessage], updatedAt: now };
    const result = await this.persist(input.workdir, doc.file, doc.content, existing ? doc.threads.map((t) => (t.id === thread.id ? thread : t)) : [...doc.threads, thread], doc.storageMode);
    return { ...result, thread: result.threads.find((t) => t.id === thread.id)! };
    });
  }

  private async removeThreads(workdir: string | undefined, doc: LoadedDoc, targets: CommentThread[]): Promise<{ threads: CommentThread[]; removedThread: CommentThread | null; updatedDocText?: string }> {
    const ids = new Set(targets.map((t) => t.id));
    const kept = doc.threads.filter((t) => !ids.has(t.id));
    const result = await this.persist(workdir, doc.file, doc.content, kept, doc.storageMode);
    return { threads: result.threads, removedThread: targets[0] ?? null, ...(result.updatedDocText ? { updatedDocText: result.updatedDocText } : {}) };
  }

  /** Drop resolved threads permanently (the explicit "clean up" action). */
  async pruneResolved(workdir: string | undefined, file: string): Promise<{ removed: number; threads: CommentThread[]; updatedDocText?: string }> {
    return this.exclusive(workdir, file, async () => {
    const doc = await this.loadDoc(workdir, file);
    const kept = doc.threads.filter((t) => t.status !== "resolved");
    const removed = doc.threads.length - kept.length;
    const result = await this.persist(workdir, doc.file, doc.content, kept, doc.storageMode);
    return { removed, threads: result.threads, ...(result.updatedDocText ? { updatedDocText: result.updatedDocText } : {}) };
    });
  }

  /** Start/refresh tracking for the Diff review and return the current snapshot. */
  async watchSync(
    workdir: string | undefined,
    file: string,
    options: { editorDirty?: boolean; localDraftText?: string; readOnly?: boolean } = {},
  ): Promise<SyncSnapshot> {
    if (!this.sync) throw new ServiceError("sync engine is not attached", 503, "SYNC_UNAVAILABLE");
    const root = await this.workdir(workdir);
    const { rel } = await resolveDocPath(root, file);
    const current = await readOptional(join(root, rel));
    if (current === undefined) throw new ServiceError(`cannot read ${rel}`, 404, "FILE_NOT_FOUND");
    await this.sync.attach(root, rel, { baselineText: current });
    await this.sync.watchComments(root).catch(() => {});
    // Pass callerView into checkNow so dirty-state updates and snapshot computation run atomically
    // inside the per-file serial queue and never cross-contaminate concurrent tabs.
    return this.sync.checkNow(root, rel, {
      editorDirty: options.editorDirty === true,
      ...(options.localDraftText !== undefined ? { localDraftText: options.localDraftText } : {}),
      ...(options.readOnly === true ? { readOnly: true } : {}),
    });
  }

  /**
   * 6s-rotating SSE stream: replays buffered events after `lastEventId`, then pushes live
   * `sync` / `comments` events for one workspace until a `rotate` event closes the stream.
   */
  async events(request: Request, query: URLSearchParams, rotationMs: number): Promise<Response> {
    if (!this.sync) throw new ServiceError("sync engine is not attached", 503, "SYNC_UNAVAILABLE");
    const root = await this.workdir(query.get("workdir") || undefined);
    const rawLastId = query.get("lastEventId");
    const since = rawLastId === "now"
      ? this.sync.currentSeq()
      : (() => {
          const parsed = Number(rawLastId || 0);
          return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
        })();
    const compact = query.get("compact") === "1" || query.get("compact") === "true";
    const encoder = new TextEncoder();
    let cleanup = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let closed = false;
        const send = (event: DocStudioEvent | { type: "rotate"; seq: number }) => {
          if (closed) return;
          if (compact && event.type === "sync") {
            const meta = {
              type: "sync" as const,
              seq: event.seq,
              workdir: event.workdir,
              file: event.file,
              baselineHash: event.baselineHash,
              diskHash: event.diskHash,
              hasExternalDiff: event.hasExternalDiff,
              editorDirty: event.editorDirty,
              hasConflict: event.hasConflict,
              conflictCount: event.conflictCount,
              compact: true,
            };
            controller.enqueue(encoder.encode(`id: ${meta.seq}\nevent: sync\ndata: ${JSON.stringify(meta)}\n\n`));
            return;
          }
          controller.enqueue(encoder.encode(formatSse(event)));
        };
        const close = () => {
          if (closed) return;
          closed = true;
          cleanup();
          try {
            controller.close();
          } catch {
            // already cancelled
          }
        };
        if (rawLastId === "now") {
          // Immediately anchor the client's reconnect cursor to the exact numeric seq so an
          // early disconnect before the first live event never falls back to `lastEventId=now`.
          controller.enqueue(encoder.encode(`id: ${since}\nevent: ready\ndata: ${JSON.stringify({ seq: since })}\n\n`));
        }
        for (const event of this.sync!.replay(root, since)) send(event);
        const unsubscribe = this.sync!.subscribe((event) => {
          if (event.workdir === root) send(event);
        });
        const rotate = setTimeout(() => {
          send({ type: "rotate", seq: this.sync!.currentSeq() });
          close();
        }, rotationMs);
        const onAbort = () => close();
        request.signal.addEventListener("abort", onAbort, { once: true });
        cleanup = () => {
          clearTimeout(rotate);
          unsubscribe();
          request.signal.removeEventListener("abort", onAbort);
        };
      },
      cancel: () => cleanup(),
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  }

  /** Reject path of the Diff review: write the human-approved text back and re-baseline. */
  /** Reject path of the Diff review. `expectedHash` (the disk text the human reviewed) turns a stale decision into 409. */
  async resolveSync(workdir: string | undefined, file: string, options: ResolveOptions & { expectedHash?: string }): Promise<{ baselineHash: string; diskHash: string; hasExternalDiff: boolean; updatedDocText?: string }> {
    const sync = this.sync;
    if (!sync) throw new ServiceError("sync engine is not attached", 503, "SYNC_UNAVAILABLE");
    const root = await this.workdir(workdir);
    const { rel } = await resolveDocPath(root, file);
    return this.locked(root, rel, async () => {
    const current = await readOptional(join(root, rel));
    if (current === undefined) throw new ServiceError(`cannot read ${rel}`, 404, "FILE_NOT_FOUND");
    this.assertUnchanged(options.expectedHash, current, rel);
    const mode = await this.detectMode(root, rel, current ?? "");
    const adapters = this.adaptersFor(root);
    await sync.attach(root, rel, { baselineText: current ?? options.content });
    let finalText = options.content;
    let updatedDocText: string | undefined;
    if (mode === "inline") {
      // Keep / re-embed the comment blocks of the inline driver.
      const raw = await adapters.inline.load(rel, current ?? "");
      const stripped = adapters.inline.strip(options.content);
      const ranged = raw.map((thread) => this.engine.resolveThread(thread, stripped));
      finalText = adapters.inline.render(stripped, rel, ranged);
      if (finalText !== options.content) updatedDocText = finalText;
    }
    const nextBaseline =
      options.remainingChunks <= 0 && options.baselineContent === options.content
        ? finalText
        : options.baselineContent;
    const snap = await sync.resolve(root, rel, { ...options, content: finalText, baselineContent: nextBaseline });
    if (options.remainingChunks <= 0) {
      if (this.history) await this.history.captureQuietly(root, rel, finalText, { reason: "sync_resolved" });
      await this.pruneResolvedActionableMarks(root, rel, finalText, mode);
      this.watchlist.markSeen(root, rel);
    }
    sync.publishComments(root, rel, "mutation", {
      threads: await this.resolveThreads(root, rel, finalText, await adapters[mode].load(rel, finalText), mode),
      storageMode: mode,
      marks: await this.marksOf(root, rel, finalText, mode),
    });
    return { baselineHash: snap.baselineHash, diskHash: snap.diskHash, hasExternalDiff: snap.hasExternalDiff, ...(updatedDocText ? { updatedDocText } : {}) };
    });
  }

  /** Sidecar ↔ Inline migration without loss; both directions leave exactly one store behind. */
  async setStorageMode(workdir: string | undefined, file: string, targetMode: StorageMode): Promise<{ storageMode: StorageMode; threads: CommentThread[]; marks: Mark[]; updatedDocText?: string }> {
    return this.exclusive(workdir, file, async () => {
    const root = await this.workdir(workdir);
    const doc = await this.loadDoc(root, file);
    const adapters = this.adaptersFor(root);
    if (doc.storageMode === targetMode && (targetMode === "sidecar" ? await adapters.sidecar.exists(doc.file) : true)) {
      if (targetMode === "inline") await adapters.sidecar.writeModeMarker(doc.file);
      return { storageMode: doc.storageMode, threads: doc.threads, marks: doc.marks };
    }
    const threads = doc.threads.map(({ orphaned: _orphaned, resolvedRange: _range, ...rest }) => rest);
    let content = doc.content;
    let updatedDocText: string | undefined;
    if (targetMode === "inline") {
      content = adapters.inline.render(content, doc.file, this.withRanges(doc.file, content, threads));
      updatedDocText = content === doc.content ? undefined : content;
      this.sync?.recordSelfWrite(root, doc.file, content);
      await writeFile(join(root, doc.file), content, "utf8");
      await adapters.sidecar.writeModeMarker(doc.file);
      if (doc.marks.length) await adapters.sidecar.save(doc.file, content, [], undefined, (body) => this.sync?.recordSidecarSelfWrite(root, doc.file, body));
      else await adapters.sidecar.remove(doc.file);
    } else {
      content = adapters.inline.strip(content);
      updatedDocText = content === doc.content ? undefined : content;
      await adapters.sidecar.save(doc.file, content, threads, undefined, (body) => this.sync?.recordSidecarSelfWrite(root, doc.file, body));
      await adapters.sidecar.removeModeMarker(doc.file);
      this.sync?.recordSelfWrite(root, doc.file, content);
      if (updatedDocText !== undefined) await writeFile(join(root, doc.file), content, "utf8");
    }
    const resolved = await this.resolveThreads(root, doc.file, content, threads, targetMode);
    const marks = await this.marksOf(root, doc.file, content, targetMode);
    this.sync?.publishComments(root, doc.file, "mutation", { threads: resolved, storageMode: targetMode, marks });
    return { storageMode: targetMode, threads: resolved, marks, ...(updatedDocText ? { updatedDocText } : {}) };
    });
  }

  /**
   * Add a mark, or update the one with `id` (kind, note and — when an anchor/quote is given — position).
   * Marks live in the sidecar in every storage mode and are never written into the document.
   */
  async setMark(input: {
    workdir?: string;
    file: string;
    id?: string;
    /** Omitted on an update: keeps the mark's kind. */
    kind?: MarkKind;
    anchor?: TextQuoteAnchor;
    quote?: string;
    hintLine?: number;
    expectedHash?: string;
    /** Pass `null` to clear the note; omit it to keep the current one. */
    note?: string | null;
  }): Promise<{ mark: Mark; marks: Mark[] }> {
    return this.exclusive(input.workdir, input.file, async () => {
      const doc = await this.loadDoc(input.workdir, input.file);
      const existing = doc.marks.find((mark) => mark.id === input.id);
      if (input.id !== undefined && !existing) throw new ServiceError(`mark ${input.id} not found in ${doc.file}`, 404, "MARK_NOT_FOUND");
      if (input.expectedHash !== undefined && input.expectedHash !== doc.baselineHash) {
        throw new ServiceError("文档已变化，请重新选择要关联的文字。", 409, "VERSION_CONFLICT");
      }
      const kind = input.kind ?? existing?.kind;
      if (!kind || !MARK_KINDS.includes(kind)) throw new ServiceError(`unknown mark kind: ${String(input.kind)}`, 400, "BAD_REQUEST");
      const note = input.note === null || input.note === undefined ? undefined : input.note.trim() || undefined;
      if (note !== undefined && note.length > MarkNoteMaxLength) throw new ServiceError(`note must not exceed ${MarkNoteMaxLength} characters`, 400, "BAD_REQUEST");
      let anchor = input.anchor;
      if (!anchor && input.quote) {
        anchor = anchorFromQuote(doc.content, input.quote, input.hintLine) ?? undefined;
        if (!anchor) throw new ServiceError(`quote not found in ${doc.file}: ${JSON.stringify(input.quote.slice(0, 60))}`, 400, "QUOTE_NOT_FOUND");
      }
      if (!anchor && !existing) throw new ServiceError("a new mark needs an anchor or a quote", 400, "ANCHOR_REQUIRED");
      if (existing && anchor) {
        const supplied = TextQuoteAnchorSchema.safeParse(anchor);
        const from = supplied.success ? supplied.data.hintStartOffset : undefined;
        if (from === undefined || !supplied.success || doc.content.slice(from, from + supplied.data.exact.length) !== supplied.data.exact) {
          throw new ServiceError("所选文字已变化，请保存文档后重新选择。", 409, "VERSION_CONFLICT");
        }
        anchor = createTextQuoteAnchor(doc.content, from, from + supplied.data.exact.length);
      }
      const originalQuote = existing?.originalQuote ?? (existing && anchor ? existing.anchor.exact : undefined);
      anchor ??= existing!.anchor;
      const now = new Date().toISOString();
      const { orphaned: _o, resolvedRange: _r, candidate: _c, note: _previousNote, ...clean } = existing ?? { id: shortId("k"), file: doc.file, createdAt: now };
      const parsed = MarkSchema.safeParse({
        ...clean,
        file: doc.file,
        kind,
        anchor,
        originalQuote,
        ...(input.note === undefined ? (existing?.note !== undefined ? { note: existing.note } : {}) : note !== undefined ? { note } : {}),
        updatedAt: now,
      });
      if (!parsed.success) throw new ServiceError(`invalid mark: ${parsed.error.issues.map((i) => i.message).join("; ")}`, 400, "BAD_REQUEST");
      const mark = parsed.data;
      const marks = doc.marks.some((m) => m.id === mark.id) ? doc.marks.map((m) => (m.id === mark.id ? mark : m)) : [...doc.marks, mark];
      const result = await this.persistMarks(input.workdir, doc.file, doc.content, marks, doc.storageMode);
      return { ...result, mark: result.marks.find((m) => m.id === mark.id)! };
    });
  }

  /** Copy highlights once into the destination. Their anchors are resolved against its text. */
  async importMarks(workdir: string | undefined, file: string, sourceFile: string): Promise<{ marks: Mark[]; added: number }> {
    return this.exclusive(workdir, file, async () => {
      const root = await this.workdir(workdir);
      const doc = await this.loadDoc(root, file);
      const { rel: source } = await resolveDocPath(root, sourceFile);
      if (source === doc.file) throw new ServiceError("请选择另一份文件。", 400, "BAD_REQUEST");
      const sourceMarks = await this.adaptersFor(root).sidecar.loadMarks(source);
      const existing = new Set(doc.marks.map((mark) => mark.id));
      const copied = sourceMarks.filter((mark) => !existing.has(mark.id)).map((mark) => ({ ...mark, file: doc.file }));
      if (!copied.length) return { marks: doc.marks, added: 0 };
      const result = await this.persistMarks(root, doc.file, doc.content, [...doc.marks, ...copied], doc.storageMode);
      return { ...result, added: copied.length };
    });
  }

  /** Remove a mark; the returned snapshot is what an undo would re-add. */
  async removeMark(input: { workdir?: string; file: string; id: string }): Promise<{ marks: Mark[]; removed: Mark }> {
    return this.exclusive(input.workdir, input.file, async () => {
      const doc = await this.loadDoc(input.workdir, input.file);
      const target = doc.marks.find((m) => m.id === input.id);
      if (!target) throw new ServiceError(`mark ${input.id} not found in ${doc.file}`, 404, "MARK_NOT_FOUND");
      const result = await this.persistMarks(input.workdir, doc.file, doc.content, doc.marks.filter((m) => m.id !== target.id), doc.storageMode);
      return { ...result, removed: target };
    });
  }

  /** Marks of one document, or of every document that has any, with their current line numbers. */
  async listMarks(workdir: string | undefined, file: string | undefined): Promise<Array<Mark & { currentStartLine?: number; currentEndLine?: number }>> {
    const root = await this.workdir(workdir);
    const files = file !== undefined ? [(await resolveDocPath(root, file)).rel] : await this.filesWithComments(root);
    const out: Array<Mark & { currentStartLine?: number; currentEndLine?: number }> = [];
    for (const rel of files) {
      const doc = await this.loadDoc(root, rel);
      for (const mark of doc.marks) {
        const range = mark.resolvedRange;
        out.push({ ...mark, ...(range ? { currentStartLine: range.startLine, currentEndLine: range.endLine } : {}) });
      }
    }
    return out;
  }

  /** Group marks per file for the agent-facing tool output. */
  async groupedMarks(workdir: string | undefined, file: string | undefined) {
    const marks = await this.listMarks(workdir, file);
    const byFile = new Map<string, typeof marks>();
    for (const mark of marks) byFile.set(mark.file, [...(byFile.get(mark.file) ?? []), mark]);
    return { files: [...byFile].map(([path, items]) => ({ file: path, marks: items })), total: marks.length };
  }

  /** Group open threads per file for the agent-facing tool output. */
  async groupedThreads(workdir: string | undefined, file: string | undefined, status: "open" | "resolved" | "all", includeContext: boolean) {
    const threads = await this.listThreads(workdir, file, { status, includeContext });
    const byFile = new Map<string, typeof threads>();
    for (const thread of threads) byFile.set(thread.file, [...(byFile.get(thread.file) ?? []), thread]);
    return { files: [...byFile].map(([path, items]) => ({ file: path, threads: items })), total: threads.length };
  }

  private async filesWithComments(root: string): Promise<string[]> {
    const adapters = this.adaptersFor(root);
    const files = await this.listFiles(root);
    const out: string[] = [];
    for (const rel of files) {
      const content = await readOptional(join(root, rel));
      if (content === undefined) continue;
      if ((await adapters.sidecar.exists(rel)) || (await adapters.sidecar.readModeMarker(rel)) === "inline" || content.includes("@ds-comment:start")) out.push(rel);
    }
    return out;
  }

  /** Resolve every thread's anchor against the text the editor shows (inline blocks mapped back). */
  private async resolveThreads(root: string, file: string, content: string, threads: CommentThread[], mode: StorageMode): Promise<CommentThread[]> {
    const adapters = this.adaptersFor(root);
    let text = content;
    let map = (offset: number) => offset;
    let starts = lineStartOffsets(content);
    if (mode === "inline") {
      const stripped = adapters.inline.strip(content);
      const toOriginal = adapters.inline.offsetMapper(content);
      text = stripped;
      map = toOriginal;
      starts = lineStartOffsets(content);
    }
    return threads.map((thread) => {
      const resolution: AnchorResolution = this.engine.resolve(thread.anchor, text);
      const from = map(resolution.from);
      const to = Math.max(from, map(resolution.to));
      return {
        ...thread,
        orphaned: resolution.orphaned,
        resolvedRange: { from, to, startLine: lineOf(starts, from), endLine: endLineOf(starts, from, to) },
      };
    });
  }

  /** Persisted marks with runtime fields stripped. */
  private runtimeless(marks: Mark[]): Mark[] {
    return marks.map(({ orphaned: _o, resolvedRange: _r, candidate: _c, ...rest }) => rest);
  }

  /** Resolve every mark's anchor against the text the editor shows (inline blocks mapped back). */
  private async marksOf(root: string, file: string, content: string, mode: StorageMode): Promise<Mark[]> {
    const adapters = this.adaptersFor(root);
    const raw = await adapters.sidecar.loadMarks(file);
    if (raw.length === 0) return [];
    let text = content;
    let map = (offset: number) => offset;
    const starts = lineStartOffsets(content);
    if (mode === "inline") {
      text = adapters.inline.strip(content);
      map = adapters.inline.offsetMapper(content);
    }
    return raw.map((mark) => {
      const resolution = this.engine.resolve(mark.anchor, text);
      const from = map(resolution.from);
      const to = Math.max(from, map(resolution.to));
      const range = { from, to, startLine: lineOf(starts, from), endLine: endLineOf(starts, from, to) };
      if (resolution.quality === "exact" && resolution.score >= 0.95) {
        return { ...mark, orphaned: false, resolvedRange: range };
      }
      return {
        ...mark, orphaned: true,
        candidate: resolution.orphaned ? undefined : { quote: content.slice(from, to), range },
      };
    });
  }

  /**
   * Auto-clear actionable rewrite marks (`ai_tone`, `rewrite`) ONLY when the flagged passage
   * itself is truly gone / rewritten (`resolution.orphaned === true`), never when repeated exact
   * text merely dropped confidence to 0.85–0.94 due to surrounding context edits.
   */
  private async pruneResolvedActionableMarks(root: string, rel: string, content: string, mode: StorageMode): Promise<void> {
    const adapters = this.adaptersFor(root);
    const raw = await adapters.sidecar.loadMarks(rel);
    if (raw.length === 0) return;
    const text = mode === "inline" ? adapters.inline.strip(content) : content;
    const kept = raw.filter((mark) => {
      if (!isActionableMarkKind(mark.kind)) return true;
      const resolution = this.engine.resolve(mark.anchor, text);
      return !resolution.orphaned;
    });
    if (kept.length === raw.length) return;
    await adapters.sidecar.saveMarks(rel, this.runtimeless(kept), (body) => this.sync?.recordSidecarSelfWrite(root, rel, body));
  }

  /** Write marks to the sidecar and broadcast the re-anchored set; the document is never touched. */
  private async persistMarks(workdir: string | undefined, file: string, content: string, marks: Mark[], mode: StorageMode): Promise<{ marks: Mark[] }> {
    const root = await this.workdir(workdir);
    const rel = (await resolveDocPath(root, file)).rel;
    const adapters = this.adaptersFor(root);
    await adapters.sidecar.saveMarks(rel, this.runtimeless(marks), (body) => this.sync?.recordSidecarSelfWrite(root, rel, body));
    const resolved = await this.marksOf(root, rel, content, mode);
    this.sync?.publishComments(root, rel, "mutation", {
      threads: await this.resolveThreads(root, rel, content, await adapters[mode].load(rel, content), mode),
      storageMode: mode,
      marks: resolved,
    });
    return { marks: resolved };
  }

  /** Threads with ranges resolved on the clean (stripped) text, for inline insertion. */
  private withRanges(_file: string, content: string, threads: CommentThread[]): CommentThread[] {
    const stripped = new InlineBlockCommentAdapter().strip(content);
    return threads.map((thread) => this.engine.resolveThread(thread, stripped));
  }

  /** Persist threads through the active driver; writes the document only when inline rewrote it. */
  private async persist(workdir: string | undefined, file: string, content: string, threads: CommentThread[], mode: StorageMode, options: { notify?: boolean } = {}): Promise<{ threads: CommentThread[]; marks: Mark[]; content: string; updatedDocText?: string }> {
    const root = await this.workdir(workdir);
    const rel = (await resolveDocPath(root, file)).rel;
    const adapters = this.adaptersFor(root);
    let finalContent = content;
    let updatedDocText: string | undefined;
    if (mode === "inline") {
      // The document itself is the store in inline mode: never rewrite it from a stale copy.
      const disk = await readOptional(join(root, rel));
      if (disk === undefined) throw new ServiceError(`cannot read ${rel}`, 404, "FILE_NOT_FOUND");
      if (disk !== content) {
        throw new ServiceError(`${rel} changed on disk while the comment was being saved`, 409, "VERSION_CONFLICT", {
          file: rel,
          expectedHash: sha256(content),
          currentHash: sha256(disk),
          currentContent: disk,
        });
      }
      const stripped = adapters.inline.strip(content);
      const ranged = threads.map((thread) => this.engine.resolveThread(thread, stripped));
      const rendered = adapters.inline.render(stripped, rel, ranged);
      this.sync?.recordSelfWrite(root, rel, rendered);
      if (rendered !== content) {
        await writeFile(join(root, rel), rendered, "utf8");
        finalContent = rendered;
        updatedDocText = rendered;
      }
    } else {
      await adapters.sidecar.save(rel, content, threads, undefined, (body) => this.sync?.recordSidecarSelfWrite(root, rel, body));
    }
    const resolved = await this.resolveThreads(root, rel, finalContent, threads, mode);
    const marks = await this.marksOf(root, rel, finalContent, mode);
    if (options.notify !== false) this.sync?.publishComments(root, rel, "mutation", { threads: resolved, storageMode: mode, marks });
    return { threads: resolved, marks, content: finalContent, ...(updatedDocText ? { updatedDocText } : {}) };
  }

  private adaptersFor(root: string) {
    let adapters = this.adapters.get(root);
    if (!adapters) {
      adapters = { sidecar: new SidecarJsonAdapter(root), inline: new InlineBlockCommentAdapter() };
      this.adapters.set(root, adapters);
    }
    return adapters;
  }
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function readOptional(abs: string): Promise<string | undefined> {
  try {
    const st = await stat(abs);
    if (!st.isFile()) return undefined;
    return await readFile(abs, "utf8");
  } catch {
    return undefined;
  }
}

export { PathError };
