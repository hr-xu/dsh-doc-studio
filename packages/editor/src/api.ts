/**
 * DocStudioAdapter implementations: same-origin HTTP (DSH Host routes) and an
 * in-memory mock (with a tiny sync engine + event bus) for the offline playground.
 */
import { createMockStore, SAMPLE_FILES, type MockStore } from "./samples.js";
import { merge3 } from "./merge3.js";
import { buildAnchor, resolveMark } from "./anchor.js";
import { buildMockPdfFromTex } from "./mock-pdf.js";
import { SseFrameParser, subscribeSse } from "./sse.js";
import type {
  AddCommentInput,
  DocStudioAdapter,
  DocPayload,
  ReplyInput,
  ResolveInput,
  StorageMode,
  StorageModeResult,
  StudioEvent,
  InlineEditMeta,
  SyncResolveInput,
  SyncResolveResult,
  SyncState,
  SyncWatchInput,
  ThreadMutationResult,
  InlineEditInput,
  InlineEditCallbacks,
  InlineModelsResult,
  Mark,
  RemoveMarkInput,
  SetMarkInput,
  WatchedItemStatus,
  WatchlistDirSummary,
  WatchlistManifest,
  WatchlistState,
} from "./types.js";

const API_BASE = "api/doc-studio/";

interface SharedSseChannel {
  listeners: Set<(event: StudioEvent) => void>;
  controller: AbortController;
}

/**
 * Shared workspace SSE hub: keeps at most ONE `/api/doc-studio/events` stream per
 * `(fetchImpl, baseURI, workdir)` across all `keepMounted` tabs so Chromium's
 * 6-connections-per-origin HTTP/1.1 pool is never exhausted by open tabs.
 */
const sharedSseChannels = new WeakMap<typeof fetch, Map<string, SharedSseChannel>>();

function channelsForFetch(fetchImpl: typeof fetch): Map<string, SharedSseChannel> {
  let map = sharedSseChannels.get(fetchImpl);
  if (!map) {
    map = new Map();
    sharedSseChannels.set(fetchImpl, map);
  }
  return map;
}

export interface HttpAdapterOptions {
  /** Defaults to `document.baseURI` — the canonical DSH app base (may be `dsh-app://app/` in Desktop). */
  baseURI?: string;
  fetchImpl?: typeof fetch;
  /** Simulated latency for the playground "real backend" toggle demo. */
  latencyMs?: number;
}

export class HttpError extends Error {
  readonly status: number;
  readonly code?: string;
  /** Machine-readable context from the Host (e.g. `currentContent` on a 409 VERSION_CONFLICT). */
  readonly details?: Record<string, unknown>;
  constructor(status: number, message: string, code?: string, details?: Record<string, unknown>) {
    super(`doc-studio ${status}: ${message}`);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Parse a Host error body (`{ ok:false, error:{ code, message, details? } }`) into an HttpError. */
async function httpError(res: Response): Promise<HttpError> {
  const text = await res.text().catch(() => res.statusText);
  try {
    const parsed = JSON.parse(text) as { error?: { code?: string; message?: string; details?: Record<string, unknown> } };
    if (parsed?.error?.message) return new HttpError(res.status, parsed.error.message, parsed.error.code, parsed.error.details);
  } catch {
    // non-JSON body
  }
  return new HttpError(res.status, text);
}

/** REST adapter over `api/doc-studio/*` (see docs/STEP0-HOST-CONTRACT.md). */
export function createHttpAdapter(options: HttpAdapterOptions = {}): DocStudioAdapter {
  const base = options.baseURI ?? (typeof document !== "undefined" ? document.baseURI : "http://localhost/");
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = (path: string) => new URL(`${API_BASE}${path}`, base);
  const headers = { "content-type": "application/json" };

  async function get<T>(path: string): Promise<T> {
    const res = await fetchImpl(url(path), { credentials: "include" });
    if (!res.ok) throw await httpError(res);
    return (await res.json()) as T;
  }
  async function post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetchImpl(url(path), { method: "POST", credentials: "include", headers, body: JSON.stringify(body) });
    if (!res.ok) throw await httpError(res);
    return (await res.json()) as T;
  }
  const q = (params: Record<string, string>) =>
    Object.entries(params)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");

  return {
    kind: "http",
    listFiles: (workdir) => get(`files?${q({ workdir })}`),
    openDoc: (workdir, file) => get(`doc?${q({ workdir, file })}`),
    saveDoc: (workdir, file, content, options) =>
      post("doc/save", {
        workdir,
        file,
        content,
        ...(options?.expectedHash ? { expectedHash: options.expectedHash } : {}),
        ...(options?.historyReason ? { historyReason: options.historyReason } : {}),
      }),
    addComment: (input: AddCommentInput) => post("comments/add", input),
    replyComment: (input: ReplyInput) => post("comments/reply", input),
    resolveComment: (input: ResolveInput) => post("comments/resolve", input),
    editMessage: (input) => post("comments/edit-message", input),
    deleteMessage: (input) => post("comments/delete-message", input),
    deleteThread: (input) => post("comments/delete", input),
    restoreThread: (input) => post("comments/restore", input),
    restoreMessage: (input) => post("comments/restore-message", input),
    applyRevision: (input) => post("doc/apply-revision", input),
    setStorageMode: (workdir, file, targetMode: StorageMode) => post("comments/storage-mode", { workdir, file, targetMode }),
    setMark: (input: SetMarkInput) => post("marks/set", input),
    removeMark: (input: RemoveMarkInput) => post("marks/remove", input),
    importMarks: (workdir, file, sourceFile) => post("marks/import", { workdir, file, sourceFile }),
    watchSync: (input: SyncWatchInput) => post("sync/watch", input),
    resolveSync: (input: SyncResolveInput) => post("sync/resolve", input),
    resolveAssetUrl: (workdir, file, src) => {
      const clean = src.trim().replace(/^<|>$/g, "");
      if (!clean) return null;
      if (/^(https?:|data:image\/)/i.test(clean)) return clean;
      return url(`asset?${q({ workdir, file, src: clean })}`).toString();
    },
    uploadAsset: (input) => post("asset/upload", input),
    texProject: (workdir, file, rootFile) =>
      get(`tex/project?${q({ workdir, file, ...(rootFile ? { root: rootFile } : {}) })}`),
    texCompile: (input) => post("tex/compile", input),
    texCancel: (input) => post("tex/cancel", input),
    texPdfUrl: (workdir, file, rootFile, version) =>
      url(`tex/pdf?${q({ workdir, file, ...(rootFile ? { root: rootFile } : {}), ...(version ? { v: version } : {}) })}`).toString(),
    texWorkerUrl: () => url("tex/pdf-worker.mjs").toString(),
    texForwardSync: (input) => post("tex/synctex/forward", input),
    texInverseSync: (input) => post("tex/synctex/inverse", input),
    texProjectAnnotations: (workdir, file, rootFile) =>
      post("tex/project-annotations", { workdir, file, ...(rootFile ? { rootFile } : {}) }),
    historyList: (workdir, file, options) =>
      get(`history/list?${q({
        workdir,
        file,
        ...(options?.limit ? { limit: String(options.limit) } : {}),
        ...(options?.milestonesOnly ? { milestonesOnly: "true" } : {}),
      })}`),
    historySnapshot: (workdir, file, snapshotId, options) =>
      get(`history/snapshot?${q({
        workdir,
        file,
        snapshotId,
        ...(options?.diffWithCurrent ? { diffWithCurrent: "true" } : {}),
      })}`),
    historyCreateMilestone: (input) => post("history/milestone", input),
    historyUpdate: (input) => post("history/update", input),
    historyRestore: (input) => post("history/restore", input),
    historyExport: (input) => post("history/export", input),
    revealFile: (input) => post("file/reveal", input),
    watchlistStatus: (workdir) => get(`watchlist?${q({ workdir })}`),
    watchlistAdd: (input) => post("watchlist/add", input),
    watchlistRemove: (input) => post("watchlist/remove", input),
    watchlistResetBaseline: (input) => post("watchlist/reset-baseline", input),
    watchlistClearClean: (workdir) => post("watchlist/clear-clean", { workdir }),
    watchlistRecover: (workdir) => post("watchlist/recover", { workdir }),
    async listInlineModels() {
      const catalog = await get<{ default: { backend: string; provider?: string; model: string; label: string } | null; models: InlineModelsResult['models']; unavailable?: Array<{ provider: string }> }>("inline-models");
      const selected = catalog.default;
      return {
        current: selected ? { provider: selected.provider ?? selected.backend, model: selected.model, label: selected.label } : null,
        models: catalog.models,
        unavailable: catalog.unavailable?.map(p => p.provider) ?? [],
      };
    },
    streamInlineEdit: async (input, callbacks, signal) => {
      const res = await fetchImpl(url("inline-edit"), {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify(input),
        signal,
      });
      if (!res.ok) throw await httpError(res);
      if (!res.body) throw new Error("模型回复为空，请重试。");
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseFrameParser();
      let completed = false;
      const handle = (frame: { event: string; data: string }) => {
        if (frame.event === "rotate") return;
        let data: Record<string, unknown> = {};
        try {
          data = JSON.parse(frame.data) as Record<string, unknown>;
        } catch {
          return;
        }
        if (frame.event === "meta") {
          callbacks.onMeta?.({
            backend: data.backend as InlineEditMeta["backend"],
            model: String(data.model ?? ""),
            ...(typeof data.provider === "string" ? { provider: data.provider } : {}),
          });
        }
        else if (frame.event === "thinking") callbacks.onThinking?.();
        else if (frame.event === "delta" && typeof data.text === "string") callbacks.onDelta(data.text);
        else if (frame.event === "done") {
          completed = true;
          callbacks.onDone?.({ backend: data.backend as InlineEditMeta["backend"], model: String(data.model ?? ""), fullText: String(data.fullText ?? "") });
        }
        else if (frame.event === "error") throw new Error(`${String(data.code ?? "inline-edit")}: ${String(data.message ?? "failed")}`);
      };
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const frame of parser.push(decoder.decode(value, { stream: true }))) handle(frame);
        }
        const tail = decoder.decode();
        if (tail) for (const frame of parser.push(tail)) handle(frame);
        for (const frame of parser.flush()) handle(frame);
        if (!completed && !signal.aborted) throw new Error("模型回复中断，请重试。");
      } finally {
        reader.cancel().catch(() => {});
      }
    },
    subscribeEvents: (workdir, onEvent, outerSignal) => {
      if (outerSignal?.aborted) return () => {};
      const channels = channelsForFetch(fetchImpl);
      const key = `${base}::${workdir}`;
      let channel = channels.get(key);
      if (!channel) {
        const controller = new AbortController();
        const listeners = new Set<(event: StudioEvent) => void>();
        channel = { listeners, controller };
        channels.set(key, channel);
        const target = url(`events?${q({ workdir, lastEventId: "now", compact: "1" })}`);
        const dispatch = (event: StudioEvent) => {
          for (const listener of listeners) {
            try {
              listener(event);
            } catch {
              // Isolate listener exceptions so other mounted tabs still receive events.
            }
          }
        };
        void subscribeSse(target.href, {
          signal: controller.signal,
          baseURI: base,
          fetchImpl,
          onFrame: (frame) => {
            if (frame.event === "rotate") {
              dispatch({ type: "rotate" });
              return;
            }
            if (frame.event === "watchlist") {
              try {
                const data = JSON.parse(frame.data) as { seq?: number; workdir?: string; reason?: "updated" | "dir_change"; file?: string; dir?: string };
                const seq = Number(frame.id ?? data.seq ?? 0);
                dispatch({
                  type: "watchlist",
                  seq,
                  workdir: data.workdir ?? workdir,
                  reason: data.reason === "dir_change" ? "dir_change" : "updated",
                  ...(typeof data.file === "string" ? { file: data.file } : {}),
                  ...(typeof data.dir === "string" ? { dir: data.dir } : {}),
                });
              } catch {
                // malformed frame: ignore
              }
              return;
            }
            if (frame.event !== "sync" && frame.event !== "comments") return;
            try {
              const data = JSON.parse(frame.data) as { seq?: number };
              const seq = Number(frame.id ?? data.seq ?? 0);
              if (frame.event === "sync") {
                const { seq: _s, workdir: _w, ...rawState } = data as Partial<SyncState> & { seq?: number; workdir?: string };
                const state: SyncState = {
                  file: String(rawState.file ?? ""),
                  baselineText: typeof rawState.baselineText === "string" ? rawState.baselineText : "",
                  baselineHash: String(rawState.baselineHash ?? ""),
                  diskText: typeof rawState.diskText === "string" ? rawState.diskText : "",
                  diskHash: String(rawState.diskHash ?? ""),
                  hasExternalDiff: rawState.hasExternalDiff === true,
                  editorDirty: rawState.editorDirty === true,
                  ...(typeof rawState.mergedText === "string" ? { mergedText: rawState.mergedText } : {}),
                  ...(typeof rawState.hasConflict === "boolean" ? { hasConflict: rawState.hasConflict } : {}),
                  ...(typeof rawState.conflictCount === "number" ? { conflictCount: rawState.conflictCount } : {}),
                  ...(rawState.compact === true ? { compact: true } : {}),
                };
                dispatch({ type: "sync", seq, workdir: (_w as string) ?? workdir, state });
              } else {
                const payload = data as { seq?: number; file?: string; storageMode?: StorageMode; threads?: DocPayload["threads"]; marks?: Mark[] };
                if (payload.file && Array.isArray(payload.threads) && payload.storageMode) {
                  dispatch({ type: "comments", seq, workdir, file: payload.file, storageMode: payload.storageMode, threads: payload.threads, ...(payload.marks ? { marks: payload.marks } : {}) });
                } else if (payload.file) {
                  const targetFile = payload.file;
                  void get<DocPayload>(`doc?${q({ workdir, file: targetFile })}`)
                    .then((doc) => dispatch({ type: "comments", seq, workdir, file: targetFile, storageMode: doc.storageMode, threads: doc.threads, marks: doc.marks }))
                    .catch(() => {});
                }
              }
            } catch {
              // malformed frame: ignore
            }
          },
        });
      }
      channel.listeners.add(onEvent);
      let active = true;
      const cleanup = () => {
        if (!active) return;
        active = false;
        outerSignal?.removeEventListener("abort", cleanup);
        channel!.listeners.delete(onEvent);
        if (channel!.listeners.size === 0 && channels.get(key) === channel) {
          channels.delete(key);
          channel!.controller.abort();
        }
      };
      outerSignal?.addEventListener("abort", cleanup, { once: true });
      return cleanup;
    },
  };
}

let seq = 100;
const nextId = (prefix: string) => `${prefix}_${(seq++).toString(36)}`;
const now = () => new Date().toISOString();

export interface MockSyncEntry {
  baseline: string;
  disk: string;
  editorDirty: boolean;
  draft?: string;
}

export interface MockAdapterExtras {
  store: MockStore;
  sync: Map<string, MockSyncEntry>;
  /** Simulate an external agent (Codex/CC) rewriting the file on disk; optionally replies to a thread. */
  simulateExternalChange(file: string, transform: (disk: string) => string, reply?: { threadId: string; body: string; author?: string }): void;
  /** Force-rotate every subscriber stream (exercises reconnect). */
  rotate(): void;
  setRotateMs(ms: number): void;
}

export type MockDocStudioAdapter = DocStudioAdapter & MockAdapterExtras;

/** In-memory adapter: same semantics as the Host, no network. */
export function createMockAdapter(store: MockStore = createMockStore(), latencyMs = 120): MockDocStudioAdapter {
  const wait = () => new Promise<void>((resolve) => setTimeout(resolve, latencyMs));
  const mockWatchlist: WatchlistManifest = { version: 1, files: [], dirs: [], ignoredFiles: [], updatedAt: "" };
  const mockNewFiles = new Set<string>();
  const mockAssets = new Map<string, string>();
  const mockPdfCache = new Map<string, { url: string; version: string; lineRects: Map<number, { x: number; y: number; w: number; h: number }> }>();
  const mockHistory = new Map<string, Array<{ entry: import("./types.js").SnapshotEntry; content: string }>>();
  const recordMockSnap = (
    file: string,
    content: string,
    reason: import("./types.js").SnapshotReason,
    extra: { pinned?: boolean; label?: string; force?: boolean } = {},
  ) => {
    let list = mockHistory.get(file);
    if (!list) {
      list = [];
      mockHistory.set(file, list);
    }
    const prev = list[list.length - 1];
    const hash = hashOf(content).replace("fnv1a32:", "").padEnd(64, "0");
    if (!extra.force && prev && prev.entry.contentHash === hash) return prev.entry;
    const prevLines = prev ? prev.content.split("\n") : [];
    const nextLines = content.split("\n");
    const entry: import("./types.js").SnapshotEntry = {
      id: nextId("snap"),
      file,
      contentHash: hash,
      bytes: content.length,
      lines: nextLines.length,
      addedLines: Math.max(0, nextLines.length - prevLines.length + (prev ? 1 : 0)),
      removedLines: Math.max(0, prevLines.length - nextLines.length + (prev ? 1 : 0)),
      reason,
      createdAt: now(),
      ...(extra.pinned || reason === "milestone" ? { pinned: true } : {}),
      ...(extra.label ? { label: extra.label } : {}),
    };
    list.push({ entry, content });
    return entry;
  };
  const doc = (file: string) => {
    const entry = store.docs.get(file);
    if (!entry) throw new HttpError(404, `no such document: ${file}`);
    return entry;
  };
  const threadsOf = (file: string) => store.threads.filter((thread) => thread.file === file);
  const marksOf = (file: string) => (store.marks ??= []).filter((mark) => mark.file === file);
  const resolveMarks = (file: string, text: string): Mark[] => marksOf(file).map((mark) => ({ ...mark, ...resolveMark(text, mark.anchor) }));
  const emitMarks = (file: string) => emit({ type: "comments", seq: 0, workdir: "mock", file, storageMode: doc(file).storageMode, threads: structuredClone(threadsOf(file)), marks: structuredClone(resolveMarks(file, sync.get(file)?.disk ?? doc(file).content)) });
  const hashOf = (content: string) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < content.length; i++) {
      h ^= content.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return `fnv1a32:${(h >>> 0).toString(16).padStart(8, "0")}`;
  };
  const touch = (thread: ThreadMutationResult["thread"]) => {
    thread.updatedAt = now();
    const index = store.threads.findIndex((t) => t.id === thread.id);
    if (index === -1) store.threads.push(thread);
    else store.threads[index] = thread;
  };

  // ---- sync state + event bus (mirror of the Host DocSyncEngine / SSE route) ----
  const sync = new Map<string, MockSyncEntry>();
  const listeners = new Set<(event: StudioEvent) => void>();
  let eventSeq = 1000;
  let rotateMs = 6000;
  let rotateTimer: ReturnType<typeof setInterval> | null = null;
  const ensureRotate = () => {
    if (rotateTimer) return;
    rotateTimer = setInterval(() => emit({ type: "rotate" }), rotateMs);
  };
  const emit = (event: StudioEvent) => {
    if (event.type !== "rotate") event = { ...event, seq: ++eventSeq } as StudioEvent;
    for (const listener of listeners) listener(event);
  };
  const syncEntry = (file: string): MockSyncEntry => {
    let entry = sync.get(file);
    if (!entry) {
      const content = doc(file).content;
      entry = { baseline: content, disk: content, editorDirty: false };
      sync.set(file, entry);
    }
    return entry;
  };
  const snapshot = (file: string, input?: SyncWatchInput): SyncState => {
    const entry = syncEntry(file);
    if (input && !input.readOnly) {
      entry.editorDirty = input.editorDirty ?? entry.editorDirty;
      entry.draft = input.localDraftText ?? entry.draft;
    }
    const effectiveDirty = input?.readOnly ? input.editorDirty === true : entry.editorDirty;
    const effectiveDraft = input?.readOnly ? input.localDraftText : entry.draft;
    const base: SyncState = {
      file,
      baselineText: entry.baseline,
      baselineHash: hashOf(entry.baseline),
      diskText: entry.disk,
      diskHash: hashOf(entry.disk),
      hasExternalDiff: hashOf(entry.disk) !== hashOf(entry.baseline),
      editorDirty: effectiveDirty,
    };
    if (effectiveDirty && effectiveDraft !== undefined && base.hasExternalDiff) {
      const m = merge3(entry.baseline, effectiveDraft, entry.disk);
      return { ...base, mergedText: m.merged, hasConflict: m.hasConflict, conflictCount: m.conflictCount };
    }
    return base;
  };

  const adapter: DocStudioAdapter = {
    kind: "mock",
    async listInlineModels() {
      await wait();
      return {
        current: { provider: "mock", model: "mock-inline-1", label: "Mock Inline（默认）" },
        models: [
          { provider: "mock", model: "mock-inline-1", label: "Mock Inline（默认）" },
          { provider: "mock", model: "mock-fast", label: "Mock Fast" },
        ],
      };
    },
    streamInlineEdit: async (input, callbacks, signal) => {
      // Deterministic "model": polished rewrites that keep cites/labels/refs and math intact.
      const sleep = (ms: number) => new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(new DOMException("Aborted", "AbortError"));
        const t = setTimeout(resolve, ms);
        signal.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      });
      callbacks.onMeta?.({ backend: input.provider ? "dsh" : "byok", model: input.model ?? "mock-inline-1", provider: input.provider });
      await sleep(60);
      const text = mockInlineAnswer(input);
      const size = Math.max(3, Math.ceil(text.length / 40));
      for (let i = 0; i < text.length; i += size) {
        await sleep(25);
        callbacks.onDelta(text.slice(i, i + size));
      }
      await sleep(40);
      callbacks.onDone?.({ backend: input.provider ? "dsh" : "byok", model: input.model ?? "mock-inline-1", fullText: text });
    },
    async listFiles(workdir) {
      await wait();
      return { files: [...SAMPLE_FILES, ...store.docs.keys()].filter((f, i, a) => a.indexOf(f) === i), workdir };
    },
    async openDoc(workdir, file) {
      await wait();
      const entry = doc(file);
      // opening aligns the baseline unless an external diff is pending review
      const s = syncEntry(file);
      if (!s.editorDirty && hashOf(s.disk) === hashOf(s.baseline)) {
        s.baseline = entry.content;
        s.disk = entry.content;
      }
      recordMockSnap(file, s.disk, "initial");
      const mockAbs = `${workdir.replace(/\/$/, "")}/${file}`;
      return {
        file,
        absPath: mockAbs,
        fileUrl: `file://${encodeURI(mockAbs)}`,
        content: s.disk,
        storageMode: entry.storageMode,
        threads: structuredClone(threadsOf(file)),
        marks: structuredClone(resolveMarks(file, s.disk)),
        baselineHash: hashOf(s.baseline),
      };
    },
    async saveDoc(workdir, file, content, options) {
      await wait();
      const entry = doc(file);
      recordMockSnap(file, entry.content, "initial");
      entry.content = content;
      entry.hash += 1;
      const s = syncEntry(file);
      s.baseline = content;
      s.disk = content;
      s.editorDirty = false;
      s.draft = undefined;
      recordMockSnap(file, content, options?.historyReason ?? "manual");
      emit({ type: "sync", seq: 0, workdir, state: snapshot(file) });
      return { ok: true, baselineHash: hashOf(content) };
    },
    async addComment(input) {
      await wait();
      doc(input.file);
      const createdAt = now();
      const thread: ThreadMutationResult["thread"] = {
        id: nextId("c"),
        file: input.file,
        scope: input.scope,
        ...(input.anchor ? { anchor: input.anchor } : {}),
        status: "open",
        messages: [{ id: nextId("m"), author: input.author ?? "user", role: input.role ?? "human", body: input.body, createdAt }],
        updatedAt: createdAt,
      };
      touch(thread);
      emit({ type: "comments", seq: 0, workdir: input.workdir ?? "", file: input.file, storageMode: doc(input.file).storageMode, threads: structuredClone(threadsOf(input.file)) });
      return { thread: structuredClone(thread) };
    },
    async replyComment(input) {
      await wait();
      const thread = store.threads.find((t) => t.id === input.threadId);
      if (!thread) throw new HttpError(404, `no such thread: ${input.threadId}`);
      thread.messages.push({ id: nextId("m"), author: input.author ?? "user", role: input.role ?? "human", body: input.body, createdAt: now() });
      thread.status = "open";
      touch(thread);
      emit({ type: "comments", seq: 0, workdir: input.workdir ?? "", file: input.file, storageMode: doc(input.file).storageMode, threads: structuredClone(threadsOf(input.file)) });
      return { thread: structuredClone(thread) };
    },
    async resolveComment(input) {
      await wait();
      const thread = store.threads.find((t) => t.id === input.threadId);
      if (!thread) throw new HttpError(404, `no such thread: ${input.threadId}`);
      thread.status = input.status;
      if (input.resolutionNote) thread.messages.push({ id: nextId("m"), author: "user", role: "human", body: input.resolutionNote, createdAt: now() });
      touch(thread);
      emit({ type: "comments", seq: 0, workdir: input.workdir ?? "", file: input.file, storageMode: doc(input.file).storageMode, threads: structuredClone(threadsOf(input.file)) });
      return { thread: structuredClone(thread) };
    },
    async editMessage(input) {
      await wait();
      const message = store.threads.find((t) => t.id === input.threadId)?.messages.find((m) => m.id === input.messageId);
      if (!message) throw new HttpError(404, "message not found", "MESSAGE_NOT_FOUND");
      message.body = input.body;
      message.editedAt = now();
      emit({ type: "comments", seq: 0, workdir: input.workdir ?? "", file: input.file, storageMode: doc(input.file).storageMode, threads: structuredClone(threadsOf(input.file)) });
      return { thread: structuredClone(store.threads.find((t) => t.id === input.threadId)!) };
    },
    async deleteMessage(input) {
      await wait();
      const thread = store.threads.find((t) => t.id === input.threadId);
      if (!thread || !thread.messages.some((m) => m.id === input.messageId)) throw new HttpError(404, "message not found", "MESSAGE_NOT_FOUND");
      const deletedMessage = structuredClone(thread.messages.find((m) => m.id === input.messageId)!);
      thread.messages = thread.messages.filter((m) => m.id !== input.messageId);
      if (thread.messages.length > 0) {
        touch(thread);
        emit({ type: "comments", seq: 0, workdir: input.workdir ?? "", file: input.file, storageMode: doc(input.file).storageMode, threads: structuredClone(threadsOf(input.file)) });
        return { threads: structuredClone(threadsOf(input.file)), thread: structuredClone(thread), removedThread: null, deletedMessage };
      }
      const removed = structuredClone(thread);
      store.threads = store.threads.filter((t) => t.id !== thread.id);
      emit({ type: "comments", seq: 0, workdir: input.workdir ?? "", file: input.file, storageMode: doc(input.file).storageMode, threads: structuredClone(threadsOf(input.file)) });
      return { threads: structuredClone(threadsOf(input.file)), thread: null, removedThread: removed, deletedMessage };
    },
    async deleteThread(input) {
      await wait();
      const thread = store.threads.find((t) => t.id === input.threadId);
      if (!thread) throw new HttpError(404, "thread not found", "THREAD_NOT_FOUND");
      const removed = structuredClone(thread);
      store.threads = store.threads.filter((t) => t.id !== thread.id);
      emit({ type: "comments", seq: 0, workdir: input.workdir ?? "", file: input.file, storageMode: doc(input.file).storageMode, threads: structuredClone(threadsOf(input.file)) });
      return { threads: structuredClone(threadsOf(input.file)), removed };
    },
    async restoreMessage(input) {
      await wait();
      const message = structuredClone(input.message);
      let thread = store.threads.find((t) => t.id === input.thread.id);
      if (!thread) {
        thread = structuredClone({ ...input.thread, messages: [] });
        store.threads.push(thread);
      }
      if (!thread.messages.some((m) => m.id === message.id)) thread.messages.push(structuredClone(message));
      touch(thread);
      emit({ type: "comments", seq: 0, workdir: input.workdir ?? "", file: input.file, storageMode: doc(input.file).storageMode, threads: structuredClone(threadsOf(input.file)) });
      return { thread: structuredClone(thread) };
    },
    async restoreThread(input) {
      await wait();
      if (store.threads.some((t) => t.id === input.thread.id)) throw new HttpError(409, "thread already exists", "THREAD_EXISTS");
      const thread = structuredClone(input.thread);
      store.threads.push(thread);
      emit({ type: "comments", seq: 0, workdir: input.workdir ?? "", file: input.file, storageMode: doc(input.file).storageMode, threads: structuredClone(threadsOf(input.file)) });
      return { thread };
    },
    async applyRevision(input) {
      await wait();
      const entry = doc(input.file);
      const sync = syncEntry(input.file);
      if (hashOf(sync.disk) !== input.baseHash) {
        throw new HttpError(409, "document changed on disk", "VERSION_CONFLICT", { currentHash: hashOf(sync.disk), currentContent: sync.disk });
      }
      let content = sync.disk;
      for (const { from, to, insert } of [...input.edits].sort((a, b) => b.from - a.from)) content = content.slice(0, from) + insert + content.slice(to);
      entry.content = content;
      entry.hash += 1;
      sync.baseline = content;
      sync.disk = content;
      sync.editorDirty = false;
      sync.draft = undefined;
      emit({ type: "sync", seq: 0, workdir: input.workdir ?? "", state: snapshot(input.file) });
      return { ok: true, content, baselineHash: hashOf(content) };
    },
    async setStorageMode(workdir, file, targetMode) {
      await wait();
      const entry = doc(file);
      entry.storageMode = targetMode;
      emit({ type: "comments", seq: 0, workdir, file, storageMode: targetMode, threads: structuredClone(threadsOf(file)) });
      return { storageMode: targetMode, threads: structuredClone(threadsOf(file)) };
    },
    async setMark(input) {
      await wait();
      const file = input.file;
      doc(file);
      const previous = input.id !== undefined ? marksOf(file).find((m) => m.id === input.id) : undefined;
      if (input.id !== undefined && !previous) throw new HttpError(404, "mark not found", "MARK_NOT_FOUND");
      const timestamp = now();
      const next: Mark = {
        id: previous?.id ?? nextId("k"),
        file,
        kind: input.kind ?? previous!.kind,
        anchor: input.anchor ?? previous!.anchor,
        originalQuote: previous?.originalQuote ?? (input.anchor ? previous?.anchor.exact : undefined),
        ...(input.note === undefined ? (previous?.note ? { note: previous.note } : {}) : input.note ? { note: input.note } : {}),
        createdAt: previous?.createdAt ?? timestamp,
        updatedAt: timestamp,
      };
      store.marks = [...(store.marks ?? []).filter((m) => m.file !== file || m.id !== next.id), next];
      const marks = structuredClone(resolveMarks(file, sync.get(file)?.disk ?? doc(file).content));
      emitMarks(file);
      return { marks };
    },
    async importMarks(_workdir, file, sourceFile) {
      await wait();
      doc(sourceFile);
      const destination = doc(file);
      if (sourceFile === file) throw new HttpError(400, "请选择另一份文件。", "BAD_REQUEST");
      const existing = new Set(marksOf(file).map((mark) => mark.id));
      const copied = marksOf(sourceFile).filter((mark) => !existing.has(mark.id)).map((mark) => ({ ...mark, file }));
      store.marks = [...(store.marks ?? []), ...copied];
      if (copied.length) emitMarks(file);
      return { marks: structuredClone(resolveMarks(file, sync.get(file)?.disk ?? destination.content)), added: copied.length };
    },
    async removeMark(input) {
      await wait();
      const target = marksOf(input.file).find((m) => m.id === input.id);
      if (!target) throw new HttpError(404, "mark not found", "MARK_NOT_FOUND");
      store.marks = (store.marks ?? []).filter((m) => m.file !== input.file || m.id !== input.id);
      emitMarks(input.file);
      return { marks: structuredClone(resolveMarks(input.file, sync.get(input.file)?.disk ?? doc(input.file).content)), removed: target };
    },
    async watchSync(input) {
      await wait();
      return snapshot(input.file, input);
    },
    async resolveSync(input) {
      await wait();
      const entry = doc(input.file);
      const s = syncEntry(input.file);
      // parity with the Host: a decision made against an older disk text is refused, never applied over it
      if (input.expectedHash !== undefined && hashOf(s.disk) !== input.expectedHash) {
        throw new HttpError(409, "document changed on disk", "VERSION_CONFLICT", { currentHash: hashOf(s.disk), currentContent: s.disk });
      }
      entry.content = input.content;
      s.disk = input.content;
      s.baseline = input.baselineContent;
      s.editorDirty = false;
      s.draft = undefined;
      const hasExternalDiff = input.remainingChunks > 0;
      emit({ type: "sync", seq: 0, workdir: input.workdir, state: snapshot(input.file) });
      return { ok: true, baselineHash: hashOf(s.baseline), diskHash: hashOf(s.disk), hasExternalDiff };
    },
    subscribeEvents(workdir, onEvent, signal = new AbortController().signal) {
      const listener = (event: StudioEvent) => onEvent(event);
      listeners.add(listener);
      ensureRotate();
      const onAbort = () => {
        listeners.delete(listener);
        signal.removeEventListener("abort", onAbort);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      return () => onAbort();
    },
    async texProject(workdir, file) {
      await wait();
      const texFiles = [...store.docs.keys()].filter((f) => f.toLowerCase().endsWith(".tex"));
      const rootFile = texFiles.includes(file) ? file : texFiles[0] ?? file;
      const built = mockPdfCache.get(rootFile);
      return {
        workdir,
        currentFile: file,
        rootFile,
        candidateRoots: texFiles.length > 0 ? texFiles : [rootFile],
        projectFiles: texFiles.length > 0 ? texFiles : [rootFile],
        detectedEngine: "pdflatex",
        availableToolchains: ["latexmk"],
        recommendedToolchain: "latexmk",
        hasCachedPdf: !!built,
        hasExistingPdf: false,
        pdfVersion: built?.version ?? null,
        synctexReady: !!built,
      };
    },
    async texCompile(input) {
      await wait();
      const target = input.rootFile ?? input.file;
      const content = doc(target).content;
      const { bytes, lineRects } = buildMockPdfFromTex(content);
      const prev = mockPdfCache.get(target);
      if (prev && typeof URL !== "undefined" && prev.url.startsWith("blob:")) {
        try { URL.revokeObjectURL(prev.url); } catch { /* ignore */ }
      }
      const blobUrl = typeof Blob !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/pdf" }))
        : `data:application/pdf;base64,${btoa(String.fromCharCode(...bytes))}`;
      const version = `mock-${Date.now()}`;
      mockPdfCache.set(target, { url: blobUrl, version, lineRects });
      return {
        compiled: true,
        rootFile: target,
        engine: input.engine && input.engine !== "auto" ? input.engine : "pdflatex",
        toolchain: "latexmk",
        pdfVersion: version,
        hasPdf: true,
        durationMs: 120,
        errors: [],
        warnings: [],
        logTail: "Mock PDF compiled cleanly.",
        synctexReady: true,
      };
    },
    texPdfUrl(_workdir, file, rootFile) {
      return mockPdfCache.get(rootFile ?? file)?.url ?? null;
    },
    texWorkerUrl() {
      return null;
    },
    async texForwardSync(input) {
      const target = input.rootFile ?? input.file;
      const built = mockPdfCache.get(target);
      if (!built) return { synctexReady: false, hits: input.targets.map(() => []) };
      const hits = input.targets.map((t) => {
        const direct = built.lineRects.get(t.startLine);
        if (direct) return [{ page: 1, rects: [direct] }];
        let bestRect: { x: number; y: number; w: number; h: number } | null = null;
        let bestDist = Infinity;
        for (const [ln, r] of built.lineRects.entries()) {
          const d = Math.abs(ln - t.startLine);
          if (d < bestDist) { bestDist = d; bestRect = r; }
        }
        return bestRect ? [{ page: 1, rects: [bestRect] }] : [];
      });
      return { synctexReady: true, pageCount: 1, hits };
    },
    async texInverseSync(input) {
      const target = input.rootFile ?? input.file;
      const built = mockPdfCache.get(target);
      const content = doc(target).content;
      if (!built) return { synctexReady: false, hit: null };
      let bestLine = 1;
      let bestDist = Infinity;
      for (const [ln, r] of built.lineRects.entries()) {
        const cy = r.y + r.h / 2;
        const d = Math.abs(cy - input.y);
        if (d < bestDist) { bestDist = d; bestLine = ln; }
      }
      if (input.kind === "jump" || !input.kind) {
        return { synctexReady: true, hit: { file: target, line: bestLine, page: input.page } };
      }
      const lines = content.split("\n");
      const query = (input.selectedText ?? "").trim();
      let from = 0;
      let to = Math.min(content.length, 40);
      const idx = query.length >= 2 ? content.indexOf(query) : -1;
      if (idx >= 0) {
        from = idx;
        to = idx + query.length;
      } else {
        let offset = 0;
        for (let i = 0; i < Math.min(bestLine - 1, lines.length); i++) offset += lines[i]!.length + 1;
        const lnText = lines[Math.min(bestLine - 1, lines.length - 1)] ?? "";
        from = offset;
        to = Math.min(content.length, offset + Math.max(1, lnText.length));
      }
      const builtAnchor = buildAnchor(content, from, to);
      const rects = input.rects ?? (input.rect ? [input.rect] : []);
      if (rects.length > 0) {
        builtAnchor.anchor.pdfHint = { page: input.page, rects, kind: input.kind === "region" ? "region" : "text" };
      }
      return {
        synctexReady: true,
        hit: {
          file: target,
          line: builtAnchor.range.startLine,
          startLine: builtAnchor.range.startLine,
          endLine: builtAnchor.range.endLine,
          page: input.page,
          anchor: builtAnchor.anchor,
        },
      };
    },
    async texProjectAnnotations(_workdir, file, rootFile) {
      await wait();
      const texFiles = [...store.docs.keys()].filter((f) => f.toLowerCase().endsWith(".tex"));
      const root = rootFile ?? file;
      const files = texFiles.length > 0 ? texFiles : [root];
      const threads = files.flatMap((f) => structuredClone(threadsOf(f)));
      const marks = files.flatMap((f) => structuredClone(resolveMarks(f, sync.get(f)?.disk ?? doc(f).content)));
      return { rootFile: root, projectFiles: files, threads, marks, seq: 0 };
    },
    async historyList(_workdir, file, options) {
      await wait();
      const raw = mockHistory.get(file) ?? [];
      const all = raw.map((x) => structuredClone(x.entry)).reverse();
      let sawManual = false;
      let base: (typeof raw)[number] | undefined;
      for (let i = raw.length - 1; i >= 0; i--) {
        const item = raw[i]!;
        if (item.entry.reason === "manual") {
          sawManual = true;
          continue;
        }
        if (item.entry.reason === "external" || item.entry.reason === "ai_edit" || item.entry.reason === "sync_resolved" || item.entry.reason === "initial") {
          base = item;
          break;
        }
      }
      const cur = doc(file).content;
      const humanEditsSinceLastAi =
        sawManual && base && base.content !== cur
          ? {
              baseSnapshotId: base.entry.id,
              addedLines: Math.max(1, cur.split("\n").length - base.content.split("\n").length + 1),
              removedLines: Math.max(1, base.content.split("\n").length - cur.split("\n").length + 1),
              changedLineRanges: ["L1"],
            }
          : null;
      const filtered = options?.milestonesOnly ? all.filter((e) => e.pinned) : all;
      return { file, snapshots: options?.limit ? filtered.slice(0, options.limit) : filtered, humanEditsSinceLastAi };
    },
    async historySnapshot(_workdir, file, snapshotId, options) {
      await wait();
      const found = (mockHistory.get(file) ?? []).find((x) => x.entry.id === snapshotId);
      if (!found) throw new HttpError(404, `snapshot not found: ${snapshotId}`);
      const cur = doc(file).content;
      const unifiedDiff =
        options?.diffWithCurrent && found.content !== cur
          ? `--- ${file}@${found.entry.id}\n+++ ${file} (current)\n${found.content
              .split("\n")
              .map((l) => `-${l}`)
              .join("\n")}\n${cur
              .split("\n")
              .map((l) => `+${l}`)
              .join("\n")}`
          : "";
      return { entry: structuredClone(found.entry), content: found.content, ...(options?.diffWithCurrent ? { unifiedDiff } : {}) };
    },
    async historyCreateMilestone(input) {
      await wait();
      const entry = recordMockSnap(input.file, doc(input.file).content, "milestone", { pinned: true, label: input.label, force: true });
      return { entry: structuredClone(entry) };
    },
    async historyUpdate(input) {
      await wait();
      const found = (mockHistory.get(input.file) ?? []).find((x) => x.entry.id === input.snapshotId);
      if (!found) throw new HttpError(404, `snapshot not found: ${input.snapshotId}`);
      if (input.pinned !== undefined) found.entry.pinned = input.pinned || undefined;
      if (input.label === null) delete found.entry.label;
      else if (typeof input.label === "string") found.entry.label = input.label.trim() || undefined;
      return { entry: structuredClone(found.entry) };
    },
    async historyRestore(input) {
      await wait();
      const entry = doc(input.file);
      const found = input.snapshotId ? (mockHistory.get(input.file) ?? []).find((x) => x.entry.id === input.snapshotId) : undefined;
      const nextContent = input.content ?? found?.content;
      if (nextContent === undefined) throw new HttpError(404, "snapshot not found");
      const pre = recordMockSnap(input.file, entry.content, "pre_restore");
      entry.content = nextContent;
      const s = syncEntry(input.file);
      s.baseline = nextContent;
      s.disk = nextContent;
      s.editorDirty = false;
      s.draft = undefined;
      return {
        ok: true,
        file: input.file,
        content: nextContent,
        baselineHash: hashOf(nextContent),
        preRestoreSnapshotId: pre.id,
        restoredFiles: [input.file],
      };
    },
    async historyExport(input) {
      await wait();
      const found = (mockHistory.get(input.file) ?? []).find((x) => x.entry.id === input.snapshotId);
      if (!found) throw new HttpError(404, "snapshot not found");
      const exportedFile = input.file.replace(/(\.[^.]+)$/, ".backup$1");
      store.docs.set(exportedFile, { content: found.content, storageMode: "sidecar", hash: 1 });
      return { ok: true, file: input.file, exportedFile, snapshotId: input.snapshotId };
    },
    async revealFile(input) {
      await wait();
      throw new HttpError(501, `离线演示模式下不可调用系统文件管理器（${input.file}），请在桌面版 DSH 中使用。`);
    },
    resolveAssetUrl(_workdir, _file, src) {
      const clean = src.trim().replace(/^<|>$/g, "");
      if (!clean) return null;
      if (/^(https?:|data:image\/)/i.test(clean)) return clean;
      return mockAssets.get(clean) ?? null;
    },
    async uploadAsset(input) {
      await wait();
      const mime = (input.mimeType || "image/png").split(";")[0]!.toLowerCase();
      const ext = mime === "image/jpeg" ? ".jpg" : mime === "image/webp" ? ".webp" : mime === "image/gif" ? ".gif" : mime === "image/svg+xml" ? ".svg" : ".png";
      const relPath = `.assets/image-mock-${++seq}${ext}`;
      const raw = input.dataBase64.startsWith("data:") ? input.dataBase64 : `data:${mime};base64,${input.dataBase64}`;
      mockAssets.set(relPath, raw);
      const bytes = Math.floor((input.dataBase64.replace(/^data:[^,]+,/, "").length * 3) / 4);
      const dir = input.file.includes("/") ? input.file.slice(0, input.file.lastIndexOf("/") + 1) : "";
      return { relPath, workspaceRelPath: `${dir}${relPath}`, bytes, mimeType: mime };
    },
    async watchlistStatus(workdir) {
      await wait();
      return buildMockWatchlist(workdir);
    },
    async watchlistAdd(input) {
      await wait();
      let changed = false;
      const ignored = mockWatchlist.ignoredFiles ?? [];
      if (input.file) {
        if (ignored.includes(input.file)) {
          mockWatchlist.ignoredFiles = ignored.filter((f) => f !== input.file);
          changed = true;
        }
        const coveredByDir = mockWatchlist.dirs.some((d) => d === "" || input.file!.startsWith(`${d}/`));
        if (!coveredByDir && !mockWatchlist.files.includes(input.file)) {
          mockWatchlist.files = [...mockWatchlist.files, input.file].sort();
          changed = true;
        }
        const s = syncEntry(input.file);
        if (!s.editorDirty) s.baseline = s.disk;
        mockNewFiles.delete(input.file);
      }
      if (input.dir !== undefined) {
        const cleanDir = input.dir.replace(/^\/+|\/+$/g, "");
        if (!mockWatchlist.dirs.includes(cleanDir)) {
          mockWatchlist.dirs = [...mockWatchlist.dirs, cleanDir].sort();
          changed = true;
        }
      }
      if (changed) {
        mockWatchlist.updatedAt = now();
        emit({ type: "watchlist", seq: ++seq, workdir: input.workdir, reason: "updated", ...(input.file ? { file: input.file } : {}), ...(input.dir !== undefined ? { dir: input.dir } : {}) });
      }
      return buildMockWatchlist(input.workdir);
    },
    async watchlistRemove(input) {
      await wait();
      let changed = false;
      const ignored = mockWatchlist.ignoredFiles ?? [];
      if (input.file) {
        const next = mockWatchlist.files.filter((f) => f !== input.file);
        if (next.length !== mockWatchlist.files.length) {
          mockWatchlist.files = next;
          changed = true;
        }
        const coveredByDir = mockWatchlist.dirs.some((d) => d === "" || input.file!.startsWith(`${d}/`));
        if (coveredByDir && !ignored.includes(input.file)) {
          mockWatchlist.ignoredFiles = [...ignored, input.file].sort();
          changed = true;
        }
      }
      if (input.dir !== undefined) {
        const cleanDir = input.dir.replace(/^\/+|\/+$/g, "");
        const next = mockWatchlist.dirs.filter((d) => d !== cleanDir);
        if (next.length !== mockWatchlist.dirs.length) {
          mockWatchlist.dirs = next;
          mockWatchlist.ignoredFiles = ignored.filter((f) => next.some((d) => d === "" || f.startsWith(`${d}/`)));
          changed = true;
        }
      }
      if (changed) {
        mockWatchlist.updatedAt = now();
        emit({ type: "watchlist", seq: ++seq, workdir: input.workdir, reason: "updated" });
      }
      return buildMockWatchlist(input.workdir);
    },
    async watchlistResetBaseline(input) {
      await wait();
      const state = buildMockWatchlist(input.workdir);
      const targets = input.files && input.files.length > 0 ? new Set(input.files) : null;
      let resetCount = 0;
      let skippedDirtyCount = 0;
      for (const item of state.items) {
        if (targets && !targets.has(item.file)) continue;
        const s = syncEntry(item.file);
        if (s.editorDirty) {
          skippedDirtyCount += 1;
          continue;
        }
        s.baseline = s.disk;
        mockNewFiles.delete(item.file);
        emit({ type: "sync", seq: ++seq, workdir: input.workdir, state: snapshot(item.file) });
        resetCount += 1;
      }
      if (resetCount > 0) emit({ type: "watchlist", seq: ++seq, workdir: input.workdir, reason: "updated" });
      return { ...buildMockWatchlist(input.workdir), resetCount, skippedDirtyCount };
    },
    async watchlistClearClean(workdir) {
      await wait();
      const state = buildMockWatchlist(workdir);
      const byFile = new Map(state.items.map((i) => [i.file, i]));
      const next: string[] = [];
      let removedCount = 0;
      for (const f of mockWatchlist.files) {
        const st = byFile.get(f);
        if (!st || (!st.hasExternalDiff && !st.hasConflict && !st.isNew && st.openCommentCount === 0 && st.aiHandledCount === 0 && st.actionableMarkCount === 0)) {
          removedCount += 1;
        } else {
          next.push(f);
        }
      }
      if (removedCount > 0) {
        mockWatchlist.files = next;
        mockWatchlist.updatedAt = now();
        emit({ type: "watchlist", seq: ++seq, workdir, reason: "updated" });
      }
      return { ...buildMockWatchlist(workdir), removedCount };
    },
    async watchlistRecover(workdir) {
      await wait();
      mockWatchlist.files = [];
      mockWatchlist.dirs = [];
      mockWatchlist.ignoredFiles = [];
      mockWatchlist.updatedAt = now();
      emit({ type: "watchlist", seq: ++seq, workdir, reason: "updated" });
      return { ...buildMockWatchlist(workdir), backupFile: null };
    },
  };

  function buildMockWatchlist(workdir: string): WatchlistState {
    const allFiles = [...store.docs.keys()].sort();
    const ignored = new Set(mockWatchlist.ignoredFiles ?? []);
    const seen = new Map<string, { file: string; source: "file" | "dir"; sourceDir?: string }>();
    for (const f of mockWatchlist.files) {
      const covering = mockWatchlist.dirs.find((d) => d === "" || f.startsWith(`${d}/`));
      seen.set(f, { file: f, source: "file", ...(covering !== undefined ? { sourceDir: covering } : {}) });
    }
    const dirs: WatchlistDirSummary[] = mockWatchlist.dirs.map((dir) => {
      const matched = allFiles.filter((f) => !ignored.has(f) && (dir === "" || f.startsWith(`${dir}/`)));
      for (const f of matched) {
        const ex = seen.get(f);
        if (ex) {
          if (ex.sourceDir === undefined) ex.sourceDir = dir;
        } else {
          seen.set(f, { file: f, source: "dir", sourceDir: dir });
        }
      }
      return { dir, fileCount: matched.length, exists: true };
    });
    const items: WatchedItemStatus[] = [...seen.values()].map((entry) => {
      const exists = store.docs.has(entry.file);
      const s = exists ? syncEntry(entry.file) : undefined;
      const ths = store.threads.filter((t) => t.file === entry.file && t.status === "open");
      let openCommentCount = 0;
      let aiHandledCount = 0;
      for (const t of ths) {
        const last = t.messages[t.messages.length - 1];
        if (last?.role === "agent") aiHandledCount += 1;
        else openCommentCount += 1;
      }
      const actionableMarkCount = (store.marks ?? []).filter((m) => m.file === entry.file && (m.kind === "ai_tone" || m.kind === "rewrite")).length;
      return {
        file: entry.file,
        source: entry.source,
        ...(entry.sourceDir !== undefined ? { sourceDir: entry.sourceDir } : {}),
        exists,
        hasExternalDiff: Boolean(s && s.disk !== s.baseline),
        hasConflict: false,
        isNew: mockNewFiles.has(entry.file),
        openCommentCount,
        aiHandledCount,
        actionableMarkCount,
        ...(s ? { baselineHash: hashOf(s.baseline), diskHash: hashOf(s.disk) } : {}),
      };
    });
    return { workdir, manifest: structuredClone(mockWatchlist), items, dirs, truncated: false, limit: 100, seq };
  }

  return Object.assign(adapter, {
    store,
    sync,
    simulateExternalChange(file: string, transform: (disk: string) => string, reply?: { threadId: string; body: string; author?: string }) {
      const s = syncEntry(file);
      recordMockSnap(file, s.disk, "pre_external");
      s.disk = transform(s.disk);
      doc(file).content = s.disk;
      recordMockSnap(file, s.disk, "external");
      emit({ type: "sync", seq: 0, workdir: "mock", state: snapshot(file) });
      if (reply) {
        const thread = store.threads.find((t) => t.id === reply.threadId);
        if (thread) {
          thread.messages.push({ id: nextId("m"), author: reply.author ?? "codex", role: "agent", body: reply.body, createdAt: now() });
          touch(thread);
        }
        emit({ type: "comments", seq: 0, workdir: "mock", file, storageMode: doc(file).storageMode, threads: structuredClone(threadsOf(file)) });
      }
    },
    rotate: () => emit({ type: "rotate" }),
    setRotateMs(ms: number) {
      rotateMs = ms;
      if (rotateTimer) {
        clearInterval(rotateTimer);
        rotateTimer = null;
      }
      if (listeners.size > 0) ensureRotate();
    },
  });
}

/** Probe whether a real Host is reachable; falls back to the mock otherwise. */
export async function detectAdapter(options: HttpAdapterOptions = {}): Promise<DocStudioAdapter> {
  const http = createHttpAdapter(options);
  try {
    await http.listFiles("probe");
    return http;
  } catch {
    return createMockAdapter();
  }
}

/** The mock "model": a few academic rewrites; cite/label/ref/math tokens are never touched. */
export function mockInlineAnswer(input: InlineEditInput): string {
  if (input.mode === "ask") {
    return [
      `**关于这段内容的局部解析**`,
      "",
      `- 该段的核心主张是：「${input.selection.trim().split(/\s+/).slice(0, 6).join(" ")}…」的论证依赖前文给出的定义；`,
      `- 从复杂度角度看，检索步骤约为 $\\mathcal{O}(n \\log n)$，与 $k$ 呈线性关系 $\\mathcal{O}(k)$；`,
      "- 建议核对符号一致性：\\cite / \\ref 指向是否与正文符号一一对应。",
      "",
      "> 以上仅基于选区与前后 30 行上下文，未读取全文。",
    ].join("\n");
  }
  const s = input.selection;
  if (input.fileKind === "tex") {
    return s
      .replace(/\bHowever,\b/g, "Nevertheless,")
      .replace(/\bremains debated\b/g, "remains contested")
      .replace(/\bwe argue that\b/g, "this work argues that")
      .replace(/\bvery\b/g, "notably")
      .replace(/\bIn this work\b/g, "Herein");
  }
  return s
    .replace(/我们/g, "本文")
    .replace(/可以发现/g, "可见")
    .replace(/非常/g, "显著")
    .replace(/很多的/g, "大量")
    .replace(/是一种/g, "是一种典型的")
    .trim();
}

export type { DocPayload };
