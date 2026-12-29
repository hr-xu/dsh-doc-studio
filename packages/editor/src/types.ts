/**
 * Shared data model for dsh-doc-studio comments and documents.
 *
 * Kept structurally identical to `packages/core` (CommentThread / TextQuoteAnchor)
 * so the Web client, the Host REST API and the stdio MCP server speak one shape.
 */

/** Scale-independent normalized `[0..1]` rectangle on a PDF page (origin top-left). */
export interface PdfRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Optional PDF visual hint stored alongside a `.tex` anchor (for PDF word/region overlays). */
export interface PdfAnchorHint {
  page: number;
  rects: PdfRect[];
  kind: "text" | "region";
  /** PDF build version at creation time; stale hints fall back to live SyncTeX rects. */
  pdfVersion?: string;
}

/** W3C TextQuoteSelector-style anchor captured from an editor selection. */
export interface TextQuoteAnchor {
  /** Selected original text. */
  exact: string;
  /** ~48 characters of leading context. */
  prefix: string;
  /** ~48 characters of trailing context. */
  suffix: string;
  /** Character offset hint (disambiguates repeated fragments). */
  hintStartOffset?: number;
  /** 1-based line hint. */
  hintStartLine?: number;
  hintEndLine?: number;
  /** Optional PDF visual hint for LaTeX PDF review overlays. */
  pdfHint?: PdfAnchorHint;
}

export interface CommentMessage {
  /** Set when the body was edited after creation. */
  editedAt?: string;
  id: string;
  /** "user" | "codex" | "claude-code" | "bot:<name>" … */
  author: string;
  role: "human" | "agent";
  body: string;
  /** ISO-8601 */
  createdAt: string;
}

/** Runtime-resolved location of a thread inside the current document text. */
export interface ResolvedRange {
  from: number;
  to: number;
  startLine: number;
  endLine: number;
}

export interface CommentThread {
  id: string;
  /** Workspace-relative path. */
  file: string;
  scope: "selection" | "file";
  /** Required when scope === "selection". */
  anchor?: TextQuoteAnchor;
  status: "open" | "resolved";
  /** Runtime: fuzzy/exact anchoring failed. */
  orphaned?: boolean;
  /** Runtime: where the anchor resolves in the current text. */
  resolvedRange?: ResolvedRange;
  messages: CommentMessage[];
  updatedAt: string;
}

/**
 * Highlighter mark kinds. Shape encodes strength, colour encodes the kind:
 *  - Actionable rewrite flags (auto-cleared once rewritten & accepted):
 *    - `ai_tone` AI 味重 — orange-red wavy underline; rewrite naturally & concretely.
 *    - `rewrite` 需重写 — red solid underline; poorly phrased / awkward, rewrite.
 *  - Reference signals (persistent attributes):
 *    - `keep` 保留 — green solid underline; the wording must survive verbatim.
 *    - `like` 佳作 — violet highlighter; a style to keep and match.
 *    - `note` 留意 — blue dotted underline; a detail to keep accurate.
 */
export type MarkKind = "keep" | "like" | "note" | "ai_tone" | "rewrite";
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
export const MARK_MEANINGS: Record<MarkKind, string> = {
  keep: "一字不改地保留",
  like: "喜欢的写法，新写的文字照这个风格来",
  note: "在意的细节，保持准确",
  ai_tone: "AI 腔太重，改得更自然扎实像人话",
  rewrite: "这里写得不好或别扭，需要重写",
};

/** A highlighter mark; structurally identical to `Mark` in `packages/core`. */
export interface Mark {
  id: string;
  file: string;
  kind: MarkKind;
  anchor: TextQuoteAnchor;
  originalQuote?: string;
  candidate?: { quote: string; range: ResolvedRange };
  /** The human's optional one-line reason. */
  note?: string;
  createdAt: string;
  updatedAt: string;
  /** Runtime: fuzzy anchoring failed. */
  orphaned?: boolean;
  /** Runtime: where the anchor resolves in the current text. */
  resolvedRange?: ResolvedRange;
}

export type StorageMode = "sidecar" | "inline";

export interface DocPayload {
  file: string;
  /** Canonical absolute filesystem path (provided by Host). */
  absPath?: string;
  /** Standard `file://` URL for copying/opening links (provided by Host). */
  fileUrl?: string;
  content: string;
  storageMode: StorageMode;
  threads: CommentThread[];
  /** Highlighter marks resolved against `content`. */
  marks?: Mark[];
  baselineHash: string;
  /** Inline-mode migration rewrote the body on load. */
  updatedDocText?: string;
}

export interface FileListPayload {
  files: string[];
  workdir: string;
}

export interface AddCommentInput {
  workdir: string;
  file: string;
  scope: "selection" | "file";
  anchor?: TextQuoteAnchor;
  body: string;
  author?: string;
  role?: "human" | "agent";
}

export interface ReplyInput {
  workdir: string;
  file: string;
  threadId: string;
  body: string;
  author?: string;
  role?: "human" | "agent";
}

export interface ResolveInput {
  workdir: string;
  file: string;
  threadId: string;
  status: "open" | "resolved";
  resolutionNote?: string;
}

export interface SetMarkInput {
  workdir?: string;
  file: string;
  /** Present when an existing mark is changed instead of added. */
  id?: string;
  /** Omitted on an update: keeps the mark's kind. */
  kind?: MarkKind;
  anchor?: TextQuoteAnchor;
  expectedHash?: string;
  /** `null` clears the note; omitted keeps the current one. */
  note?: string | null;
}
export interface RemoveMarkInput {
  workdir?: string;
  file: string;
  id: string;
}
export interface MarkMutationResult {
  marks: Mark[];
}

/** Result of a mutation that may rewrite the document in `inline` storage mode. */
export interface ThreadMutationResult {
  thread: CommentThread;
  /** Only present in inline mode when comment markers changed the body. */
  updatedDocText?: string;
}

export interface StorageModeResult {
  storageMode: StorageMode;
  threads: CommentThread[];
  /** Inline migration rewrote the body. */
  updatedDocText?: string;
}

export interface EditMessageInput {
  workdir?: string;
  file: string;
  threadId: string;
  messageId: string;
  body: string;
}
export interface DeleteMessageInput {
  workdir?: string;
  file: string;
  threadId: string;
  messageId: string;
}
export interface DeleteThreadInput {
  workdir?: string;
  file: string;
  threadId: string;
}
/** Deleting a message removes its thread when nothing is left; `removedThread` is the undo snapshot. */
export interface DeleteMessageResult {
  threads: CommentThread[];
  thread: CommentThread | null;
  /** Set when the last message went with this delete (whole thread removed). */
  removedThread: CommentThread | null;
  /** The message that was deleted — pass it to `restoreMessage` to undo. */
  deletedMessage: CommentMessage;
  updatedDocText?: string;
}
export interface DeleteThreadResult {
  threads: CommentThread[];
  /** Snapshot to pass back to `restoreThread` for undo. */
  removed: CommentThread;
  updatedDocText?: string;
}
export interface ApplyRevisionInput {
  workdir?: string;
  file: string;
  /** Hash of the text the candidate was produced from; the Host refuses a stale base with 409. */
  baseHash: string;
  /** Each edit replaces [from, to) of that base text with `insert`. */
  edits: Array<{ from: number; to: number; insert: string }>;
}
export interface ApplyRevisionResult {
  ok: true;
  content: string;
  baselineHash: string;
  updatedDocText?: string;
}

/** Backend contract consumed by `DocStudioView`; implemented by HTTP and in-memory mocks. */
export interface DocStudioAdapter {
  readonly kind: "http" | "mock";
  listFiles(workdir: string): Promise<FileListPayload>;
  openDoc(workdir: string, file: string): Promise<DocPayload>;
  /** `expectedHash` (the loaded baselineHash) makes a stale save fail with 409 VERSION_CONFLICT. */
  saveDoc(workdir: string, file: string, content: string, options?: { expectedHash?: string; historyReason?: "manual" | "ai_edit" }): Promise<{ ok: true; baselineHash: string; content?: string; updatedDocText?: string }>;
  addComment(input: AddCommentInput): Promise<ThreadMutationResult>;
  replyComment(input: ReplyInput): Promise<ThreadMutationResult>;
  resolveComment(input: ResolveInput): Promise<ThreadMutationResult>;
  editMessage(input: EditMessageInput): Promise<ThreadMutationResult>;
  deleteMessage(input: DeleteMessageInput): Promise<DeleteMessageResult>;
  deleteThread(input: DeleteThreadInput): Promise<DeleteThreadResult>;
  /** Undo a deletion by re-inserting the snapshot returned from deleteThread / deleteMessage. */
  restoreThread(input: { workdir?: string; file: string; thread: CommentThread }): Promise<ThreadMutationResult>;
  /** Undo a single deleted message (thread re-created when the deletion had removed it). */
  restoreMessage(input: { workdir?: string; file: string; thread: CommentThread; message: CommentMessage }): Promise<ThreadMutationResult>;
  /** Apply a reviewed candidate revision hunk by hunk; 409 when the base text is stale. */
  applyRevision(input: ApplyRevisionInput): Promise<ApplyRevisionResult>;
  setStorageMode(workdir: string, file: string, targetMode: StorageMode): Promise<StorageModeResult>;
  /** Add a mark, or change the one with `id`. */
  setMark(input: SetMarkInput): Promise<MarkMutationResult>;
  importMarks(workdir: string, file: string, sourceFile: string): Promise<MarkMutationResult & { added: number }>;
  removeMark(input: RemoveMarkInput): Promise<MarkMutationResult & { removed: Mark }>;
  /** Register dirty/draft state and read the file's sync snapshot (M2). */
  watchSync(input: SyncWatchInput): Promise<SyncState>;
  /** Write a human decision (Accept/Reject) back to disk and move the baseline. */
  resolveSync(input: SyncResolveInput): Promise<SyncResolveResult>;
  /** Live `sync` / `comments` events for a workspace (6s-rotating SSE). Returns unsubscribe. */
  subscribeEvents(workdir: string, onEvent: (event: StudioEvent) => void, signal?: AbortSignal): () => void;
  /** Stream a Cmd+K inline edit / ask (SSE: meta → delta* → done | error). Resolves when the stream ends. */
  streamInlineEdit(input: InlineEditInput, callbacks: InlineEditCallbacks, signal: AbortSignal): Promise<void>;
  /** Models the Cmd+K panel may pick from (host default first). */
  listInlineModels(): Promise<InlineModelsResult>;
  /** Resolve a Markdown image path (relative or local absolute) into a browser-loadable URL. */
  resolveAssetUrl?(workdir: string, file: string, src: string): string | null;
  /** Save a pasted or dropped image into `<doc-dir>/.assets/` and return its relative path. */
  uploadAsset?(input: UploadAssetInput): Promise<UploadAssetResult>;
  /** LaTeX: discover root file, dependency tree, toolchains and cached PDF status. */
  texProject?(workdir: string, file: string, rootFile?: string): Promise<TexProjectInfo>;
  /** LaTeX: run isolated incremental compile (preserves last-good PDF on error). */
  texCompile?(input: TexCompileInput): Promise<TexCompileResponse>;
  /** LaTeX: cancel any in-flight background compile for the project (optionally scoped to `buildId`). */
  texCancel?(input: { workdir: string; file: string; rootFile?: string; buildId?: string }): Promise<{ ok: true; cancelled?: boolean }>;
  /** LaTeX: browser URL for fetching the latest compiled PDF bytes (or blob URL in mock). */
  texPdfUrl?(workdir: string, file: string, rootFile?: string, version?: string | null): string | null;
  /** LaTeX: URL for same-origin `pdf.worker.min.mjs`. */
  texWorkerUrl?(): string | null;
  /** LaTeX: batch forward SyncTeX lookup (`file + line` → PDF page & normalized rects). */
  texForwardSync?(input: TexForwardSyncInput): Promise<TexForwardSyncResponse>;
  /** LaTeX: inverse SyncTeX lookup (PDF click / text selection / region box → `.tex` file, line & anchor). */
  texInverseSync?(input: TexInverseSyncInput): Promise<TexInverseSyncResponse>;
  /** LaTeX: fetch all threads & marks across the project's `\input` dependency tree. */
  texProjectAnnotations?(workdir: string, file: string, rootFile?: string): Promise<TexProjectAnnotationsResponse>;
  /** Local version history: list snapshots for a document (newest first). */
  historyList?(workdir: string, file: string, options?: { limit?: number; milestonesOnly?: boolean }): Promise<{ file: string; snapshots: SnapshotEntry[]; humanEditsSinceLastAi?: HumanEditSummary | null }>;
  /** Local version history: load a single snapshot's full text (and optional milestone group). */
  historySnapshot?(workdir: string, file: string, snapshotId: string, options?: { diffWithCurrent?: boolean }): Promise<HistorySnapshotPayload>;
  /** Local version history: pin a named milestone (optionally across the whole LaTeX project). */
  historyCreateMilestone?(input: { workdir: string; file: string; label: string; includeTexProject?: boolean }): Promise<{ entry: SnapshotEntry; group?: MilestoneGroup }>;
  /** Local version history: update pin state or label of a snapshot. */
  historyUpdate?(input: { workdir: string; file: string; snapshotId: string; pinned?: boolean; label?: string | null }): Promise<{ entry: SnapshotEntry }>;
  /** Local version history: restore a full snapshot or cherry-picked content (always backs up current doc first). */
  historyRestore?(input: HistoryRestoreInput): Promise<HistoryRestoreResult>;
  /** Local version history: export a snapshot to a non-overwriting sibling file. */
  historyExport?(input: { workdir: string; file: string; snapshotId: string }): Promise<HistoryExportResult>;
  /** OS file action: reveal file (or compiled PDF) in Finder/Explorer or open with system default app. */
  revealFile?(input: FileRevealInput): Promise<FileRevealResult>;
  /** Explicit Watchlist: read workspace manifest and lightweight per-file status summary. */
  watchlistStatus?(workdir: string): Promise<WatchlistState>;
  /** Explicit Watchlist: add a single file or directory rule. */
  watchlistAdd?(input: { workdir: string; file?: string; dir?: string }): Promise<WatchlistState>;
  /** Explicit Watchlist: remove a single file or directory rule. */
  watchlistRemove?(input: { workdir: string; file?: string; dir?: string }): Promise<WatchlistState>;
  /** Explicit Watchlist: re-baseline selected or all watched files to current disk content. */
  watchlistResetBaseline?(input: { workdir: string; files?: string[] }): Promise<WatchlistState & { resetCount: number; skippedDirtyCount: number }>;
  /** Explicit Watchlist: remove clean single-file entries (keeps directory rules intact). */
  watchlistClearClean?(workdir: string): Promise<WatchlistState & { removedCount: number }>;
  /** Explicit Watchlist: backup a corrupted `.watchlist.json` and reset to an empty manifest. */
  watchlistRecover?(workdir: string): Promise<WatchlistState & { backupFile: string | null }>;
}

export interface UploadAssetInput {
  workdir: string;
  file: string;
  dataBase64: string;
  mimeType?: string;
  filename?: string;
}

export interface UploadAssetResult {
  /** Document-relative POSIX path, e.g. `.assets/image-20261228-165000-ab12cd.png`. */
  relPath: string;
  workspaceRelPath: string;
  bytes: number;
  mimeType: string;
}

export interface WatchlistManifest {
  version: 1;
  files: string[];
  dirs: string[];
  ignoredFiles?: string[];
  updatedAt: string;
}

export interface WatchedItemStatus {
  file: string;
  source: "file" | "dir";
  sourceDir?: string;
  exists: boolean;
  hasExternalDiff: boolean;
  hasConflict: boolean;
  isNew: boolean;
  openCommentCount: number;
  aiHandledCount: number;
  actionableMarkCount: number;
  baselineHash?: string;
  diskHash?: string;
}

export interface WatchlistDirSummary {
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

export type SnapshotReason =
  | "initial"
  | "pre_external"
  | "external"
  | "sync_resolved"
  | "ai_edit"
  | "manual"
  | "pre_restore"
  | "milestone";

export interface SnapshotEntry {
  id: string;
  file: string;
  contentHash: string;
  bytes: number;
  lines: number;
  addedLines: number;
  removedLines: number;
  reason: SnapshotReason;
  createdAt: string;
  pinned?: boolean;
  label?: string;
  groupId?: string;
}

export interface MilestoneGroup {
  groupId: string;
  label: string;
  rootFile: string;
  createdAt: string;
  files: Array<{ file: string; snapshotId: string; contentHash: string }>;
}

export interface HistorySnapshotPayload {
  entry: SnapshotEntry;
  content: string;
  unifiedDiff?: string;
  group?: MilestoneGroup;
}

export interface HistoryRestoreInput {
  workdir: string;
  file: string;
  snapshotId?: string;
  content?: string;
  expectedHash?: string;
  restoreGroup?: boolean;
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

export interface HumanEditSummary {
  baseSnapshotId: string;
  addedLines: number;
  removedLines: number;
  changedLineRanges: string[];
  inlineDiff?: string;
}

export interface FileRevealInput {
  workdir: string;
  file: string;
  action?: "reveal" | "open";
  target?: "doc" | "pdf";
  rootFile?: string;
}

export interface FileRevealResult {
  revealed: boolean;
  action: "reveal" | "open";
  target: "doc" | "pdf";
  path: string;
}

export type TexEngineChoice = "auto" | "pdflatex" | "xelatex" | "lualatex" | "tectonic";
export type TexDetectedEngine = "pdflatex" | "xelatex" | "lualatex";
export type TexToolchainKind = "latexmk" | "tectonic" | "existing-pdf" | "none";

export interface TexDiagnostic {
  severity: "error" | "warning";
  file?: string;
  line?: number;
  message: string;
  raw?: string;
}

export interface TexProjectInfo {
  workdir: string;
  currentFile: string;
  rootFile: string;
  candidateRoots: string[];
  projectFiles: string[];
  detectedEngine: TexDetectedEngine;
  availableToolchains: Array<"latexmk" | "tectonic" | "existing-pdf">;
  recommendedToolchain: TexToolchainKind;
  hasCachedPdf: boolean;
  hasExistingPdf: boolean;
  pdfVersion: string | null;
  synctexReady: boolean;
}

export interface TexCompileInput {
  workdir: string;
  file: string;
  rootFile?: string;
  engine?: TexEngineChoice;
  buildId?: string;
}

export interface TexCompileResponse {
  compiled: boolean;
  cancelled?: boolean;
  buildId?: string;
  rootFile: string;
  engine: string;
  toolchain: TexToolchainKind;
  pdfVersion: string | null;
  hasPdf: boolean;
  durationMs: number;
  errors: TexDiagnostic[];
  warnings: TexDiagnostic[];
  logTail: string;
  synctexReady: boolean;
}

export interface TexForwardSyncInput {
  workdir: string;
  file: string;
  rootFile?: string;
  targets: Array<{ file: string; startLine: number; endLine?: number }>;
  pageSizes?: Record<string, { width: number; height: number }>;
}

export interface TexForwardSyncHit {
  page: number;
  rects: PdfRect[];
}

export interface TexForwardSyncResponse {
  synctexReady: boolean;
  pageCount?: number;
  hits: TexForwardSyncHit[][];
}

export interface TexInverseSyncInput {
  workdir: string;
  file: string;
  rootFile?: string;
  page: number;
  x: number;
  y: number;
  rect?: PdfRect;
  rects?: PdfRect[];
  selectedText?: string;
  kind?: "jump" | "text" | "region";
  pageSize?: { width: number; height: number };
}

export interface TexInverseSyncHit {
  file: string;
  line: number;
  page: number;
  startLine?: number;
  endLine?: number;
  envName?: string;
  anchor?: TextQuoteAnchor;
}

export interface TexInverseSyncResponse {
  synctexReady: boolean;
  hit: TexInverseSyncHit | null;
}

export interface TexProjectAnnotationsResponse {
  rootFile: string;
  projectFiles: string[];
  threads: CommentThread[];
  marks: Mark[];
  seq: number;
}

export interface InlineEditInput {
  mode: "edit" | "ask";
  fileKind: "md" | "tex";
  instruction: string;
  /** The only text an `edit` may replace. */
  selection: string;
  /** Read-only context: ~30 lines before / after the selection. */
  prefixContext: string;
  suffixContext: string;
  provider?: string;
  model?: string;
  /** Highlighter marks inside the context window, for the model to respect. */
  marks?: InlineMarkRef[];
}

/** One highlighter mark as sent with a Cmd+K request (mirrors `InlineMarkRef` in core). */
export interface InlineMarkRef {
  kind: MarkKind;
  quote: string;
  note?: string;
  startLine: number;
  endLine: number;
  insideSelection: boolean;
}

/** One selectable model route (`provider/model`), as listed by the Host. */
export interface InlineModelRef {
  provider: string;
  model: string;
  /** Optional display label. */
  label?: string;
}

/** `GET /api/doc-studio/inline-models`: the host default plus every usable route. */
export interface InlineModelsResult {
  /** The host's current default Agent model (what "跟随宿主" resolves to), or null when none. */
  current: InlineModelRef | null;
  models: InlineModelRef[];
  unavailable?: string[];
}

export interface InlineEditMeta {
  backend: "dsh" | "byok";
  model: string;
  provider?: string;
}

export interface InlineEditCallbacks {
  onMeta?(meta: InlineEditMeta): void;
  /** Fired when a reasoning model streams thinking tokens before text output begins. */
  onThinking?(): void;
  /** Replacement text (edit) or answer (ask) — already stripped of `<replacement>` by the Host. */
  onDelta(text: string): void;
  onDone?(info: InlineEditMeta & { fullText: string }): void;
  onError?(error: { code: string; message: string }): void;
}

export interface SyncWatchInput {
  workdir: string;
  file: string;
  editorDirty?: boolean;
  localDraftText?: string;
  /** When true, computes the caller's sync view without mutating Host shared dirty/draft state. */
  readOnly?: boolean;
}

/** Snapshot of one file's sync state (Host `DocumentSyncState` projection). */
export interface SyncState {
  file: string;
  baselineText: string;
  baselineHash: string;
  diskText: string;
  diskHash: string;
  hasExternalDiff: boolean;
  editorDirty: boolean;
  mergedText?: string;
  hasConflict?: boolean;
  conflictCount?: number;
  /** True when delivered via compact SSE metadata (texts omitted; fetch via `watchSync` on demand). */
  compact?: boolean;
}

export interface SyncResolveInput {
  workdir: string;
  file: string;
  /** Human-decided working text (`view.state.doc`). */
  content: string;
  /** New approved baseline (`getOriginalDoc(view.state)`). */
  baselineContent: string;
  remainingChunks: number;
  /** Hash of the disk text the human reviewed; a stale decision fails with 409 instead of clobbering. */
  expectedHash?: string;
}

export interface SyncResolveResult {
  ok: true;
  baselineHash: string;
  diskHash: string;
  hasExternalDiff: boolean;
  updatedDocText?: string;
}

export type StudioEvent =
  | { type: "sync"; seq: number; workdir: string; state: SyncState }
  | { type: "comments"; seq: number; workdir: string; file: string; storageMode: StorageMode; threads: CommentThread[]; marks?: Mark[] }
  | { type: "watchlist"; seq: number; workdir: string; reason: "updated" | "dir_change"; file?: string; dir?: string }
  | { type: "rotate"; seq?: number };

/** Compact pointer instruction handed to the Composer (text is what the model receives). */
export interface ComposerPointer {
  /** Full prompt text (sent as a Markdown blockquote). */
  text: string;
  /** Compact display summary shown inside the composer chip. */
  summary: { label: string; title: string; detail?: string; body: string };
}

export function isSupportedFile(file: string): boolean {
  return /\.(md|markdown|tex)$/i.test(file);
}

export function fileKind(file: string): "md" | "tex" {
  return /\.tex$/i.test(file) ? "tex" : "md";
}
