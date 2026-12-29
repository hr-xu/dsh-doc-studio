/**
 * DocStudioView — the unified workbench: file picker, `.md` Live / Source / Read
 * (Compartment switches, no flicker), `.tex` enhanced source, Sidecar/Inline
 * storage switch, save state + Cmd+S, editor ↔ CommentRail coordination, and the
 * M2 external-change review loop (6s-rotating SSE → unifiedMergeView → Accept /
 * Reject written back to disk; dirty-edit conflicts are never overwritten).
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { buildAnchor, resolveAnchor, resolveMark, resolveThreads } from "../anchor.js";
import { HttpError } from "../api.js";
import { InlineEditSession, cmdKHandlers, type InlineRun, type InlineSessionPhase } from "../extensions/cmd-k.js";
import { createDocStudioEditor, type DocStudioEditor, type DocKind, type EditorMode, type PendingImageTarget } from "../extensions/doc-studio.js";
import { measureAnchors, setActiveCommentEffect, setCommentsEffect, setDraftRangeEffect, type AnchorY, type CommentEntry } from "../extensions/comments.js";
import { setActiveMarkEffect, setMarksEffect, setMarksVisibleKindsEffect, type MarkEntry, type MarkTarget } from "../extensions/marks.js";
import { CommentDraftController, type DraftSnapshot, type PendingDraft } from "../comment-draft.js";
import { proposedDocument } from "../thread-suggestion.js";
import { buildPointer } from "../pointer.js";
import {
  buildInsertedImageSnippet,
  computeTexImagePath,
  isTexEngineUnsafeImageExt,
  MAX_IMAGE_UPLOAD_BYTES,
} from "../image-syntax.js";
import { loadInlineModelPreference, observeSharedModel, updateSharedModel, type InlineModelPreference } from "../inline-model-preference.js";
import type { InlineModelsResult } from "../types.js";
import { applyReview, buildReview, reviewMarkdown, type ReviewUnit } from "../review-model.js";
import { ExternalSyncAnnotation, type ResolveProgress } from "../extensions/merge-diff.js";
import type {
  TextQuoteAnchor,
  ResolvedRange,
  CommentThread,
  ComposerPointer,
  DocStudioAdapter,
  StorageMode,
  StudioEvent,
  SyncState,
  TexProjectInfo,
  TexCompileResponse,
  TexDiagnostic,
  TexEngineChoice,
  TexForwardSyncHit,
  PdfRect,
  SnapshotEntry,
  MilestoneGroup,
  HumanEditSummary,
  WatchlistState,
} from "../types.js";
import {
  ACTIONABLE_MARK_KINDS,
  REFERENCE_MARK_KINDS,
  fileKind,
  isActionableMarkKind,
  isSupportedFile,
  MARK_KINDS,
  MARK_LABELS,
  MARK_MEANINGS,
  type Mark,
  type MarkKind,
} from "../types.js";
import { CommentRail } from "./CommentRail.js";
import { HistoryPanel } from "./HistoryPanel.js";
import { FloatingCommentPopover } from "./FloatingCommentPopover.js";
import { ReadOnlyView } from "./ReadOnlyView.js";
import { PdfReviewView, type PdfLoadedIdentity, type PdfRegionPayload, type PdfSelectionPayload } from "./PdfReviewView.js";
import { CmdKPanel, type CmdKMode } from "./CmdKPanel.js";
import { SidebarIcon, WatchIcon, WorkbenchSidebar, sortWatchedItems } from "./WorkbenchSidebar.js";
import { isAgentHandledThread, partitionThreads, previousRoundThreadIds, visibleEditorThreads } from "../thread-state.js";

export type ViewMode = EditorMode | "read";

/** Imperative handle for demos/tests: programmatic local edits and sync probing. */
export interface DocStudioViewHandle {
  getDoc(): string;
  /** Apply a local edit as if typed (marks the document dirty). */
  applyLocalEdit(transform: (doc: string) => string): void;
  /** Force a `watchSync` round-trip and apply the result (test hook). */
  pollSync(): Promise<void>;
  /** Select `from..to` and open the Cmd+K panel (demo/test hook). */
  openCmdK(from: number, to: number): void;
  file: string | null;
}

export interface DocStudioViewProps {
  adapter: DocStudioAdapter;
  workdir: string;
  /** Lets the single toolbar host the 📁 "switch working directory" popover (DSH client). */
  workdirControl?: { sessionWorkdir?: string; onOverride(workdir: string): void; onReset(): void };
  /** Reports the open document. */
  onFileChange?(file: string | null): void;
  /** Reports whether this tab currently holds unsaved edits (used to guard cross-tab switches). */
  onDirtyChange?(dirty: boolean): void;
  /** Shared preview owner handles navigation and remembers the active scrollport. */
  scrollportRef?(element: HTMLElement | null): void;
  /** Initial file (workspace-relative). When omitted the first file is opened. */
  file?: string;
  /** Host navigation revision (DSH `tab.navigation.revision`): re-selecting the tab's original file returns to it after in-tab switching. */
  navRevision?: number;
  author?: string;
  /** Receive the pointer instruction for the left-hand Composer. */
  onCompose?(pointer: ComposerPointer): void;
  /** Host tab visibility hint (DSH `tab.visible`): pauses background work immediately without waiting for observers. */
  visible?: boolean;
  /** When `"page"`, renders the full-pane Doc Studio Workbench when no file is selected yet (`+ → Doc Studio`). */
  workbenchMode?: "doc" | "page";
  /** Open a file in a separate DSH resource tab (`⌘+Click` or行尾新 Tab 按钮). */
  onOpenInNewTab?(file: string): void;
  /** Escape hatch: open the current file in DSH's built-in read-only text preview. */
  onOpenNativePreview?(file: string): void;
  /** Controlled toggle for gentle `.md / .tex` left-click takeover in DSH file tree. Return `false` if blocked by dirty tabs. */
  defaultOpenEnabled?: boolean;
  onToggleDefaultOpen?(enabled: boolean): boolean | void;
  className?: string;
}

function withRanges(threads: CommentThread[], doc: string): CommentThread[] {
  const resolved = new Map<number, ResolvedRange>();
  for (const { index, range } of resolveThreads(doc, threads)) resolved.set(index, range);
  return threads.map((thread, index) => {
    if (thread.scope !== "selection" || !thread.anchor) return thread;
    const range = resolved.get(index);
    return { ...thread, resolvedRange: range, orphaned: range === undefined };
  });
}

const DRAFT_ANCHOR_ID = "__draft";

/** Linear comment icon (no emoji, inherits currentColor). */
export function CommentIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 3.5h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H8l-3 2.5V11.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z" />
    </svg>
  );
}

/** Horizontal "more" dots. */
export function MoreIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3.5" cy="8" r="1.3" />
      <circle cx="8" cy="8" r="1.3" />
      <circle cx="12.5" cy="8" r="1.3" />
    </svg>
  );
}

/** Linear clock-history icon (inherits currentColor). */
export function HistoryIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.6 8a5.4 5.4 0 1 0 1.4-3.6L2.4 6" />
      <path d="M2.4 3.4V6h2.6" />
      <path d="M8 5v3.2l2.1 1.3" />
    </svg>
  );
}

/** Word-level review of a candidate draft, shown inside the read view. */
export interface ReviewState {
  original: string;
  candidate: string;
  units: ReviewUnit[];
  /** For an external change: the units the human has NOT yet decided. */
  accepted: Set<string>;
  rejected: Set<string>;
  /** `candidate`: produced inside the plugin (not on disk yet). `external`: another program already wrote it to disk. */
  source: "candidate" | "external";
  localDraft?: boolean;
  /** Hash captured when the review was built: the candidate base, or the disk text the external review was shown from. */
  baseHash: string;
}

/** Minimum outer `.ds-body` width required to allow docking a side rail inline beside the editor. */
export const RAIL_DOCK_MIN_WIDTH = 1040;

/**
 * Side rails (CommentRail / HistoryPanel / WorkbenchSidebar) float as an overlay drawer on
 * laptop screens (`< 1040px`) and whenever not explicitly pinned by the user, keeping 100%
 * horizontal space for reading and editing. Deciding on the outer width avoids layout oscillation.
 */
export function isRailOverlay(bodyWidth: number, pinned = false): boolean {
  if (bodyWidth <= 0) return false;
  if (bodyWidth < RAIL_DOCK_MIN_WIDTH) return true;
  return !pinned;
}

/** Debounced dirty → adapter.watchSync so the Host can diff3-protect the draft. */
const DIRTY_SYNC_DEBOUNCE = 400;

interface CmdKState {
  sessionId: number;
  open: boolean;
  from: number;
  to: number;
  mode: CmdKMode;
  instruction: string;
  phase: InlineSessionPhase;
  buffer: string;
  thinking: boolean;
  meta: { backend: "dsh" | "byok"; model: string } | null;
  error: string | null;
  top: number;
}

const CMDK_IDLE: CmdKState = { sessionId: 0, open: false, from: 0, to: 0, mode: "edit", instruction: "", phase: "idle", buffer: "", thinking: false, meta: null, error: null, top: 0 };

interface ConflictInfo {
  count: number;
  diskText: string;
  diskHash?: string;
  baselineText: string;
  mergedText?: string;
}

export const DocStudioView = forwardRef<DocStudioViewHandle, DocStudioViewProps>(function DocStudioView(
  {
    adapter,
    workdir,
    file: initialFile,
    navRevision,
    author = "user",
    onCompose,
    onFileChange,
    onDirtyChange,
    className,
    workdirControl,
    scrollportRef,
    visible: hostVisible,
    workbenchMode = "doc",
    onOpenInNewTab,
    onOpenNativePreview,
    defaultOpenEnabled,
    onToggleDefaultOpen,
  },
  ref,
) {
  const [file, setFile] = useState<string | null>(null);
  // `.md` opens in the read ("预览审阅") view: full comment / ask / diff abilities, clean typesetting
  // Doc Studio opens in the Live editor; the preview (预览) is one click away
  const [mode, setMode] = useState<ViewMode>("live");
  const modeRef = useRef<ViewMode>("live");
  const setModeTracked = useCallback((m: ViewMode) => {
    modeRef.current = m;
    setMode(m);
  }, []);
  /** Where to return after a red/green review started from the read view. */
  const prevModeBeforeReview = useRef<ViewMode | null>(null);
  const [storageMode, setStorage] = useState<StorageMode>("sidecar");
  const [threads, setThreads] = useState<CommentThread[]>([]);
  const [marks, setMarks] = useState<Mark[]>([]);
  /** Per-kind visual visibility for highlighter marks (the marks themselves always stay available to AI). */
  const [visibleMarkKinds, setVisibleMarkKinds] = useState<Record<MarkKind, boolean>>({
    keep: true,
    like: true,
    note: true,
    ai_tone: true,
    rewrite: true,
  });
  /** The kind picker / mark card: `{ target }` creates a mark, `{ markId }` edits one. */
  const [markPop, setMarkPop] = useState<{ target?: MarkTarget; markId?: string; top: number; targetFile?: string } | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [aiHandledOpen, setAiHandledOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [autoArchiveNotice, setAutoArchiveNotice] = useState<{ ids: string[]; label: string } | null>(null);
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = activeId;
  const aiHandledOpenRef = useRef(false);
  aiHandledOpenRef.current = aiHandledOpen;
  const prevMergeActiveRef = useRef(false);
  const sentRoundIdsRef = useRef<Set<string>>(new Set());
  const autoArchiveRef = useRef<(labelPrefix: string) => Promise<void>>(async () => {});
  const [anchors, setAnchors] = useState<Map<string, AnchorY>>(new Map());
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [baselineHash, setBaselineHash] = useState("");
  const [docMeta, setDocMeta] = useState<{ absPath?: string; fileUrl?: string }>({});
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef(0);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2200);
  }, []);
  useEffect(() => () => window.clearTimeout(toastTimerRef.current), []);

  // ---- Built-in local version history state ----
  type HistoryCompareState = {
    snapshot: SnapshotEntry;
    snapshotContent: string;
    currentContent: string;
    stagedContent: string;
    pickedCount: number;
    remaining: number;
    group?: MilestoneGroup;
    prevMode: ViewMode;
    prevTexView: TexViewMode;
  };
  const historySupported = typeof adapter.historyList === "function" && typeof adapter.historySnapshot === "function";
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyOpenRef = useRef(false);
  historyOpenRef.current = historyOpen;
  const [historySnapshots, setHistorySnapshots] = useState<SnapshotEntry[]>([]);
  const [humanEditsSummary, setHumanEditsSummary] = useState<HumanEditSummary | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyCompare, setHistoryCompare] = useState<HistoryCompareState | null>(null);
  const historyCompareRef = useRef<HistoryCompareState | null>(null);
  historyCompareRef.current = historyCompare;
  const pendingSyncAfterHistoryRef = useRef(false);
  const historyCompareSeqRef = useRef(0);
  const openSeqRef = useRef(0);
  const onResolveProgressRef = useRef<(progress: ResolveProgress) => Promise<void>>(async () => {});
  const loadHistoryRef = useRef<() => Promise<void>>(async () => {});
  const [viewportHeight, setViewportHeight] = useState(600);
  const [review, setReview] = useState<{ remaining: number } | null>(null);
  const reviewRef = useRef<{ remaining: number } | null>(null);
  reviewRef.current = review;
  const [collapse, setCollapse] = useState(false);
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);
  const conflictRef = useRef<ConflictInfo | null>(null);
  conflictRef.current = conflict;
  const [cmdk, setCmdk] = useState<CmdKState>(CMDK_IDLE);
  const [draftSnap, setDraftSnap] = useState<DraftSnapshot>({ draft: null, text: "", submitting: false, error: null });
  const [draftY, setDraftY] = useState<number | null>(null);
  /** The rail is shown only when the user opens it; single comments float beside the text when closed. */
  const [railPinned, setRailPinned] = useState(false);
  /** Whether the right drawer (CommentRail / HistoryPanel) is explicitly docked on wide screens (>= 1040px). */
  const [rightDockPinned, setRightDockPinned] = useState<boolean>(() => {
    try {
      return typeof localStorage !== "undefined" && localStorage.getItem("dsh-doc-studio:right-dock-pinned") === "1";
    } catch {
      return false;
    }
  });
  const updateRightDockPinned = useCallback((next: boolean) => {
    setRightDockPinned(next);
    try {
      localStorage.setItem("dsh-doc-studio:right-dock-pinned", next ? "1" : "0");
    } catch {
      // ignore
    }
  }, []);
  /** Floating vertical left workbench drawer (collapsed by default on laptops). */
  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const [workbenchPinned, setWorkbenchPinned] = useState<boolean>(() => {
    try {
      return typeof localStorage !== "undefined" && localStorage.getItem("dsh-doc-studio:workbench-pinned") === "1";
    } catch {
      return false;
    }
  });
  const updateWorkbenchPinned = useCallback((next: boolean) => {
    setWorkbenchPinned(next);
    try {
      localStorage.setItem("dsh-doc-studio:workbench-pinned", next ? "1" : "0");
    } catch {
      // ignore
    }
  }, []);
  const watchlistSupported = typeof adapter.watchlistStatus === "function";
  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const [workspaceFilesLoading, setWorkspaceFilesLoading] = useState(false);
  const [watchlist, setWatchlist] = useState<WatchlistState | null>(null);
  const watchlistRef = useRef<WatchlistState | null>(null);
  watchlistRef.current = watchlist;
  const [watchlistLoading, setWatchlistLoading] = useState(false);
  const [watchlistError, setWatchlistError] = useState<string | null>(null);
  const [watchlistCorrupted, setWatchlistCorrupted] = useState(false);
  const watchlistRefreshTimerRef = useRef(0);
  const prevNavRevRef = useRef<number | undefined>(navRevision);
  const [nextReviewPrompt, setNextReviewPrompt] = useState<{ nextFile: string; remainingCount: number } | null>(null);
  /** Per-file viewport cache (scrollTop + cursor) for instant in-tab document switching. */
  const docViewCacheRef = useRef<Map<string, { scrollTop: number; anchor: number; head: number }>>(new Map());
  /** Vertical offset (px) inside `.ds-editor-pane` for the Notion-style floating comment popover. */
  const [commentPopTop, setCommentPopTop] = useState(8);
  /** Width of the OUTER `.ds-body` (independent of the rail being docked or floating). */
  const [bodyWidth, setBodyWidth] = useState(1200);
  const [reviewState, setReviewState] = useState<ReviewState | null>(null);
  const reviewSourceRef = useRef<ReviewState["source"] | null>(null);
  reviewSourceRef.current = reviewState?.source ?? null;
  const baselineHashRef = useRef("");
  baselineHashRef.current = baselineHash;
  const finishingRef = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // Foreground / background visibility lifecycle for DSH `keepMounted: true` tabs.
  // Combines host `tab.visible` (immediate, zero observer lag) with DOM layout fallback.
  const [domVisible, setDomVisible] = useState(true);
  const paneVisible = hostVisible !== undefined ? hostVisible && domVisible : domVisible;
  const paneVisibleRef = useRef(paneVisible);
  paneVisibleRef.current = paneVisible;
  const pendingBgSyncRef = useRef<SyncState | null>(null);
  const pendingBgSyncFetchRef = useRef(false);
  const pendingBgCommentsRef = useRef<Extract<StudioEvent, { type: "comments" }> | null>(null);
  const pendingBgTexStaleRef = useRef(false);
  const pendingBgTexAnnotationsRef = useRef(false);
  const lastPushedCommentsRef = useRef<{ list: CommentThread[]; activeId: string | null; aiHandledOpen: boolean } | null>(null);
  /** Exact diskHash currently being reviewed in MergeDiff (sent as `expectedHash` on resolveSync). */
  const reviewDiskHashRef = useRef<string>("");
  /** Single-flight version-guarded sync fetch state (prevents out-of-order overwrites or lost typing). */
  const syncInFlightRef = useRef(false);
  const syncQueuedRef = useRef(false);
  const syncQueuedPersistDirtyRef = useRef(false);
  const syncReqSeqRef = useRef(0);
  const syncTargetSeqRef = useRef(0);
  const syncAppliedSeqRef = useRef(0);
  const syncRetryCountRef = useRef(0);
  const syncRetryTimerRef = useRef(0);
  const commentsAppliedSeqRef = useRef(0);
  const reconcileSyncRef = useRef<(opts?: { persistDirty?: boolean }) => Promise<SyncState | null>>(async () => null);
  const draftCtl = useRef<CommentDraftController | null>(null);
  const draftComposingRef = useRef(false);
  const cmdkSessionIdRef = useRef(0);
  const railPinnedRef = useRef(railPinned);
  railPinnedRef.current = railPinned;
  const cmdkRef = useRef<CmdKState>(CMDK_IDLE);
  cmdkRef.current = cmdk;
  const cmdkInstructionRef = useRef("");
  useEffect(() => {
    if (!cmdk.open) cmdkInstructionRef.current = "";
    else cmdkInstructionRef.current = cmdk.instruction;
  }, [cmdk.open, cmdk.instruction]);
  const session = useRef<InlineEditSession | null>(null);
  const editorPane = useRef<HTMLDivElement>(null);

  const editorHost = useRef<HTMLDivElement>(null);
  const editor = useRef<DocStudioEditor | null>(null);
  const fileRef = useRef<string | null>(null);
  const reviewStateRef = useRef<ReviewState | null>(null);
  const threadsRef = useRef<CommentThread[]>([]);
  const marksRef = useRef<Mark[]>([]);
  const dirtyRef = useRef(false);
  const editRevisionRef = useRef(0);
  const [stashedDraft, setStashedDraft] = useState<{ file: string; text: string } | null>(null);
  const stashedDraftRef = useRef<{ file: string; text: string } | null>(null);
  stashedDraftRef.current = stashedDraft;
  const measureEditor = useRef<() => void>(() => {});
  const suppressDirty = useRef(false);
  const candidateStart = useRef({ dirty: false, baseHash: "" });
  const eventsAbort = useRef<AbortController | null>(null);
  const anchorTopRef = useRef<(pos: number) => number>(() => 8);
  const saveRef = useRef<() => Promise<boolean>>(async () => false);
  const resolveAssetUrl = useCallback(
    (src: string): string | null => {
      const currentFile = fileRef.current;
      if (!currentFile || !adapter.resolveAssetUrl) return null;
      return adapter.resolveAssetUrl(workdir, currentFile, src);
    },
    [adapter, workdir],
  );
  const resolveAssetUrlRef = useRef(resolveAssetUrl);
  resolveAssetUrlRef.current = resolveAssetUrl;

  const readFileAsBase64 = useCallback(
    (blob: File): Promise<string> =>
      new Promise((resolve, reject) => {
        if (typeof FileReader !== "undefined") {
          const reader = new FileReader();
          reader.onload = () => {
            const result = typeof reader.result === "string" ? reader.result : "";
            const comma = result.indexOf(",");
            if (comma === -1) reject(new Error("无法读取图片数据"));
            else resolve(result.slice(comma + 1));
          };
          reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
          reader.readAsDataURL(blob);
          return;
        }
        void blob
          .arrayBuffer()
          .then((buf) => {
            const bytes = new Uint8Array(buf);
            let bin = "";
            const chunk = 0x8000;
            for (let i = 0; i < bytes.length; i += chunk) {
              bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
            }
            resolve(btoa(bin));
          })
          .catch(reject);
      }),
    [],
  );

  const imageUploadChainRef = useRef<Promise<void>>(Promise.resolve());
  /** True while `openFile` is awaiting `adapter.openDoc` so old editor contents cannot accept new image pastes. */
  const openingRef = useRef(false);
  /** Incremented only after `replaceDoc` mounts a newly loaded document (distinguishes same-path reloads). */
  const mountedDocGenRef = useRef(0);
  const texProjectPendingRef = useRef<{ file: string; promise: Promise<TexProjectInfo | null> } | null>(null);

  const handlePasteOrDropImages = useCallback(
    (files: File[], target: PendingImageTarget) => {
      const currentFile = fileRef.current;
      const editorInstance = editor.current;
      if (!currentFile || !editorInstance || files.length === 0) return;
      if (openingRef.current) {
        showToast("正在切换文档，请稍后再插入图片");
        return;
      }
      const startOpenSeq = openSeqRef.current;
      const startMountedGen = mountedDocGenRef.current;
      if (historyCompareRef.current !== null) {
        showToast("请先退出历史对比模式，再插入图片");
        return;
      }
      if (reviewRef.current !== null || reviewStateRef.current !== null) {
        showToast("请先完成当前审阅，再插入图片");
        return;
      }
      if (editorInstance.view.state.readOnly || (cmdkRef.current.open && (cmdkRef.current.phase === "streaming" || cmdkRef.current.phase === "done"))) {
        showToast("当前文档已锁定，暂不能插入图片");
        return;
      }
      if (typeof adapter.uploadAsset !== "function") {
        showToast("当前环境暂不支持粘贴图片");
        return;
      }

      // Capture and track the paste/drop position immediately in CM6 so typing, selecting
      // elsewhere, or preceding async inserts never overwrite unrelated text.
      const anchorId = editorInstance.trackPendingImageRange(target.from, target.to);
      showToast(files.length === 1 ? "正在保存图片…" : `正在保存 ${files.length} 张图片…`);

      const isDocStale = () =>
        openingRef.current ||
        fileRef.current !== currentFile ||
        openSeqRef.current !== startOpenSeq ||
        mountedDocGenRef.current !== startMountedGen ||
        editor.current !== editorInstance;

      const run = async () => {
        const uploaded: Array<{ relPath: string; workspaceRelPath: string }> = [];
        const errors: string[] = [];
        try {
          for (const f of files) {
            if (isDocStale()) break;
            if (f.size > MAX_IMAGE_UPLOAD_BYTES) {
              errors.push(`图片超过 20 MB 限制：${f.name || "剪贴板图片"}`);
              continue;
            }
            try {
              const dataBase64 = await readFileAsBase64(f);
              if (isDocStale()) break;
              const res = await adapter.uploadAsset!({
                workdir,
                file: currentFile,
                dataBase64,
                ...(f.type ? { mimeType: f.type } : {}),
                ...(f.name ? { filename: f.name } : {}),
              });
              uploaded.push({ relPath: res.relPath, workspaceRelPath: res.workspaceRelPath });
            } catch (err) {
              errors.push(err instanceof Error ? err.message : String(err));
            }
          }

          // If pasting into a `.tex` file while `texProject` discovery is still running (even when
          // reusing a previous project cache across subfiles), wait for the active probe first.
          const docKind = fileKind(currentFile);
          let resolvedTexProject = texProjectRef.current;
          if (uploaded.length > 0 && docKind === "tex" && !isDocStale()) {
            const pending = texProjectPendingRef.current;
            if (pending && pending.file === currentFile) {
              resolvedTexProject = (await pending.promise) ?? texProjectRef.current;
            }
          }

          const mapped = editor.current === editorInstance ? editorInstance.readPendingImageRange(anchorId) : null;
          const cmdkLocked = cmdkRef.current.open && (cmdkRef.current.phase === "streaming" || cmdkRef.current.phase === "done");
          const blocked =
            isDocStale() ||
            historyCompareRef.current !== null ||
            reviewRef.current !== null ||
            reviewStateRef.current !== null ||
            editorInstance.view.state.readOnly ||
            cmdkLocked ||
            !mapped;

          if (blocked) {
            if (uploaded.length > 0) {
              showToast(`已保存 ${uploaded.length} 张图片至原文档 .assets/（因切换文档或当前状态锁定，未自动插入）`);
            }
            if (errors.length > 0) setError(errors[0]!);
            return;
          }

          if (uploaded.length > 0) {
            const view = editorInstance.view;
            const texRootMissing = docKind === "tex" && typeof adapter.texProject === "function" && !resolvedTexProject?.rootFile;
            const insertPaths =
              docKind === "tex"
                ? uploaded.map((item) =>
                    computeTexImagePath(item.workspaceRelPath, resolvedTexProject?.rootFile, item.relPath),
                  )
                : uploaded.map((item) => item.relPath);
            const snippet = buildInsertedImageSnippet(docKind, insertPaths);
            const docLen = view.state.doc.length;
            const origWasSelection = target.from !== target.to;
            // If the original non-empty selection was edited while uploading, never overwrite user text.
            const from = origWasSelection && mapped.touched
              ? Math.max(0, Math.min(docLen, mapped.to))
              : Math.max(0, Math.min(docLen, mapped.from));
            const to = origWasSelection && mapped.touched
              ? from
              : Math.max(from, Math.min(docLen, mapped.to));
            const line = view.state.doc.lineAt(from);
            const onEmptyLine = docKind === "md" && from === line.from && to === line.to && line.text.trim() === "";
            const insertText = onEmptyLine ? `${snippet}\n\n` : snippet;

            // Only move the user's cursor if it hasn't moved elsewhere during upload.
            const curSel = view.state.selection.main;
            const cursorStayedAtTarget = curSel.from === from && curSel.to === to;
            view.dispatch({
              changes: { from, to, insert: insertText },
              ...(cursorStayedAtTarget ? { selection: { anchor: from + insertText.length } } : {}),
              userEvent: "input.paste",
            });
            if (cursorStayedAtTarget) view.focus();

            const skippedNote = target.skippedCount ? `（已跳过 ${target.skippedCount} 个非图片文件）` : "";
            const texWarn =
              docKind === "tex" && insertPaths.some((p) => isTexEngineUnsafeImageExt(p))
                ? "；部分格式可能不被常用 TeX 引擎直接支持"
                : "";
            const texRootNote = texRootMissing ? "；未识别到 TeX 主文件，已按当前目录插入" : "";
            const touchedNote = origWasSelection && mapped.touched ? "（原选区已变更，已改在末尾插入）" : "";
            const baseMsg = uploaded.length === 1 ? "已保存图片至 .assets/" : `已保存 ${uploaded.length} 张图片至 .assets/`;
            showToast(`${baseMsg}${skippedNote}${touchedNote}${texRootNote}${texWarn}`);
          }

          if (errors.length > 0) {
            setError(errors[0]!);
          }
        } finally {
          if (editor.current === editorInstance) {
            editorInstance.clearPendingImageRange(anchorId);
          }
        }
      };

      imageUploadChainRef.current = imageUploadChainRef.current.then(run, run);
    },
    [adapter, workdir, readFileAsBase64, showToast],
  );
  const handlePasteOrDropImagesRef = useRef(handlePasteOrDropImages);
  handlePasteOrDropImagesRef.current = handlePasteOrDropImages;
  fileRef.current = file;
  threadsRef.current = threads;
  marksRef.current = marks;

  const kind: DocKind = file ? fileKind(file) : "md";

  // ---- LaTeX PDF review, isolated compilation & SyncTeX state ----
  type TexViewMode = "pdf" | "source" | "split";
  type TexCompileMode = "manual" | "auto";
  const texSupported = typeof adapter.texCompile === "function" && typeof adapter.texProject === "function";
  // Default to lightweight Source view for instant open & Diff review (zero cold-compile stall).
  const [texViewMode, setTexViewMode] = useState<TexViewMode>("source");
  const texViewModeRef = useRef<TexViewMode>(texViewMode);
  texViewModeRef.current = texViewMode;
  const [texCompileMode, setTexCompileMode] = useState<TexCompileMode>(() => {
    try {
      return typeof localStorage !== "undefined" && localStorage.getItem("dsh-doc-studio:tex-compile-mode") === "auto"
        ? "auto"
        : "manual";
    } catch {
      return "manual";
    }
  });
  const texCompileModeRef = useRef<TexCompileMode>(texCompileMode);
  texCompileModeRef.current = texCompileMode;
  const updateTexCompileMode = useCallback((next: TexCompileMode) => {
    setTexCompileMode(next);
    texCompileModeRef.current = next;
    if (next === "manual") {
      window.clearTimeout(texRecompileTimerRef.current);
    }
    try {
      localStorage.setItem("dsh-doc-studio:tex-compile-mode", next);
    } catch {
      // ignore storage restrictions
    }
  }, []);
  const [texPdfStale, setTexPdfStale] = useState(false);
  const [texProject, setTexProject] = useState<TexProjectInfo | null>(null);
  const texProjectRef = useRef<TexProjectInfo | null>(null);
  texProjectRef.current = texProject;
  const [texRoot, setTexRoot] = useState<string>("");
  const texRootRef = useRef<string>("");
  texRootRef.current = texRoot;
  const [texEngine, setTexEngine] = useState<TexEngineChoice>("auto");
  const texEngineRef = useRef<TexEngineChoice>(texEngine);
  texEngineRef.current = texEngine;
  const [texCompiling, setTexCompiling] = useState(false);
  const [texCompileResult, setTexCompileResult] = useState<TexCompileResponse | null>(null);
  const [sourceErrorsOpen, setSourceErrorsOpen] = useState(false);
  const [texPdfVersion, setTexPdfVersion] = useState<string | null>(null);
  const texPdfVersionRef = useRef<string | null>(null);
  texPdfVersionRef.current = texPdfVersion;
  const texCompileSeqRef = useRef(0);
  const activeTexBuildIdRef = useRef<string | null>(null);
  const [texProjectThreads, setTexProjectThreads] = useState<CommentThread[]>([]);
  const texProjectThreadsRef = useRef<CommentThread[]>([]);
  texProjectThreadsRef.current = texProjectThreads;
  const [texProjectMarks, setTexProjectMarks] = useState<Mark[]>([]);
  const [threadPdfBoxes, setThreadPdfBoxes] = useState<Map<string, TexForwardSyncHit[]>>(() => new Map());
  const [markPdfBoxes, setMarkPdfBoxes] = useState<Map<string, TexForwardSyncHit[]>>(() => new Map());
  const [texFlash, setTexFlash] = useState<{ page: number; rects: PdfRect[]; seq: number } | null>(null);
  const texPageSizesRef = useRef<Record<string, { width: number; height: number }>>({});
  const pendingJumpLineRef = useRef<{ file: string; line: number; openCmdK?: { from: number; to: number; mode: CmdKMode } } | null>(null);
  const draftTargetFileRef = useRef<string | null>(null);
  const texRecompileTimerRef = useRef(0);
  const scheduleTexCompileRef = useRef<(opts?: { rootOverride?: string; engineOverride?: TexEngineChoice; immediate?: boolean }) => void>(() => {});
  const notifyTexSourceChangedRef = useRef<() => void>(() => {});
  const refreshTexAnnotationsRef = useRef<() => Promise<void>>(async () => {});

  const canTexSplit = bodyWidth >= 1040;
  // On narrow viewports (< 1040px), fall back from split -> source so typing never gets yanked away.
  const effectiveTexView: TexViewMode =
    kind !== "tex"
      ? "source"
      : historyCompare !== null
        ? "source"
        : !texSupported
          ? "source"
          : texViewMode === "split" && !canTexSplit
            ? "source"
            : texViewMode;
  const showTexPdf = kind === "tex" && texSupported && historyCompare === null && (effectiveTexView === "pdf" || effectiveTexView === "split");
  const showTexPdfRef = useRef(showTexPdf);
  showTexPdfRef.current = showTexPdf;
  const showTexSource = kind === "tex" && (historyCompare !== null || effectiveTexView === "source" || effectiveTexView === "split");

  // When `.ds-editor-pane` unhides (e.g. switching PDF -> Source or Workbench page -> doc), trigger
  // a CM6 re-measure so soft line-wrapping and visibleRanges decorations sync immediately.
  useEffect(() => {
    if (!showTexSource && !file) return;
    const raf = requestAnimationFrame(() => {
      editor.current?.view.requestMeasure();
    });
    return () => cancelAnimationFrame(raf);
  }, [showTexSource, effectiveTexView, file]);

  useEffect(() => {
    onFileChange?.(file);
  }, [file, onFileChange]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useImperativeHandle(
    ref,
    () => ({
      getDoc,
      applyLocalEdit: (transform) => {
        const view = editor.current?.view;
        if (!view) return;
        const next = transform(view.state.doc.toString());
        suppressDirty.current = true;
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: next },
          annotations: Transaction.userEvent.of("input.playground"),
        });
        suppressDirty.current = false;
        editRevisionRef.current += 1;
        setDirty(true);
        dirtyRef.current = true;
        reanchor();
      },
      openCmdK: (from, to) => {
        const view = editor.current?.view;
        if (!view) return;
        view.dispatch({ selection: { anchor: from, head: to }, effects: EditorView.scrollIntoView(from, { y: "center" }) });
        view.state.facet(cmdKHandlers).onTrigger(from, to);
      },
      pollSync: async () => {
        const path = fileRef.current;
        if (!path) return;
        applySync(await adapter.watchSync({ workdir, file: path, editorDirty: dirtyRef.current, localDraftText: dirtyRef.current ? getDoc() : undefined }));
      },
      file,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [file, adapter, workdir],
  );

  const getDoc = () => editor.current?.view.state.doc.toString() ?? "";
  const replaceDoc = useCallback((text: string, options?: { preserveScroll?: boolean }) => {
    const view = editor.current?.view;
    if (!view) return;
    const currentText = view.state.doc.toString();
    if (currentText === text) return;
    const preserve = options?.preserveScroll !== false;
    const prevScroll = preserve ? view.scrollDOM.scrollTop : 0;
    const prevSel = preserve ? view.state.selection.main : null;
    const nextAnchor = prevSel ? Math.min(prevSel.anchor, text.length) : 0;
    const nextHead = prevSel ? Math.min(prevSel.head, text.length) : 0;
    // Compute minimal common-prefix/common-suffix slice so incremental updates avoid
    // invalidating the entire syntax tree and every decoration on small external edits.
    let prefix = 0;
    const minLen = Math.min(currentText.length, text.length);
    while (prefix < minLen && currentText.charCodeAt(prefix) === text.charCodeAt(prefix)) prefix++;
    let oldEnd = currentText.length;
    let newEnd = text.length;
    while (oldEnd > prefix && newEnd > prefix && currentText.charCodeAt(oldEnd - 1) === text.charCodeAt(newEnd - 1)) {
      oldEnd--;
      newEnd--;
    }
    suppressDirty.current = true;
    view.dispatch({
      changes: { from: prefix, to: oldEnd, insert: text.slice(prefix, newEnd) },
      annotations: ExternalSyncAnnotation.of(true),
      ...(preserve ? { selection: { anchor: nextAnchor, head: nextHead } } : {}),
    });
    suppressDirty.current = false;
    if (preserve) {
      view.scrollDOM.scrollTop = prevScroll;
      requestAnimationFrame(() => {
        if (editor.current?.view === view) view.scrollDOM.scrollTop = prevScroll;
      });
    }
  }, []);

  const pushEntries = useCallback((list: CommentThread[]) => {
    const view = editor.current?.view;
    if (!view) return;
    const prev = lastPushedCommentsRef.current;
    if (prev && prev.list === list && prev.activeId === activeIdRef.current && prev.aiHandledOpen === aiHandledOpenRef.current) {
      return;
    }
    lastPushedCommentsRef.current = { list, activeId: activeIdRef.current, aiHandledOpen: aiHandledOpenRef.current };
    const entries: CommentEntry[] = visibleEditorThreads(list, {
      activeId: activeIdRef.current,
      showAiHandled: aiHandledOpenRef.current,
    })
      .filter((t) => t.scope === "selection" && t.resolvedRange && !t.orphaned)
      .map((t) => ({
        id: t.id,
        from: t.resolvedRange!.from,
        to: t.resolvedRange!.to,
        status: t.status,
        handled: isAgentHandledThread(t),
      }));
    view.dispatch({ effects: setCommentsEffect.of(entries) });
  }, []);

  const applyMarks = useCallback((list: Mark[], doc: string) => {
    const next = list.map((mark) => {
      const { resolvedRange: _range, candidate: _candidate, ...stored } = mark;
      return { ...stored, ...resolveMark(doc, mark.anchor) };
    });
    marksRef.current = next;
    setMarks(next);
    const entries: MarkEntry[] = next.flatMap(({ id, kind, note, resolvedRange }) => resolvedRange
      ? [{ id, kind, note, from: resolvedRange.from, to: resolvedRange.to }]
      : []);
    editor.current?.view.dispatch({ effects: setMarksEffect.of(entries) });
  }, []);

  const applyThreads = useCallback(
    (list: CommentThread[], doc: string, nextMarks?: Mark[]) => {
      const next = withRanges(list, doc);
      setThreads(next);
      pushEntries(next);
      applyMarks(nextMarks ?? marksRef.current, doc);
    },
    [pushEntries, applyMarks],
  );

  const [markBusy, setMarkBusy] = useState(false);
  const [markError, setMarkError] = useState<string | null>(null);
  const [relinkId, setRelinkId] = useState<string | null>(null);
  const relinkRef = useRef<string | null>(null);
  relinkRef.current = relinkId;
  const markActionsRef = useRef({
    save: async (_input: { target: MarkTarget; kind: MarkKind; note?: string; targetFile?: string }) => {},
    update: async (_id: string, _patch: { kind: MarkKind; note: string | null; anchor?: TextQuoteAnchor }) => {},
    remove: async (_id: string) => {},
  });
  markActionsRef.current = {
    save: async (input) => {
      const path = input.targetFile ?? fileRef.current;
      if (!path) return;
      setMarkBusy(true);
      setMarkError(null);
      try {
        const res = await adapter.setMark({ workdir, file: path, kind: input.kind, anchor: input.target.anchor, ...(input.note !== undefined ? { note: input.note } : {}) });
        if (fileRef.current === path) applyMarks(res.marks, getDoc());
        if (fileRef.current && fileKind(fileRef.current) === "tex") void refreshTexAnnotationsRef.current();
        setRelinkId(null);
        setMarkPop(null);
      } catch (e) {
        setMarkError(e instanceof Error ? e.message : String(e));
      } finally {
        setMarkBusy(false);
      }
    },
    update: async (id, patch) => {
      const targetMark = texProjectMarks.find((m) => m.id === id) ?? marksRef.current.find((m) => m.id === id);
      const path = targetMark?.file ?? fileRef.current;
      if (!path) return;
      setMarkBusy(true);
      setMarkError(null);
      try {
        if (patch.anchor && dirtyRef.current) throw new Error("请先保存正文，再重新关联标记。");
        const res = await adapter.setMark({ workdir, file: path, id, ...patch, ...(patch.anchor ? { expectedHash: baselineHash } : {}) });
        if (fileRef.current === path) applyMarks(res.marks, getDoc());
        if (fileRef.current && fileKind(fileRef.current) === "tex") void refreshTexAnnotationsRef.current();
        setRelinkId(null);
        setMarkPop(null);
      } catch (e) {
        setMarkError(e instanceof Error ? e.message : String(e));
      } finally {
        setMarkBusy(false);
      }
    },
    remove: async (id) => {
      const targetMark = texProjectMarks.find((m) => m.id === id) ?? marksRef.current.find((m) => m.id === id);
      const path = targetMark?.file ?? fileRef.current;
      if (!path) return;
      setMarkBusy(true);
      setMarkError(null);
      try {
        const res = await adapter.removeMark({ workdir, file: path, id });
        if (fileRef.current === path) applyMarks(res.marks, getDoc());
        if (fileRef.current && fileKind(fileRef.current) === "tex") void refreshTexAnnotationsRef.current();
        setRelinkId(null);
        setMarkPop(null);
      } catch (e) {
        setMarkError(e instanceof Error ? e.message : String(e));
      } finally {
        setMarkBusy(false);
      }
    },
  };

  const reanchor = useCallback(() => {
    const doc = getDoc();
    applyThreads(threadsRef.current, doc);
    const activeDraft = draftCtl.current?.snapshot.draft;
    const view = editor.current?.view;
    if (view && activeDraft) {
      const resolved = resolveAnchor(doc, activeDraft.anchor);
      view.dispatch({ effects: setDraftRangeEffect.of(resolved ? { from: resolved.from, to: resolved.to } : null) });
    }
  }, [applyThreads]);

  /** Enter review mode: doc := diskText, baseline := baselineText. */
  const enterReview = useCallback(
    (baselineText: string, diskText: string, diskHash?: string) => {
      const merge = editor.current?.mergeDiff;
      if (!merge) return;
      replaceDoc(diskText);
      reanchor();
      if (modeRef.current === "read") {
        prevModeBeforeReview.current = "read";
        setModeTracked("live");
      }
      // Yield unpinned right drawer so Diff review gets 100% horizontal space on laptops.
      if (isRailOverlay(bodyRef.current?.clientWidth ?? 0, rightDockPinned)) {
        setRailPinned(false);
        setHistoryOpen(false);
      }
      setNextReviewPrompt(null);
      reviewDiskHashRef.current = diskHash ?? "";
      merge.enter(baselineText);
      setReview({ remaining: merge.remaining });
    },
    [replaceDoc, reanchor, setModeTracked, rightDockPinned],
  );

  /** Apply a sync snapshot from the Host: the single place that reacts to disk changes. */
  const applySync = useCallback(
    (state: SyncState): boolean => {
      if (state.file !== fileRef.current) return false;
      const merge = editor.current?.mergeDiff;
      if (!merge) return false;
      if (historyCompareRef.current) {
        // Never mutate baselineHash, editor text, or conflict/review UI while inspecting history.
        // Record that a disk/sync event arrived so exitHistoryCompare reconciles immediately.
        pendingSyncAfterHistoryRef.current = true;
        if (historyOpenRef.current) void loadHistoryRef.current();
        return true;
      }
      if (state.hasConflict) {
        // Never overwrite what the human is typing; show the banner with exact diskHash for safe resolution.
        setConflict({
          count: state.conflictCount ?? 1,
          diskText: state.diskText,
          diskHash: state.diskHash,
          baselineText: state.baselineText,
          mergedText: state.mergedText,
        });
        return true;
      }
      setConflict(null);
      if (!state.hasExternalDiff) {
        // #W7 P0-01: Another tab saved and advanced Host's shared baseline while THIS tab still
        // has unsaved local edits. NEVER silently inherit the new baselineHash (which would let
        // a subsequent save pass 409 and clobber the other tab's saved text)!
        if (dirtyRef.current && baselineHashRef.current && state.baselineHash !== baselineHashRef.current) {
          if (getDoc() === state.diskText) {
            setDirty(false);
            dirtyRef.current = false;
            setBaselineHash(state.baselineHash);
          } else {
            setConflict({
              count: 1,
              diskText: state.diskText,
              diskHash: state.diskHash,
              baselineText: getDoc(),
            });
          }
          return true;
        }
        if (merge.isActive && merge.currentMode === "external") merge.exit();
        reviewDiskHashRef.current = "";
        setReview(null);
        // the disk went back to the baseline (or another decision was made elsewhere): drop an external review
        if (reviewSourceRef.current === "external") setReviewState(null);
        if (!dirtyRef.current && state.diskText !== getDoc()) {
          replaceDoc(state.diskText);
          reanchor();
        }
        setBaselineHash(state.baselineHash);
        if (historyOpenRef.current) void loadHistoryRef.current();
        return true;
      }
      // Read view: an external change becomes a block-level review IN the preview (editor modes stay in mergeDiff).
      if (fileKind(state.file) === "md" && modeRef.current === "read" && !dirtyRef.current && state.mergedText === undefined) {
        const units = buildReview(state.baselineText, state.diskText);
        replaceDoc(state.diskText);
        reanchor();
        reviewDiskHashRef.current = state.diskHash;
        setReview(null);
        if (units.length > 0) setReviewState({ original: state.baselineText, candidate: state.diskText, units, accepted: new Set(), rejected: new Set(), source: "external", baseHash: state.diskHash });
        setBaselineHash(state.baselineHash);
        return true;
      }
      if (dirtyRef.current && state.mergedText !== undefined) {
        // clean 3-way merge: load merged text and review against the baseline
        replaceDoc(state.mergedText);
        reanchor();
        reviewDiskHashRef.current = state.diskHash;
        if (!merge.isActive) merge.enter(state.baselineText);
        else merge.setOriginal(state.baselineText);
        setReview({ remaining: merge.remaining });
        return true;
      }
      // #W7 P1-01: User undid edits back to exact baseline while `dirtyRef` stayed true -> normalize clean & enter review.
      if (dirtyRef.current && state.mergedText === undefined && getDoc() === state.baselineText) {
        setDirty(false);
        dirtyRef.current = false;
      }
      // clean editor: show the disk text against the approved baseline
      if (!dirtyRef.current) {
        enterReview(state.baselineText, state.diskText, state.diskHash);
        setBaselineHash(state.baselineHash);
        if (historyOpenRef.current) void loadHistoryRef.current();
        return true;
      }
      return false;
    },
    [enterReview, replaceDoc, reanchor],
  );

  const openFile = useCallback(
    async (path: string, opts?: { force?: boolean }): Promise<boolean> => {
      if (
        !opts?.force &&
        fileRef.current &&
        fileRef.current !== path &&
        (dirtyRef.current ||
          reviewStateRef.current ||
          reviewRef.current ||
          historyCompareRef.current ||
          cmdkRef.current.open ||
          (stashedDraftRef.current !== null && stashedDraftRef.current.file === fileRef.current))
      ) {
        pendingJumpLineRef.current = null;
        setError("请先保存当前未保存修改、处理暂存草稿，或结束进行中的审阅 / 历史对比 / Cmd+K，再切换文件。");
        return false;
      }
      const seq = ++openSeqRef.current;
      openingRef.current = true;
      // Save previous file's scroll & cursor position before switching in-place.
      const prevFile = fileRef.current;
      const prevView = editor.current?.view;
      if (prevFile && prevFile !== path && prevView) {
        const sel = prevView.state.selection.main;
        const cache = docViewCacheRef.current;
        const key = `${workdir}::${prevFile}`;
        cache.delete(key);
        cache.set(key, { scrollTop: prevView.scrollDOM.scrollTop, anchor: sel.anchor, head: sel.head });
        while (cache.size > 40) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
          else break;
        }
      }
      // Auto-dismiss unpinned overlay drawers on document switch.
      if (isRailOverlay(bodyRef.current?.clientWidth ?? 0, rightDockPinned)) {
        setRailPinned(false);
        setHistoryOpen(false);
      }
      setNextReviewPrompt(null);
      setBusy(true);
      setError(null);
      try {
        const payload = await adapter.openDoc(workdir, path);
        if (openSeqRef.current !== seq) return false;
        window.clearTimeout(dirtySyncTimer.current);
        draftCtl.current?.cancel();
        draftTargetFileRef.current = null;
        pendingSyncAfterHistoryRef.current = false;
        reviewDiskHashRef.current = "";
        syncInFlightRef.current = false;
        syncQueuedRef.current = false;
        syncQueuedPersistDirtyRef.current = false;
        syncReqSeqRef.current += 1;
        syncTargetSeqRef.current = 0;
        syncAppliedSeqRef.current = 0;
        syncRetryCountRef.current = 0;
        window.clearTimeout(syncRetryTimerRef.current);
        commentsAppliedSeqRef.current = 0;
        setFile(path);
        fileRef.current = path;
        setDocMeta({ absPath: payload.absPath, fileUrl: payload.fileUrl });
        setStorage(payload.storageMode);
        setBaselineHash(payload.baselineHash);
        setDirty(false);
        dirtyRef.current = false;
        setActiveId(null);
        setAiHandledOpen(false);
        setArchiveOpen(false);
        setAutoArchiveNotice(null);
        sentRoundIdsRef.current.clear();
        setConflict(null);
        setHistoryCompare(null);
        historyCompareRef.current = null;
        setHistorySnapshots([]);
        setHumanEditsSummary(null);
        setHistoryError(null);
        editor.current?.mergeDiff.exit();
        setReview(null);
        setReviewState(null);
        setReviewIndex(0);
        prevModeBeforeReview.current = null;
        setModeTracked("live");
        const initialDoc = payload.updatedDocText ?? payload.content;
        replaceDoc(initialDoc, { preserveScroll: false });
        mountedDocGenRef.current += 1;
        if (editor.current) editor.current.setKind(fileKind(path));
        applyThreads(payload.threads, initialDoc, payload.marks ?? []);
        setMarkPop(null);
        setRelinkId(null);
        const state = await adapter.watchSync({ workdir, file: path, editorDirty: false, readOnly: true });
        if (openSeqRef.current !== seq) return false;
        applySync(state);
        // Honor pending SyncTeX / error line jump queued before switching `.tex` subfiles
        const jump = pendingJumpLineRef.current;
        if (jump && jump.file === path && editor.current) {
          pendingJumpLineRef.current = null;
          const view = editor.current.view;
          const lineNo = Math.max(1, Math.min(view.state.doc.lines, jump.line));
          const ln = view.state.doc.line(lineNo);
          if (jump.openCmdK) {
            const from = Math.max(0, Math.min(view.state.doc.length, jump.openCmdK.from));
            const to = Math.max(from, Math.min(view.state.doc.length, jump.openCmdK.to));
            view.dispatch({
              selection: { anchor: from, head: to },
              effects: EditorView.scrollIntoView(from, { y: "center" }),
            });
            setCmdk({ ...CMDK_IDLE, sessionId: ++cmdkSessionIdRef.current, open: true, from, to, mode: jump.openCmdK.mode, top: Math.max(8, anchorTopRef.current(from)) });
          } else {
            view.dispatch({
              selection: { anchor: ln.from },
              effects: EditorView.scrollIntoView(ln.from, { y: "center" }),
            });
            view.focus();
          }
        } else if (editor.current) {
          // Restore cached scroll & cursor when switching back to a previously viewed file in this tab.
          const cached = docViewCacheRef.current.get(`${workdir}::${path}`);
          if (cached) {
            const view = editor.current.view;
            const len = view.state.doc.length;
            const anchor = Math.max(0, Math.min(len, cached.anchor));
            const head = Math.max(0, Math.min(len, cached.head));
            view.dispatch({ selection: { anchor, head } });
            requestAnimationFrame(() => {
              if (fileRef.current === path && editor.current?.view === view) {
                view.scrollDOM.scrollTop = cached.scrollTop;
              }
            });
          }
        }
        return true;
      } catch (e) {
        if (openSeqRef.current === seq) setError(e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        if (openSeqRef.current === seq) {
          openingRef.current = false;
          setBusy(false);
        }
      }
    },
    [adapter, workdir, applyThreads, applySync, replaceDoc, setModeTracked],
  );

  const dirtySyncTimer = useRef(0);

  // First mount: create the editor, then list files.
  useEffect(() => {
    if (!editorHost.current) return;
    const instance = createDocStudioEditor(editorHost.current, {
      doc: "",
      kind: "md",
      mode: "live",
      resolveAssetUrl: (src) => resolveAssetUrlRef.current(src),
      markHandlers: {
        onPickMark: (target, kind) => {
          const actions = markActionsRef.current;
          if (!fileRef.current || reviewStateRef.current !== null || historyCompareRef.current !== null) return;
          const relinking = marksRef.current.find((mark) => mark.id === relinkRef.current);
          if (relinking) {
            setMarkPop({ target, markId: relinking.id, top: 8 });
            return;
          }
          if (kind) void actions.save({ target, kind });
          else { session.current?.dismiss(); setCmdk(CMDK_IDLE); setMarkPop({ target, top: Math.max(8, anchorTopRef.current(target.range.from)) }); }
        },
        onOpenMark: (id) => {
          const mark = marksRef.current.find((m) => m.id === id);
          if (!mark || !fileRef.current) return;
          if (reviewStateRef.current !== null) return;
          setMarkPop({ markId: id, top: Math.max(8, anchorTopRef.current(mark.resolvedRange?.from ?? 0)) });
        },
      },
      handlers: {
        onSave: () => void saveRef.current(),
        onDocMutated: () => {
          if (suppressDirty.current || historyCompareRef.current) return;
          editRevisionRef.current += 1;
          if (!dirtyRef.current) {
            setDirty(true);
            dirtyRef.current = true;
          }
          if (fileRef.current && fileKind(fileRef.current) === "tex") {
            setTexPdfStale(true);
          }
          // Highlights already track edits incrementally via CM6 `changes.mapPos`; defer full
          // `doc.toString()` + host sync until typing pauses, routed through the unified guarded reconciler.
          window.clearTimeout(dirtySyncTimer.current);
          dirtySyncTimer.current = window.setTimeout(() => {
            if (!fileRef.current || !dirtyRef.current) return;
            void reconcileSyncRef.current({ persistDirty: true });
          }, DIRTY_SYNC_DEBOUNCE);
        },
        onStartDraft: (anchor: TextQuoteAnchor, range: ResolvedRange) => {
          if (historyCompareRef.current !== null) return;
          startDraft(anchor, range);
        },
        onSelect: (id) => {
          setMarkPop(null);
          setActiveId(id);
          if (!railPinnedRef.current) {
            const t = threadsRef.current.find((item) => item.id === id);
            setCommentPopTop(Math.max(8, anchorTopRef.current(t?.resolvedRange?.from ?? 0)));
          }
        },
        onCmdK: (from, to, mode) => {
          if (historyCompareRef.current !== null) {
            showToast("请先退出历史对比模式，再使用 Cmd+K");
            return;
          }
          session.current?.dismiss();
          setCmdk({ ...CMDK_IDLE, sessionId: ++cmdkSessionIdRef.current, open: true, from, to, mode: mode ?? "edit", top: anchorTopRef.current(from) });
        },
        onCmdKEscape: () => {
          const c = cmdkRef.current;
          if (!c.open) return false;
          if (c.phase === "streaming" || c.phase === "done") {
            void session.current?.abort();
            return true;
          }
          return false;
        },
        onCmdKConfirm: () => {
          const c = cmdkRef.current;
          if (!c.open || c.phase !== "done" || c.mode !== "edit") return false;
          void session.current?.confirm().then(() => setCmdk(CMDK_IDLE)).catch(() => {});
          return true;
        },
        isCmdKBusy: () => {
          const c = cmdkRef.current;
          return c.open && (c.phase === "streaming" || c.phase === "done");
        },
        onPasteOrDropImages: (files, target) => {
          handlePasteOrDropImagesRef.current(files, target);
        },
      },
      mergeDiff: {
        collapseUnchanged: collapse,
        onProgress: (progress) => void onResolveProgressRef.current(progress),
        onActiveChange: (active, remaining) => {
          if (editor.current?.mergeDiff.currentMode === "history" || historyCompareRef.current !== null) {
            return;
          }
          const wasActive = prevMergeActiveRef.current;
          prevMergeActiveRef.current = active;
          setReview(active ? { remaining } : null);
          if (active) {
            setAutoArchiveNotice(null);
            if (modeRef.current === "read") {
              prevModeBeforeReview.current = "read";
              setModeTracked("live");
            }
          } else {
            if (wasActive && remaining === 0 && !session.current?.isActive) {
              void autoArchiveRef.current("审阅完成，已自动归档");
            }
            if (prevModeBeforeReview.current === "read") {
              prevModeBeforeReview.current = null;
              setModeTracked("read");
            }
          }
        },
      },
    });
    editor.current = instance;
    session.current = new InlineEditSession({
      view: () => editor.current?.view,
      marks: () => editor.current?.view.state,
      mergeDiff: () => editor.current?.mergeDiff,
      adapter: () => adapter,
      setLocked: (locked) => instance.setLocked(locked),
      // Only the Markdown read/preview tab converts Cmd+K output into a preview review card;
      // Live Edit, Source, and LaTeX stream live red/green Diff right in place without jumping.
      showDiff: () => fileKind(fileRef.current ?? "") !== "md" || modeRef.current !== "read",
      persist: async (run: InlineRun, text: string) => {
        const res = await adapter.saveDoc(run.workdir, run.file, text, { historyReason: "ai_edit" });
        setBaselineHash(res.baselineHash);
        if (res.updatedDocText) replaceDoc(res.updatedDocText);
        setDirty(false);
        dirtyRef.current = false;
        reanchor();
        if (fileKind(run.file) === "tex") notifyTexSourceChangedRef.current();
        void loadHistoryRef.current();
      },
      onChange: (snap) => {
        setCmdk((c) => ({ ...c, phase: snap.phase, buffer: snap.buffer, thinking: snap.thinking, meta: snap.meta, error: snap.error }));
        // In the read view a streamed edit only produces a candidate that is reviewed later:
        // it must never mark the document dirty nor reach the Host as a "draft".
        if (snap.run?.fileKind === "md" && modeRef.current === "read" && snap.run.mode === "edit") {
          if (snap.phase === "streaming" || snap.phase === "done") {
            suppressDirty.current = true;
          } else {
            suppressDirty.current = false;
            setDirty(candidateStart.current.dirty);
            dirtyRef.current = candidateStart.current.dirty;
          }
        }
        // In the read view an Edit never leaves the page: the finished candidate becomes a
        // prose-aware review inside the preview.
        if (snap.phase === "done" && snap.run?.mode === "edit" && snap.run.fileKind === "md" && modeRef.current === "read" && fileRef.current) {
          const candidate = getDoc();
          const original = snap.run.originalDoc;
          const units = buildReview(original, candidate);
          void session.current?.abort(); // restore the document to the original (nothing persisted yet)
          setCmdk(CMDK_IDLE);
          suppressDirty.current = false;
          dirtyRef.current = candidateStart.current.dirty;
          setDirty(dirtyRef.current);
          if (units.length > 0) setReviewState({ original, candidate, units, accepted: new Set(), rejected: new Set(), source: "candidate", baseHash: candidateStart.current.baseHash, localDraft: candidateStart.current.dirty });
        }
      },
    });
    // Local comment draft: nothing is persisted until Enter with non-empty text.
    let lastDispatchedDraftKey = "";
    draftCtl.current = new CommentDraftController({
      addComment: async ({ anchor, range, body }) => {
        const path = draftTargetFileRef.current ?? fileRef.current;
        if (!path) return;
        const res = await adapter.addComment({ workdir, file: path, scope: "selection", anchor, body, author, role: "human" });
        draftTargetFileRef.current = null;
        if (fileRef.current === path) {
          const nextDoc = res.updatedDocText ?? getDoc();
          if (res.updatedDocText) replaceDoc(res.updatedDocText);
          applyThreads([...threadsRef.current.filter((t) => t.id !== res.thread.id), res.thread], nextDoc);
        }
        if (fileRef.current && fileKind(fileRef.current) === "tex") {
          void refreshTexAnnotationsRef.current();
        }
        // Auto-collapse newly submitted comments back to compact 1-line cards so long notes never hog the rail.
        setActiveId(null);
        void range;
      },
      onChange: (snap) => {
        setDraftSnap(snap);
        const nextKey = snap.draft ? `${snap.draft.range.from}:${snap.draft.range.to}` : "";
        if (nextKey !== lastDispatchedDraftKey) {
          lastDispatchedDraftKey = nextKey;
          const view = editor.current?.view;
          if (view) view.dispatch({ effects: setDraftRangeEffect.of(snap.draft ? { from: snap.draft.range.from, to: snap.draft.range.to } : null) });
        }
      },
    });
    const scroll = instance.view.scrollDOM;
    /** Vertical offset of `pos` inside the editor pane (for the Cmd+K panel anchor). */
    const anchorTop = (pos: number): number => {
      const pane = editorPane.current?.getBoundingClientRect();
      const coords = instance.view.coordsAtPos(Math.min(pos, instance.view.state.doc.length), -1);
      if (!pane || !coords) return 8;
      return Math.max(4, coords.top - pane.top - 8);
    };
    anchorTopRef.current = anchorTop;
    const schedule = () => {
      if (!cmdkRef.current.open) return;
      instance.view.requestMeasure({
        read: () => anchorTop(cmdkRef.current.from),
        write: (top) => {
          setCmdk((c) => (c.open && Math.abs(c.top - top) > 1 ? { ...c, top } : c));
        },
      });
    };
    measureEditor.current = schedule;
    scroll.addEventListener("scroll", schedule, { passive: true });
    const onEditorCompositionEnd = () => {
      if (pendingBgSyncFetchRef.current && paneVisibleRef.current) {
        void reconcileSyncRef.current();
      }
    };
    instance.view.contentDOM.addEventListener("compositionend", onEditorCompositionEnd);
    const ro = new ResizeObserver(() => {
      if (scroll.clientHeight) setViewportHeight(scroll.clientHeight);
      schedule();
    });
    ro.observe(scroll);
    // Measure the OUTER body only: its width does not depend on the rail being docked or floating,
    // so the overlay decision can never feed back into itself (the former 60fps oscillation).
    const bodyObserver = new ResizeObserver(() => {
      setBodyWidth(bodyRef.current?.clientWidth ?? 0);
      schedule();
    });
    if (bodyRef.current) bodyObserver.observe(bodyRef.current);
    return () => {
      measureEditor.current = () => {};
      scroll.removeEventListener("scroll", schedule);
      instance.view.contentDOM.removeEventListener("compositionend", onEditorCompositionEnd);
      ro.disconnect();
      bodyObserver.disconnect();
      draftCtl.current?.cancel();
      draftCtl.current = null;
      window.clearTimeout(dirtySyncTimer.current);
      window.clearTimeout(syncRetryTimerRef.current);
      instance.destroy();
      editor.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adapter, workdir]);

  // Track whether this keepMounted tab pane is currently visible in the foreground.
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof window === "undefined") return;
    let intersecting = true;
    let sawLayoutSize = false;
    let zeroSized = false;
    const recompute = () => {
      const docHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      const styleHidden = typeof window !== "undefined" && window.getComputedStyle(el).visibility === "hidden";
      const hiddenByLayout = styleHidden || (!intersecting && (el.offsetParent === null || zeroSized)) || (sawLayoutSize && zeroSized);
      const next = !docHidden && !hiddenByLayout;
      setDomVisible((prev) => (prev === next ? prev : next));
    };
    const onVisibility = () => recompute();
    document.addEventListener("visibilitychange", onVisibility);
    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined") {
      io = new IntersectionObserver(
        (entries) => {
          const entry = entries[entries.length - 1];
          if (!entry) return;
          const rect = entry.boundingClientRect;
          if (rect.width > 0 || rect.height > 0) sawLayoutSize = true;
          zeroSized = rect.width === 0 && rect.height === 0;
          intersecting = entry.isIntersecting;
          recompute();
        },
        { threshold: 0 },
      );
      io.observe(el);
    }
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver((entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        const { width, height } = entry.contentRect;
        if (width > 0 || height > 0) sawLayoutSize = true;
        zeroSized = width === 0 && height === 0;
        recompute();
      });
      ro.observe(el);
    }
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      io?.disconnect();
      ro?.disconnect();
    };
  }, []);

  const flushQueuedComments = useCallback(
    (path: string) => {
      const queuedComments = pendingBgCommentsRef.current;
      if (queuedComments && queuedComments.file === path) {
        pendingBgCommentsRef.current = null;
        if (queuedComments.seq === 0 || queuedComments.seq > commentsAppliedSeqRef.current) {
          if (queuedComments.seq > 0) commentsAppliedSeqRef.current = queuedComments.seq;
          applyThreads(queuedComments.threads, getDoc(), queuedComments.marks);
          setStorage(queuedComments.storageMode);
        }
      }
    },
    [applyThreads],
  );

  // Single-flight, version-guarded sync reconciliation for compact SSE notifications, dirty pauses,
  // 409 recovery, and foreground recovery.
  // - Never overwrites newer typing (`editRevisionRef`).
  // - Invalidates any in-flight older fetch when a newer sync event arrives (`syncReqSeqRef`).
  // - Checks `applySync(snap)` return value before clearing pending state.
  // - Uses bounded backoff retry when a foreground fetch fails transiently.
  const reconcileSync = useCallback(
    async (opts?: { persistDirty?: boolean }): Promise<SyncState | null> => {
      const path = fileRef.current;
      if (!path) return null;
      const persistDirty = opts?.persistDirty === true;
      if (!paneVisibleRef.current) {
        pendingBgSyncFetchRef.current = true;
        return null;
      }
      if (syncInFlightRef.current) {
        // Supersede the in-flight request so its stale response cannot apply before the newer version.
        syncReqSeqRef.current += 1;
        syncQueuedRef.current = true;
        if (persistDirty) syncQueuedPersistDirtyRef.current = true;
        return null;
      }
      window.clearTimeout(syncRetryTimerRef.current);
      syncInFlightRef.current = true;
      const openSeq = openSeqRef.current;
      const startEditRev = editRevisionRef.current;
      const targetSeqAtStart = syncTargetSeqRef.current;
      const reqSeq = ++syncReqSeqRef.current;
      const wasDirty = dirtyRef.current;
      const draftText = wasDirty ? getDoc() : undefined;
      let resultSnap: SyncState | null = null;
      try {
        const snap = await adapter.watchSync({
          workdir,
          file: path,
          editorDirty: wasDirty,
          ...(draftText !== undefined ? { localDraftText: draftText } : {}),
          ...(persistDirty && wasDirty ? {} : { readOnly: true }),
        });
        if (
          openSeqRef.current !== openSeq ||
          fileRef.current !== path ||
          syncReqSeqRef.current !== reqSeq ||
          targetSeqAtStart < syncTargetSeqRef.current
        ) {
          return null;
        }
        if (!paneVisibleRef.current) {
          pendingBgSyncFetchRef.current = true;
          return null;
        }
        if (editRevisionRef.current !== startEditRev) {
          // User continued typing during fetch: never replace newer typing with a stale merge; queue a fresh run.
          syncQueuedRef.current = true;
          if (persistDirty) syncQueuedPersistDirtyRef.current = true;
          return null;
        }
        if (editor.current?.view.composing) {
          pendingBgSyncFetchRef.current = true;
          return null;
        }
        resultSnap = snap;
        const applied = applySync(snap);
        if (applied || (!snap.hasExternalDiff && !snap.hasConflict)) {
          syncRetryCountRef.current = 0;
          syncAppliedSeqRef.current = Math.max(syncAppliedSeqRef.current, targetSeqAtStart);
          if (syncTargetSeqRef.current <= syncAppliedSeqRef.current) {
            pendingBgSyncFetchRef.current = false;
            pendingBgSyncRef.current = null;
          }
          // Apply any queued comments ONLY after sync actually succeeded (never against stale doc).
          flushQueuedComments(path);
        } else {
          pendingBgSyncFetchRef.current = true;
        }
        return resultSnap;
      } catch {
        if (openSeqRef.current === openSeq && fileRef.current === path) {
          pendingBgSyncFetchRef.current = true;
          if (paneVisibleRef.current && syncRetryCountRef.current < 3) {
            const delayMs = 1000 * 2 ** syncRetryCountRef.current;
            syncRetryCountRef.current += 1;
            window.clearTimeout(syncRetryTimerRef.current);
            syncRetryTimerRef.current = window.setTimeout(() => {
              if (openSeqRef.current === openSeq && fileRef.current === path && paneVisibleRef.current && pendingBgSyncFetchRef.current) {
                void reconcileSyncRef.current({ persistDirty });
              }
            }, delayMs);
          }
        }
        return null;
      } finally {
        syncInFlightRef.current = false;
        if (syncQueuedRef.current && paneVisibleRef.current && fileRef.current === path && openSeqRef.current === openSeq) {
          const nextPersist = syncQueuedPersistDirtyRef.current;
          syncQueuedRef.current = false;
          syncQueuedPersistDirtyRef.current = false;
          void reconcileSyncRef.current({ persistDirty: nextPersist });
        } else if (
          paneVisibleRef.current &&
          fileRef.current === path &&
          openSeqRef.current === openSeq &&
          !pendingBgSyncFetchRef.current &&
          syncTargetSeqRef.current <= syncAppliedSeqRef.current
        ) {
          flushQueuedComments(path);
        }
      }
    },
    [adapter, workdir, applySync, flushQueuedComments],
  );
  reconcileSyncRef.current = reconcileSync;

  // Reconcile any deferred background events once when this tab returns to the foreground.
  // Yield one animation frame so the browser paints the newly focused tab first (zero switch stutter).
  useEffect(() => {
    if (!paneVisible) return;
    let cancelled = false;
    const run = () => {
      if (cancelled || !paneVisibleRef.current) return;
      const path = fileRef.current;
      const pendingSync = pendingBgSyncRef.current;
      const needsSyncFetch = pendingBgSyncFetchRef.current;
      const needsTexStale = pendingBgTexStaleRef.current;
      const needsTexAnn = pendingBgTexAnnotationsRef.current;

      if (needsTexStale) {
        pendingBgTexStaleRef.current = false;
        setTexPdfStale(true);
      }
      if (needsSyncFetch && path) {
        // Keep `pendingBgSyncFetchRef` & `pendingBgCommentsRef` until `reconcileSync` applies cleanly!
        syncRetryCountRef.current = 0;
        void reconcileSync();
      } else {
        if (pendingSync && pendingSync.file === path) {
          pendingBgSyncRef.current = null;
          applySync(pendingSync);
        }
        if (path) flushQueuedComments(path);
      }
      if (needsTexAnn && path && fileKind(path) === "tex") {
        pendingBgTexAnnotationsRef.current = false;
        void refreshTexAnnotationsRef.current();
      }
    };
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : 0;
    if (!raf) run();
    return () => {
      cancelled = true;
      if (raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneVisible, reconcileSync, applySync, applyThreads]);

  // Clear pending background work whenever switching to a different file.
  useEffect(() => {
    pendingBgSyncRef.current = null;
    pendingBgSyncFetchRef.current = false;
    pendingBgCommentsRef.current = null;
    pendingBgTexStaleRef.current = false;
    pendingBgTexAnnotationsRef.current = false;
  }, [file]);

  // ---- Watchlist & Workspace file tree loaders ----
  const setWatchlistErrFrom = useCallback((e: unknown) => {
    setWatchlistError(e instanceof Error ? e.message : String(e));
    setWatchlistCorrupted(e instanceof HttpError && e.code === "WATCHLIST_CORRUPTED");
  }, []);

  const refreshWatchlist = useCallback(async () => {
    if (!adapter.watchlistStatus) return;
    setWatchlistLoading(true);
    setWatchlistError(null);
    setWatchlistCorrupted(false);
    try {
      const next = await adapter.watchlistStatus(workdir);
      setWatchlist(next);
    } catch (e) {
      setWatchlistErrFrom(e);
    } finally {
      setWatchlistLoading(false);
    }
  }, [adapter, workdir, setWatchlistErrFrom]);

  const refreshWorkspaceFiles = useCallback(async () => {
    setWorkspaceFilesLoading(true);
    try {
      const res = await adapter.listFiles(workdir);
      setWorkspaceFiles(res.files.filter(isSupportedFile));
    } catch {
      // keep previous list
    } finally {
      setWorkspaceFilesLoading(false);
    }
  }, [adapter, workdir]);

  const scheduleWatchlistRefresh = useCallback(
    (includeFiles = false) => {
      window.clearTimeout(watchlistRefreshTimerRef.current);
      watchlistRefreshTimerRef.current = window.setTimeout(() => {
        void refreshWatchlist();
        if (includeFiles) void refreshWorkspaceFiles();
      }, 180);
    },
    [refreshWatchlist, refreshWorkspaceFiles],
  );
  useEffect(() => () => window.clearTimeout(watchlistRefreshTimerRef.current), []);

  // Load lightweight watchlist summary once per workdir so toolbar badge & explicit watch icon stay live.
  useEffect(() => {
    if (adapter.watchlistStatus) void refreshWatchlist();
  }, [adapter, workdir, refreshWatchlist]);

  // Load workspace document list lazily when the workbench drawer opens or when mounted in full-page workbench mode.
  const showWorkbenchPage = workbenchMode === "page" && !file;
  useEffect(() => {
    if (workbenchOpen || showWorkbenchPage) {
      void refreshWorkspaceFiles();
      if (adapter.watchlistStatus) void refreshWatchlist();
    }
  }, [workbenchOpen, showWorkbenchPage, adapter, refreshWorkspaceFiles, refreshWatchlist]);

  const ensureWatchedOnSendToAi = useCallback(
    async (targetFile: string) => {
      if (!adapter.watchlistAdd || !targetFile) return;
      const already = watchlistRef.current?.items.some((item) => item.file === targetFile);
      if (already) return;
      try {
        const next = await adapter.watchlistAdd({ workdir, file: targetFile });
        setWatchlist(next);
        showToast("已加入追踪，AI 改完后可查看 Diff");
      } catch {
        // non-fatal
      }
    },
    [adapter, workdir, showToast],
  );

  const checkNextPendingReview = useCallback((finishedFile: string) => {
    const currentList = watchlistRef.current?.items ?? [];
    const remaining = sortWatchedItems(
      currentList.filter(
        (item) =>
          item.file !== finishedFile &&
          item.exists &&
          (item.hasExternalDiff || item.hasConflict || item.isNew),
      ),
    );
    if (remaining.length > 0) {
      setNextReviewPrompt({ nextFile: remaining[0]!.file, remainingCount: remaining.length });
    } else {
      setNextReviewPrompt(null);
    }
  }, []);

  // Live events (shared 6s-rotating SSE hub): sync + comments + watchlist.
  useEffect(() => {
    const ac = new AbortController();
    eventsAbort.current = ac;
    const isRelevantTexFile = (targetFile: string) =>
      fileRef.current !== null &&
      fileKind(fileRef.current) === "tex" &&
      (targetFile === fileRef.current || Boolean(texProjectRef.current?.projectFiles.includes(targetFile)));

    const unsubscribe = adapter.subscribeEvents(
      workdir,
      (event: StudioEvent) => {
        if (event.type === "rotate") return;
        if (event.type === "watchlist") {
          scheduleWatchlistRefresh(event.reason === "dir_change");
          return;
        }
        if (event.type === "sync") {
          // Patch matching watchlist item in-place with zero extra HTTP calls.
          if (watchlistRef.current && event.state.file) {
            setWatchlist((prev) => {
              if (!prev) return prev;
              const idx = prev.items.findIndex((i) => i.file === event.state.file);
              if (idx < 0) return prev;
              const cur = prev.items[idx]!;
              const nextDiff = event.state.hasExternalDiff === true;
              const nextConflict = event.state.hasConflict === true;
              const nextNew = nextDiff ? cur.isNew : false;
              if (
                cur.hasExternalDiff === nextDiff &&
                cur.hasConflict === nextConflict &&
                cur.isNew === nextNew &&
                cur.baselineHash === event.state.baselineHash &&
                cur.diskHash === event.state.diskHash
              ) {
                return prev;
              }
              const items = prev.items.slice();
              items[idx] = {
                ...cur,
                hasExternalDiff: nextDiff,
                hasConflict: nextConflict,
                isNew: nextNew,
                baselineHash: event.state.baselineHash,
                diskHash: event.state.diskHash,
              };
              return { ...prev, items };
            });
          }
          const isCurrentFile = event.state.file === fileRef.current;
          const isTexProjectFile = Boolean(event.state.file && fileKind(event.state.file) === "tex" && isRelevantTexFile(event.state.file));
          if (!isCurrentFile && !isTexProjectFile) return;

          if (isCurrentFile && event.seq > 0) {
            if (event.seq <= syncTargetSeqRef.current) return;
            syncTargetSeqRef.current = event.seq;
            // Invalidate any older in-flight fetch unconditionally, even if this event takes the
            // compact fast-path or direct `applySync` path.
            syncReqSeqRef.current += 1;
          }

          if (!paneVisibleRef.current) {
            if (isCurrentFile) {
              if (event.state.compact) {
                pendingBgSyncFetchRef.current = true;
                pendingBgSyncRef.current = null;
              } else {
                pendingBgSyncRef.current = event.state;
              }
            }
            if (isTexProjectFile) pendingBgTexStaleRef.current = true;
            return;
          }

          if (isCurrentFile) {
            if (event.state.compact) {
              // Fast-path no-op: no external diff, hashes match, no active review/conflict.
              if (
                !event.state.hasExternalDiff &&
                !event.state.hasConflict &&
                !dirtyRef.current &&
                !reviewRef.current &&
                !reviewStateRef.current &&
                event.state.diskHash === baselineHashRef.current
              ) {
                syncAppliedSeqRef.current = Math.max(syncAppliedSeqRef.current, event.seq);
                pendingBgSyncFetchRef.current = false;
                pendingBgSyncRef.current = null;
                if (fileRef.current) flushQueuedComments(fileRef.current);
              } else {
                pendingBgSyncFetchRef.current = true;
                syncRetryCountRef.current = 0;
                void reconcileSyncRef.current();
              }
            } else {
              if (applySync(event.state)) {
                syncAppliedSeqRef.current = Math.max(syncAppliedSeqRef.current, event.seq);
                pendingBgSyncFetchRef.current = false;
                pendingBgSyncRef.current = null;
                if (fileRef.current) flushQueuedComments(fileRef.current);
              }
            }
          }
          if (isTexProjectFile) setTexPdfStale(true);
        } else if (event.type === "comments") {
          // Patch matching watchlist item's comment/mark counts in-place with zero HTTP calls.
          if (watchlistRef.current && event.file) {
            setWatchlist((prev) => {
              if (!prev) return prev;
              const idx = prev.items.findIndex((i) => i.file === event.file);
              if (idx < 0) return prev;
              let openCommentCount = 0;
              let aiHandledCount = 0;
              for (const t of event.threads) {
                if (t.status !== "open") continue;
                if (isAgentHandledThread(t)) aiHandledCount += 1;
                else openCommentCount += 1;
              }
              const actionableMarkCount = event.marks
                ? event.marks.filter((m) => isActionableMarkKind(m.kind)).length
                : prev.items[idx]!.actionableMarkCount;
              const cur = prev.items[idx]!;
              if (
                cur.openCommentCount === openCommentCount &&
                cur.aiHandledCount === aiHandledCount &&
                cur.actionableMarkCount === actionableMarkCount
              ) {
                return prev;
              }
              const items = prev.items.slice();
              items[idx] = { ...cur, openCommentCount, aiHandledCount, actionableMarkCount };
              return { ...prev, items };
            });
          }
          const isCurrentFile = event.file === fileRef.current;
          const isTexProjectFile = isRelevantTexFile(event.file);
          if (!isCurrentFile && !isTexProjectFile) return;

          if (!paneVisibleRef.current) {
            if (isCurrentFile) {
              const prev = pendingBgCommentsRef.current;
              if (!prev || event.seq === 0 || event.seq >= prev.seq) pendingBgCommentsRef.current = event;
            }
            if (isTexProjectFile) pendingBgTexAnnotationsRef.current = true;
            return;
          }

          if (isCurrentFile) {
            if (event.seq > 0 && event.seq <= commentsAppliedSeqRef.current) return;
            if (syncInFlightRef.current) {
              // Defer until the in-flight sync finishes so comments anchor against the new doc once.
              const prev = pendingBgCommentsRef.current;
              if (!prev || event.seq === 0 || event.seq >= prev.seq) pendingBgCommentsRef.current = event;
            } else {
              if (event.seq > 0) commentsAppliedSeqRef.current = event.seq;
              applyThreads(event.threads, getDoc(), event.marks);
              setStorage(event.storageMode);
            }
          }
          if (isTexProjectFile) {
            void refreshTexAnnotationsRef.current();
          }
        }
      },
      ac.signal,
    );
    return () => {
      unsubscribe();
      ac.abort();
    };
  }, [adapter, workdir, applySync, applyThreads, flushQueuedComments, scheduleWatchlistRefresh]);

  useEffect(() => {
    if (initialFile) {
      if (isSupportedFile(initialFile)) void openFile(initialFile);
      return;
    }
    if (workbenchMode === "page") return;
    let current = true;
    adapter
      .listFiles(workdir)
      .then((res) => {
        if (!current) return;
        const list = res.files.filter(isSupportedFile);
        setWorkspaceFiles(list);
        const target = list[0];
        if (target) void openFile(target);
      })
      .catch((e) => { if (current) setError(e instanceof Error ? e.message : String(e)); });
    return () => { current = false; };
  }, [adapter, workdir, initialFile, workbenchMode, openFile, scrollportRef]);

  // P0-1: When DSH re-navigates this tab back to its original resource (`tab.navigation.revision` bumps)
  // after the user switched to another file in-place, navigate back to `initialFile`.
  useEffect(() => {
    if (navRevision === undefined) return;
    if (prevNavRevRef.current === navRevision) return;
    prevNavRevRef.current = navRevision;
    if (initialFile && isSupportedFile(initialFile) && fileRef.current !== initialFile) {
      void openFile(initialFile);
    }
  }, [navRevision, initialFile, openFile]);

  useEffect(() => {
    if (!scrollportRef) return;
    const element = mode === "read" ? bodyRef.current?.querySelector<HTMLElement>(".ds-readonly-host") : editor.current?.view.scrollDOM;
    scrollportRef(element ?? null);
    return () => scrollportRef(null);
  }, [scrollportRef, mode, file]);

  useEffect(() => { if (mode !== "read" && !reviewState) measureEditor.current(); }, [threads, mode, reviewState, activeId, draftSnap.draft?.range.from, draftSnap.draft?.range.to]);

  // Keep editor mode/kind in sync with UI state.
  useEffect(() => {
    if (!editor.current) return;
    editor.current.setKind(kind);
    if (mode !== "read") editor.current.setMode(mode);
    modeRef.current = mode;
  }, [mode, kind]);

  useEffect(() => {
    editor.current?.mergeDiff.setCollapse(collapse);
  }, [collapse]);

  useEffect(() => {
    pushEntries(threads);
  }, [threads, activeId, aiHandledOpen, pushEntries]);

  useEffect(() => {
    const view = editor.current?.view;
    if (view) view.dispatch({ effects: setActiveCommentEffect.of(activeId) });
    if (activeId && railPinnedRef.current) {
      const thread = threadsRef.current.find((t) => t.id === activeId);
      const range = thread?.resolvedRange;
      if (view && range && modeRef.current !== "read") {
        view.dispatch({ effects: EditorView.scrollIntoView(Math.min(range.from, view.state.doc.length), { y: "nearest" }) });
      }
    }
  }, [activeId]);

  const save = useCallback(async (): Promise<boolean> => {
    if (historyCompareRef.current) {
      showToast("历史对比模式不能直接保存，请点「应用已选恢复」或「退出对比」");
      return false;
    }
    if (reviewRef.current || reviewStateRef.current) {
      showToast("当前处于外部变更审阅中，请先点击「全部接受」或「全部放弃」后再保存");
      return false;
    }
    const path = fileRef.current;
    const view = editor.current?.view;
    if (!path || !view || busy) return false;
    const reqRev = editRevisionRef.current;
    const textToSave = getDoc();
    window.clearTimeout(dirtySyncTimer.current);
    setBusy(true);
    try {
      const res = await adapter.saveDoc(workdir, path, textToSave, { expectedHash: baselineHashRef.current });
      if (fileRef.current !== path) return true;
      setBaselineHash(res.baselineHash);
      setError(null);
      if (editRevisionRef.current === reqRev) {
        window.clearTimeout(dirtySyncTimer.current);
        if (res.updatedDocText) replaceDoc(res.updatedDocText);
        setDirty(false);
        dirtyRef.current = false;
        reanchor();
      } else {
        // User continued typing while saveDoc was in flight: preserve newer edits & re-notify Host!
        setDirty(true);
        dirtyRef.current = true;
        void adapter.watchSync({ workdir, file: path, editorDirty: true, localDraftText: getDoc() }).catch(() => {});
      }
      if (fileKind(path) === "tex") notifyTexSourceChangedRef.current();
      if (historyOpenRef.current) void loadHistoryRef.current();
      return true;
    } catch (e) {
      if (fileRef.current !== path) return false;
      if (e instanceof HttpError && (e.code === "VERSION_CONFLICT" || e.status === 409)) {
        const localText = getDoc();
        const diskContent = typeof e.details?.currentContent === "string" ? e.details.currentContent : undefined;
        const diskHash = typeof e.details?.currentHash === "string" ? e.details.currentHash : undefined;
        const revBefore409 = editRevisionRef.current;
        const snap = await reconcileSyncRef.current({ persistDirty: true });
        if (fileRef.current !== path) return false;
        if (snap) {
          if (snap.hasConflict || snap.hasExternalDiff) {
            setError(null);
            return false;
          }
          if (editRevisionRef.current === revBefore409 && snap.diskText !== localText) {
            setConflict({
              count: snap.conflictCount ?? 1,
              baselineText: snap.baselineText,
              diskText: snap.diskText,
              diskHash: snap.diskHash,
              mergedText: snap.mergedText,
            });
            setError(null);
            return false;
          }
        }
        if (diskContent !== undefined && editRevisionRef.current === revBefore409) {
          setConflict({ count: 1, baselineText: localText, diskText: diskContent, ...(diskHash ? { diskHash } : {}) });
          setError(null);
          return false;
        }
        if (editRevisionRef.current !== revBefore409) {
          setError(null);
          return false;
        }
        setError("文件在磁盘上已被外部修改，请先查看外部变更或重新加载后再保存。");
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
      return false;
    } finally {
      setBusy(false);
    }
  }, [adapter, workdir, busy, reanchor, replaceDoc, showToast, applySync]);
  saveRef.current = save;

  /** A human Accept/Reject happened in the merge view → write the decision to disk (or stage in history compare). */
  const onResolveProgress = useCallback(
    async (progress: ResolveProgress) => {
      if (progress.mode === "history") {
        setHistoryCompare((prev) => {
          if (!prev) return null;
          const picked = progress.kind === "reject" || progress.kind === "reject-all" ? prev.pickedCount + 1 : prev.pickedCount;
          return {
            ...prev,
            stagedContent: progress.content,
            pickedCount: picked,
            remaining: progress.remainingChunks,
          };
        });
        return;
      }
      const path = fileRef.current;
      if (!path) return;
      const expectedHash = session.current?.isActive ? baselineHashRef.current : reviewDiskHashRef.current;
      if (!session.current?.isActive && !expectedHash) {
        showToast("正在校验最新磁盘版本，请稍后再试");
        void reconcileSyncRef.current();
        return;
      }
      const reqRev = editRevisionRef.current;
      window.clearTimeout(dirtySyncTimer.current);
      try {
        const res = await adapter.resolveSync({
          workdir,
          file: path,
          content: progress.content,
          baselineContent: progress.baselineContent,
          remainingChunks: progress.remainingChunks,
          ...(expectedHash ? { expectedHash } : {}),
        });
        if (fileRef.current !== path) return;
        reviewDiskHashRef.current = res.hasExternalDiff ? res.diskHash : "";
        setBaselineHash(res.baselineHash);
        setError(null);
        if (editRevisionRef.current === reqRev) {
          window.clearTimeout(dirtySyncTimer.current);
          if (res.updatedDocText) replaceDoc(res.updatedDocText);
          setDirty(false);
          dirtyRef.current = false;
          reanchor();
        } else {
          setDirty(true);
          dirtyRef.current = true;
          void adapter.watchSync({ workdir, file: path, editorDirty: true, localDraftText: getDoc() }).catch(() => {});
        }
        if (progress.remainingChunks === 0 && session.current?.isActive) {
          session.current.finishExternal();
          setCmdk(CMDK_IDLE);
        }
        if (progress.remainingChunks === 0 && fileKind(path) === "tex") {
          notifyTexSourceChangedRef.current();
        }
        if (progress.remainingChunks === 0) {
          if (historyOpenRef.current) void loadHistoryRef.current();
          if (!session.current?.isActive) checkNextPendingReview(path);
        }
      } catch (e) {
        if (e instanceof HttpError && (e.code === "VERSION_CONFLICT" || e.status === 409)) {
          showToast("磁盘上已出现更新的外部修改，已为你刷新最新差异");
          void reconcileSyncRef.current();
        } else {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
    },
    [adapter, workdir, replaceDoc, reanchor],
  );
  onResolveProgressRef.current = onResolveProgress;

  // ---- Version history actions ----
  const loadHistory = useCallback(async () => {
    const path = fileRef.current;
    if (!path || !adapter.historyList) return;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const res = await adapter.historyList(workdir, path, { limit: 100 });
      if (fileRef.current === path) {
        setHistorySnapshots(res.snapshots);
        setHumanEditsSummary(res.humanEditsSinceLastAi ?? null);
      }
    } catch (e) {
      setHistoryError(e instanceof Error ? e.message : String(e));
    } finally {
      setHistoryLoading(false);
    }
  }, [adapter, workdir]);
  loadHistoryRef.current = loadHistory;

  useEffect(() => {
    if (!file || !adapter.historyList) return;
    if (historyOpen) {
      void loadHistory();
      return;
    }
    // Lazy lightweight fetch for `humanEditsSinceLastAi` only when the user opens the comment rail.
    if (railPinned && humanEditsSummary === null) {
      const target = file;
      void adapter
        .historyList(workdir, target, { limit: 1 })
        .then((res) => {
          if (fileRef.current === target) setHumanEditsSummary(res.humanEditsSinceLastAi ?? null);
        })
        .catch(() => {});
    }
  }, [historyOpen, railPinned, file, workdir, adapter, loadHistory, humanEditsSummary]);

  const copyToClipboard = useCallback(
    async (text: string, label: string) => {
      let copied = false;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          copied = true;
        }
      } catch {
        // Fall through to legacy execCommand fallback (handles restricted webviews / headless).
      }
      if (!copied) {
        try {
          const ta = document.createElement("textarea");
          ta.value = text;
          ta.setAttribute("readonly", "");
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          copied = document.execCommand("copy");
          document.body.removeChild(ta);
        } catch {
          copied = false;
        }
      }
      if (copied) showToast(`已复制${label}`);
      else setError(`无法写入剪贴板，请手动复制：${text}`);
    },
    [showToast],
  );

  const sendHistoryDiffToAi = useCallback(
    async (snap: SnapshotEntry) => {
      const path = fileRef.current;
      if (!path || !adapter.historySnapshot) return;
      setHistoryBusy(true);
      try {
        const res = await adapter.historySnapshot(workdir, path, snap.id, { diffWithCurrent: true });
        const rawDiff = (res.unifiedDiff ?? "").trim();
        if (!rawDiff) {
          showToast("该版本与当前正文完全一致，暂无差异可发送");
          return;
        }
        const MAX_DIFF_LINES = 140;
        const MAX_DIFF_CHARS = 12_000;
        const diffLines = rawDiff.split("\n");
        let snippet = rawDiff;
        let truncatedReason = "";
        if (diffLines.length > MAX_DIFF_LINES) {
          snippet = diffLines.slice(0, MAX_DIFF_LINES).join("\n");
          truncatedReason = `余下 ${diffLines.length - MAX_DIFF_LINES} 行已省略`;
        }
        if (snippet.length > MAX_DIFF_CHARS) {
          const omittedChars = rawDiff.length - MAX_DIFF_CHARS;
          snippet = snippet.slice(0, MAX_DIFF_CHARS);
          truncatedReason = truncatedReason
            ? `${truncatedReason}且超出长度上限`
            : `余下约 ${omittedChars} 字符已省略`;
        }
        if (truncatedReason) {
          snippet = `${snippet}\n...（${truncatedReason}，可调用 doc_history_read(file="${path}", snapshotId="${snap.id}", diffWithCurrent=true) 查看完整差异）`;
        }
        const prompt = [
          `以下是我相对于历史版本 \`${snap.id}\` 手动修改的差异，请理解我的改写偏好和语气，不要回退这些手改，并在后续写作/修改中与这种风格保持一致：`,
          `文档：${path}`,
          ...(workdir && !workdir.startsWith("playground:") ? [`工作目录：${workdir}`] : []),
          "",
          "```diff",
          snippet,
          "```",
        ].join("\n");
        const pointer: ComposerPointer = {
          text: prompt,
          summary: {
            label: `手改差异 · ${snap.label || snap.id}`,
            title: path,
            detail: "发送人类手改 Diff 给 AI 参考",
            body: snippet.slice(0, 160),
          },
        };
        if (onCompose) {
          onCompose(pointer);
          showToast("已将手改差异插入左侧对话");
        } else {
          await copyToClipboard(prompt, "手改差异指令");
        }
      } catch (e) {
        setHistoryError(e instanceof Error ? e.message : String(e));
      } finally {
        setHistoryBusy(false);
      }
    },
    [adapter, workdir, onCompose, showToast, copyToClipboard],
  );

  const exitHistoryCompare = useCallback(() => {
    const hc = historyCompareRef.current;
    if (!hc) return;
    historyCompareSeqRef.current += 1;
    editor.current?.mergeDiff.exit();
    replaceDoc(hc.currentContent, { preserveScroll: true });
    setDirty(false);
    dirtyRef.current = false;
    historyCompareRef.current = null;
    setHistoryCompare(null);
    setModeTracked(hc.prevMode);
    if (fileRef.current && fileKind(fileRef.current) === "tex") {
      setTexViewMode(hc.prevTexView);
    }
    reanchor();
    const path = fileRef.current;
    if (pendingSyncAfterHistoryRef.current && path) {
      pendingSyncAfterHistoryRef.current = false;
      void adapter
        .watchSync({ workdir, file: path, editorDirty: false })
        .then(applySync)
        .catch(() => {});
    }
  }, [adapter, workdir, applySync, replaceDoc, setModeTracked, reanchor]);

  const enterHistoryCompare = useCallback(
    async (snap: SnapshotEntry) => {
      const path = fileRef.current;
      const mergeCtl = editor.current?.mergeDiff;
      if (!path || !mergeCtl || !adapter.historySnapshot) return;
      if (dirtyRef.current || reviewStateRef.current || reviewRef.current || conflictRef.current || cmdkRef.current.open) {
        setError("请先保存当前编辑或完成进行中的审阅，再对比历史版本。");
        return;
      }
      const seq = ++historyCompareSeqRef.current;
      setHistoryBusy(true);
      setHistoryError(null);
      try {
        const res = await adapter.historySnapshot(workdir, path, snap.id);
        if (historyCompareSeqRef.current !== seq || fileRef.current !== path) return;
        if (dirtyRef.current || reviewStateRef.current || reviewRef.current || conflictRef.current || cmdkRef.current.open) return;
        const prevHc = historyCompareRef.current;
        const currentContent = prevHc ? prevHc.currentContent : getDoc();
        const prevMode = prevHc ? prevHc.prevMode : modeRef.current;
        const prevTexView = prevHc ? prevHc.prevTexView : texViewModeRef.current;
        if (modeRef.current === "read") setModeTracked("live");
        mergeCtl.exit();
        replaceDoc(currentContent, { preserveScroll: false });
        mergeCtl.enter(res.content, { mode: "history" });
        const nextCompare: HistoryCompareState = {
          snapshot: res.entry,
          snapshotContent: res.content,
          currentContent,
          stagedContent: currentContent,
          pickedCount: 0,
          remaining: mergeCtl.remaining,
          group: res.group,
          prevMode,
          prevTexView,
        };
        historyCompareRef.current = nextCompare;
        setHistoryCompare(nextCompare);
      } catch (e) {
        if (historyCompareSeqRef.current === seq) setHistoryError(e instanceof Error ? e.message : String(e));
      } finally {
        setHistoryBusy(false);
      }
    },
    [adapter, workdir, replaceDoc, setModeTracked],
  );

  const applyHistoryRestore = useCallback(
    async (restoreMode: "full" | "picked", restoreGroup = false) => {
      const hc = historyCompareRef.current;
      const path = fileRef.current;
      if (!hc || !path || !adapter.historyRestore) return;
      setHistoryBusy(true);
      setHistoryError(null);
      try {
        const res = await adapter.historyRestore({
          workdir,
          file: path,
          snapshotId: hc.snapshot.id,
          ...(restoreMode === "picked" ? { content: hc.stagedContent } : {}),
          expectedHash: baselineHashRef.current || undefined,
          restoreGroup,
        });
        if (fileRef.current !== path) return;
        pendingSyncAfterHistoryRef.current = false;
        editor.current?.mergeDiff.exit();
        historyCompareRef.current = null;
        setHistoryCompare(null);
        const nextDoc = res.updatedDocText ?? res.content;
        replaceDoc(nextDoc, { preserveScroll: false });
        setBaselineHash(res.baselineHash);
        setDirty(false);
        dirtyRef.current = false;
        setModeTracked(hc.prevMode);
        if (fileKind(path) === "tex") {
          setTexViewMode(hc.prevTexView);
          notifyTexSourceChangedRef.current();
        }
        reanchor();
        void loadHistory();
        const groupSuffix = res.restoredFiles.length > 1 ? `（共 ${res.restoredFiles.length} 个文件）` : "";
        showToast(
          restoreMode === "picked"
            ? "已应用逐块恢复（当前版本已自动备份）"
            : `已恢复至该历史版本${groupSuffix}（当前版本已自动备份）`,
        );
      } catch (e) {
        setHistoryError(e instanceof Error ? e.message : String(e));
      } finally {
        setHistoryBusy(false);
      }
    },
    [adapter, workdir, replaceDoc, setModeTracked, reanchor, loadHistory, showToast],
  );

  const handleCreateMilestone = useCallback(
    async (label: string, includeTexProject: boolean) => {
      const path = fileRef.current;
      if (!path || !adapter.historyCreateMilestone) return;
      setHistoryBusy(true);
      setHistoryError(null);
      try {
        const res = await adapter.historyCreateMilestone({ workdir, file: path, label, includeTexProject });
        await loadHistory();
        showToast(
          res.group && res.group.files.length > 1
            ? `已保存项目里程碑「${label}」（${res.group.files.length} 个 .tex 文件）`
            : `已保存里程碑「${label}」`,
        );
      } catch (e) {
        setHistoryError(e instanceof Error ? e.message : String(e));
      } finally {
        setHistoryBusy(false);
      }
    },
    [adapter, workdir, loadHistory, showToast],
  );

  const handleTogglePin = useCallback(
    async (snap: SnapshotEntry) => {
      const path = fileRef.current;
      if (!path || !adapter.historyUpdate) return;
      try {
        const res = await adapter.historyUpdate({ workdir, file: path, snapshotId: snap.id, pinned: !snap.pinned });
        setHistorySnapshots((prev) => prev.map((s) => (s.id === snap.id ? res.entry : s)));
        showToast(res.entry.pinned ? "已标为里程碑（永久保留）" : "已取消里程碑置顶");
      } catch (e) {
        setHistoryError(e instanceof Error ? e.message : String(e));
      }
    },
    [adapter, workdir, showToast],
  );

  const handleRenameLabel = useCallback(
    async (snap: SnapshotEntry, label: string | null) => {
      const path = fileRef.current;
      if (!path || !adapter.historyUpdate) return;
      try {
        const res = await adapter.historyUpdate({ workdir, file: path, snapshotId: snap.id, label });
        setHistorySnapshots((prev) => prev.map((s) => (s.id === snap.id ? res.entry : s)));
      } catch (e) {
        setHistoryError(e instanceof Error ? e.message : String(e));
      }
    },
    [adapter, workdir],
  );

  const handleHistoryExport = useCallback(
    async (snapshotId: string) => {
      const path = fileRef.current;
      if (!path || !adapter.historyExport) return;
      setHistoryBusy(true);
      try {
        const res = await adapter.historyExport({ workdir, file: path, snapshotId });
        showToast(`已另存副本：${res.exportedFile}`);
      } catch (e) {
        setHistoryError(e instanceof Error ? e.message : String(e));
      } finally {
        setHistoryBusy(false);
      }
    },
    [adapter, workdir, showToast],
  );

  // ---- Overflow menu file quick-actions (Reveal in Finder / Open / Copy path & link) ----
  const isMacPlatform = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  const isWinPlatform = typeof navigator !== "undefined" && /Win/i.test(navigator.platform || navigator.userAgent);
  const revealMenuLabel = isMacPlatform ? "在 Finder 中显示" : isWinPlatform ? "在资源管理器中显示" : "在文件管理器中显示";
  const revealPdfMenuLabel = isMacPlatform ? "在 Finder 中显示编译 PDF" : "在文件管理器中显示编译 PDF";

  const handleRevealFile = useCallback(
    async (action: "reveal" | "open", target: "doc" | "pdf" = "doc") => {
      const path = fileRef.current;
      if (!path || !adapter.revealFile) return;
      try {
        await adapter.revealFile({
          workdir,
          file: path,
          action,
          target,
          ...(target === "pdf" && texRootRef.current ? { rootFile: texRootRef.current } : {}),
        });
        showToast(
          action === "open"
            ? "已用系统默认应用打开"
            : target === "pdf"
              ? "已定位编译后的 PDF"
              : isMacPlatform
                ? "已在 Finder 中显示"
                : "已在文件管理器中显示",
        );
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [adapter, workdir, isMacPlatform, showToast],
  );

  /** 💬 批注: open a local draft (no request yet); floats beside the text when the rail is closed. */
  const startDraft = (anchor: TextQuoteAnchor, range: ResolvedRange, top?: number, targetFile?: string) => {
    draftTargetFileRef.current = targetFile ?? null;
    void autoArchiveRef.current("已自动归档上一轮");
    setArchiveOpen(false);
    setActiveId(null);
    setMarkPop(null);
    if (!railPinnedRef.current) {
      session.current?.dismiss();
      setCmdk(CMDK_IDLE);
      setCommentPopTop(Math.max(8, top ?? anchorTopRef.current(range.from)));
    }
    draftCtl.current?.start(anchor, range);
  };
  const cancelDraft = () => {
    draftTargetFileRef.current = null;
    draftCtl.current?.cancel();
  };
  const submitDraft = async () => {
    await draftCtl.current?.submit();
  };

  /** Upsert one thread (a NEW thread must appear, not only replace an existing id); returns success. */
  const mutate = async (fn: () => Promise<{ thread: CommentThread; updatedDocText?: string }>): Promise<boolean> => {
    try {
      const res = await fn();
      if (res.thread.file === fileRef.current) {
        const exists = threadsRef.current.some((t) => t.id === res.thread.id);
        const nextDoc = res.updatedDocText ?? getDoc();
        if (res.updatedDocText) replaceDoc(res.updatedDocText);
        applyThreads(exists ? threadsRef.current.map((t) => (t.id === res.thread.id ? res.thread : t)) : [...threadsRef.current, res.thread], nextDoc);
      }
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      throw e;
    }
  };

  const batchResolve = useCallback(
    async (threadIds: string[], status: "open" | "resolved") => {
      const path = fileRef.current;
      if (!path || threadIds.length === 0) return;
      try {
        let nextList = threadsRef.current;
        let latestDoc = getDoc();
        let touchedCurrent = false;
        for (const threadId of threadIds) {
          const tf: string = texProjectThreadsRef.current.find((t) => t.id === threadId)?.file ?? path;
          const res = await adapter.resolveComment({ workdir, file: tf, threadId, status });
          if (tf === path) {
            touchedCurrent = true;
            nextList = nextList.map((t) => (t.id === res.thread.id ? res.thread : t));
            if (res.updatedDocText !== undefined) latestDoc = res.updatedDocText;
          }
        }
        if (touchedCurrent) {
          if (latestDoc !== getDoc()) replaceDoc(latestDoc);
          applyThreads(nextList, latestDoc);
        }
        if (fileKind(path) === "tex") void refreshTexAnnotationsRef.current();
        if (status === "resolved" && activeIdRef.current && threadIds.includes(activeIdRef.current)) {
          setActiveId(null);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        throw e;
      }
    },
    [adapter, workdir, applyThreads, replaceDoc],
  );

  const autoArchivePreviousRound = useCallback(
    async (labelPrefix: string) => {
      const ids = previousRoundThreadIds(threadsRef.current, sentRoundIdsRef.current);
      if (ids.length === 0) return;
      for (const id of ids) sentRoundIdsRef.current.delete(id);
      try {
        await batchResolve(ids, "resolved");
        setAutoArchiveNotice({ ids, label: `${labelPrefix} ${ids.length} 条批注` });
      } catch {
        // batchResolve already surfaces the error banner
      }
    },
    [batchResolve],
  );
  autoArchiveRef.current = autoArchivePreviousRound;

  // ---- read-view review (candidate draft / external preview review) ----
  const [finishingReview, setFinishingReview] = useState(false);

  /**
   * Write the decisions back — once. The review (and its selections) stays on screen until the
   * write succeeded, so a conflict never loses what the human decided.
   */
  const finishReview = async (stateOverride?: ReviewState) => {
    const activeReview = stateOverride ?? reviewStateRef.current;
    if (!activeReview || !file || finishingRef.current || activeReview.units.some((u) => !activeReview.accepted.has(u.id) && !activeReview.rejected.has(u.id))) return;
    const { source, baseHash } = activeReview;
    const accepted = activeReview.units.filter((u) => activeReview.accepted.has(u.id));
    // concurrency guard: the text the review was built from must still be what we hold
    const current = getDoc();
    const base = source === "external" ? activeReview.candidate : activeReview.original;
    if (current !== base) {
      setError("正文在审阅期间发生了变化，请重新打开文档后再审阅。");
      return;
    }
    const finalText = applyReview(activeReview.original, activeReview.candidate, activeReview.units, activeReview.accepted);
    if (activeReview.localDraft) {
      replaceDoc(finalText);
      setDirty(true);
      dirtyRef.current = true;
      setReviewState(null);
      reanchor();
      return;
    }
    finishingRef.current = true;
    setFinishingReview(true);
    try {
      if (source === "external") {
        // The file already changed on disk. EVERY decision — including accepting everything —
        // is written back in one call so the approved baseline moves on immediately.
        const res = await adapter.resolveSync({ workdir, file, content: finalText, baselineContent: finalText, remainingChunks: 0, expectedHash: baseHash });
        replaceDoc(res.updatedDocText ?? finalText);
        setBaselineHash(res.baselineHash);
      } else {
        // hunk by hunk onto the base the candidate was produced from; a stale base (409) is refused
        const res = await adapter.applyRevision({
          workdir,
          file,
          baseHash,
          edits: accepted.map((u) => ({ from: u.origFrom, to: u.origTo, insert: activeReview.candidate.slice(u.candFrom, u.candTo) })),
        });
        replaceDoc(res.content ?? finalText);
        setBaselineHash(res.baselineHash);
      }
      setReviewState(null);
      setDirty(false);
      dirtyRef.current = false;
      reanchor();
      if (historyOpenRef.current) void loadHistoryRef.current();
      if (source === "external") {
        void autoArchiveRef.current("审阅完成，已自动归档");
        checkNextPendingReview(file);
      }
    } catch (e) {
      // keep the review and its selections; the human can retry or re-open the document
      setError(`${source === "external" ? "写回决定失败" : "保存修改失败"}${e instanceof Error ? `：${e.message}` : ""}`);
    } finally {
      finishingRef.current = false;
      setFinishingReview(false);
    }
  };

  const decide = (unit: ReviewUnit, kind: "accepted" | "rejected") => {
    const cur = reviewStateRef.current;
    if (!cur) return;
    const next: ReviewState = { ...cur, accepted: new Set(cur.accepted), rejected: new Set(cur.rejected) };
    next.accepted.delete(unit.id);
    next.rejected.delete(unit.id);
    next[kind].add(unit.id);
    setReviewState(next);
    if (next.units.every((u) => next.accepted.has(u.id) || next.rejected.has(u.id))) {
      void finishReview(next);
    }
  };

  const decideAll = (kind: "accepted" | "rejected") => {
    const cur = reviewStateRef.current;
    if (!cur) return;
    const next: ReviewState = { ...cur, accepted: new Set(cur.accepted), rejected: new Set(cur.rejected) };
    for (const u of cur.units) {
      if (!next.accepted.has(u.id) && !next.rejected.has(u.id)) {
        next[kind].add(u.id);
      }
    }
    setReviewState(next);
    void finishReview(next);
  };
  const markedText = useMemo(() => reviewState ? reviewMarkdown(reviewState.original, reviewState.units, reviewState.accepted, reviewState.rejected) : null, [reviewState]);
  const displayedMarks = markedText === null ? marks : undefined;

  const displayedThreads = useMemo(() => {
    const visible = visibleEditorThreads(threads, { activeId, showAiHandled: aiHandledOpen });
    return markedText === null ? visible : withRanges(visible, markedText);
  }, [threads, activeId, aiHandledOpen, markedText]);
  const pendingUnits = reviewState ? reviewState.units.filter((u) => !reviewState.accepted.has(u.id) && !reviewState.rejected.has(u.id)) : [];
  const [reviewIndex, setReviewIndex] = useState(0);
  // navigation follows the pending list; when the current one is decided, move to the next
  const focusId = pendingUnits[Math.min(reviewIndex, pendingUnits.length - 1)]?.id ?? null;

  const switchStorage = async (target: StorageMode) => {
    const path = fileRef.current;
    if (!path) return;
    try {
      const res = await adapter.setStorageMode(workdir, path, target);
      setStorage(res.storageMode);
      const nextDoc = res.updatedDocText ?? getDoc();
      if (res.updatedDocText) replaceDoc(res.updatedDocText);
      applyThreads(res.threads, nextDoc);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  /** Start a Cmd+K run for the open selection. */
  const submitCmdK = () => {
    const c = cmdkRef.current;
    const text = (cmdkInstructionRef.current || c.instruction).trim();
    if (!c.open || !file || !text) return;
    if (c.instruction !== text) setCmdk((prev) => ({ ...prev, instruction: text }));
    candidateStart.current = { dirty: dirtyRef.current, baseHash: baselineHashRef.current };
    // an explicitly chosen model is sent exactly as chosen (ask and edit share it); otherwise the host decides
    const chosen = inlineModelRef.current;
    void session.current?.start({
      mode: c.mode,
      instruction: text,
      from: c.from,
      to: c.to,
      file,
      workdir,
      fileKind: kind,
      ...(chosen ? { provider: chosen.provider, model: chosen.model } : {}),
    });
  };

  // ---- model picker: list loaded when the panel opens; the choice is remembered across sessions ----
  const [inlineModels, setInlineModels] = useState<InlineModelsResult | null>(null);
  const [inlineModelsLoading, setInlineModelsLoading] = useState(false);
  const [inlineModelsError, setInlineModelsError] = useState<string | null>(null);
  const loadInlineModels = useCallback(async () => {
    setInlineModelsLoading(true);
    setInlineModelsError(null);
    try {
      const result = await adapter.listInlineModels();
      setInlineModels(result);
      if (result.unavailable?.length) setInlineModelsError(`部分模型列表暂时不可用：${result.unavailable.join("、")}`);
    } catch (e) {
      setInlineModelsError(e instanceof Error ? e.message : String(e));
    } finally {
      setInlineModelsLoading(false);
    }
  }, [adapter]);
  useEffect(() => {
    if (cmdk.open) void loadInlineModels();
  }, [cmdk.open, loadInlineModels]);

  /** Ask → insert the answer right at an empty insertion point or below the selection's last line. */
  const insertAnswerBelow = (text: string) => {
    const view = editor.current?.view;
    const c = cmdkRef.current;
    if (!view) return;
    const line = view.state.doc.lineAt(Math.min(Math.max(c.from, c.to - 1), view.state.doc.length));
    const isBlankInsert = c.from === c.to && line.text.trim().length === 0;
    const insertAt = isBlankInsert ? c.from : line.to;
    const insertText = isBlankInsert ? `${text.trim()}` : `\n\n${text.trim()}\n`;
    suppressDirty.current = true;
    view.dispatch({
      changes: { from: insertAt, insert: insertText },
      annotations: Transaction.userEvent.of("input.cmdk"),
      selection: { anchor: insertAt + (isBlankInsert ? insertText.length : 2) },
    });
    suppressDirty.current = false;
    editRevisionRef.current += 1;
    setDirty(true);
    dirtyRef.current = true;
    setCmdk(CMDK_IDLE);
    reanchor();
  };

  /** Ask → store the answer as a comment thread anchored to the selection. */
  const saveAnswerAsComment = async (text: string) => {
    const view = editor.current?.view;
    const c = cmdkRef.current;
    if (!view || !file) return;
    const { anchor } = buildAnchor(view.state.doc.toString(), c.from, c.to);
    // close the panel only when the thread really exists; on failure the answer stays available
    if (await mutate(() => adapter.addComment({ workdir, file, scope: "selection", anchor, body: `**Ask 回答**\n\n${text.trim()}`, author, role: "agent" })).catch(() => false)) setCmdk(CMDK_IDLE);
  };

  const merge = editor.current?.mergeDiff;
  const effectiveThreads = showTexPdf && texProjectThreads.length > 0 ? texProjectThreads : threads;
  const effectiveMarks = showTexPdf && texProjectMarks.length > 0 ? texProjectMarks : marks;
  const activeThread = effectiveThreads.find((t) => t.id === activeId);
  const threadFileOf = (threadId: string): string => effectiveThreads.find((t) => t.id === threadId)?.file ?? file ?? "";
  reviewStateRef.current = reviewState;

  // ---- LaTeX project discovery, incremental compile, SyncTeX & PDF-native interactions ----
  const refreshTexAnnotations = useCallback(async (rootOverride?: string) => {
    const current = fileRef.current;
    const rootSnap = rootOverride ?? (texRootRef.current || "");
    if (!current || fileKind(current) !== "tex" || !adapter.texProjectAnnotations) return;
    try {
      const res = await adapter.texProjectAnnotations(workdir, current, rootSnap || undefined);
      if (fileRef.current !== current || (rootSnap && texRootRef.current && texRootRef.current !== rootSnap)) return;
      setTexProjectThreads(res.threads);
      setTexProjectMarks(res.marks);
    } catch {
      // keep existing current-file threads
    }
  }, [adapter, workdir]);
  refreshTexAnnotationsRef.current = () => refreshTexAnnotations();

  const runTexCompile = useCallback(
    async (opts?: { rootOverride?: string; engineOverride?: TexEngineChoice }) => {
      const current = fileRef.current;
      if (!current || fileKind(current) !== "tex" || !adapter.texCompile) return;
      // Auto-save unsaved edits before compiling so ⌘B / 「编译」 never compiles stale disk text!
      if (dirtyRef.current) {
        const saved = await saveRef.current();
        if (!saved || fileRef.current !== current) return;
      }
      const seq = ++texCompileSeqRef.current;
      const buildId = `tex-${Date.now().toString(36)}-${seq}`;
      activeTexBuildIdRef.current = buildId;
      const startEditRev = editRevisionRef.current;
      const startRoot = opts?.rootOverride ?? (texRootRef.current || current);
      const startEngine = opts?.engineOverride ?? texEngineRef.current;
      setTexCompiling(true);
      try {
        const res = await adapter.texCompile({
          workdir,
          file: current,
          rootFile: opts?.rootOverride ?? (texRootRef.current || undefined),
          engine: startEngine,
          buildId,
        });
        if (texCompileSeqRef.current !== seq || fileRef.current !== current || res.cancelled) return;
        setTexCompileResult(res);
        if (res.rootFile) {
          texRootRef.current = res.rootFile;
          setTexRoot(res.rootFile);
        }
        if (res.pdfVersion) setTexPdfVersion(res.pdfVersion);
        const matchesLatest =
          editRevisionRef.current === startEditRev &&
          (texRootRef.current || current) === (res.rootFile || startRoot) &&
          texEngineRef.current === startEngine;
        if (res.toolchain === "existing-pdf") {
          showToast("本机未安装 LaTeX 编译器，当前仅展示已有 PDF");
        } else if (res.compiled) {
          if (matchesLatest) setTexPdfStale(false);
          setSourceErrorsOpen(false);
          if (!showTexPdfRef.current) {
            showToast(
              matchesLatest
                ? `PDF 后台编译完成（${(res.durationMs / 1000).toFixed(1)}s），切到 PDF 视图可查看`
                : "已生成上一版 PDF（源码期间有新改动）",
            );
          }
        } else if (res.errors.length > 0) {
          if (!showTexPdfRef.current) {
            setSourceErrorsOpen(true);
            showToast(`LaTeX 编译失败（${res.errors.length} 个错误），可在下方错误栏直接定位`);
          }
        }
      } catch (e) {
        if (texCompileSeqRef.current !== seq || fileRef.current !== current) return;
        const msg = e instanceof Error ? e.message : String(e);
        setTexCompileResult({
          compiled: false,
          rootFile: texRootRef.current || current,
          engine: texEngineRef.current,
          toolchain: "none",
          pdfVersion: texPdfVersionRef.current,
          hasPdf: !!texPdfVersionRef.current,
          durationMs: 0,
          errors: [{ severity: "error", message: msg }],
          warnings: [],
          logTail: "",
          synctexReady: false,
        });
        if (!showTexPdfRef.current) {
          setSourceErrorsOpen(true);
          showToast(`编译请求失败：${msg}`);
        }
      } finally {
        if (activeTexBuildIdRef.current === buildId) activeTexBuildIdRef.current = null;
        if (texCompileSeqRef.current === seq) setTexCompiling(false);
      }
    },
    [adapter, workdir, showToast],
  );

  const cancelTexCompile = useCallback(async () => {
    window.clearTimeout(texRecompileTimerRef.current);
    texCompileSeqRef.current += 1;
    const bid = activeTexBuildIdRef.current;
    activeTexBuildIdRef.current = null;
    setTexCompiling(false);
    const current = fileRef.current;
    if (current && fileKind(current) === "tex" && adapter.texCancel) {
      try {
        const res = await adapter.texCancel({
          workdir,
          file: current,
          rootFile: texRootRef.current || undefined,
          ...(bid ? { buildId: bid } : {}),
        });
        showToast(res.cancelled === false ? "当前编译任务已结束" : "已取消后台编译");
        return;
      } catch {
        showToast("取消编译请求失败，任务可能仍在后台收尾");
        return;
      }
    }
    showToast("已取消后台编译");
  }, [adapter, workdir, showToast]);

  const scheduleTexCompile = useCallback(
    (opts?: { rootOverride?: string; engineOverride?: TexEngineChoice; immediate?: boolean }) => {
      window.clearTimeout(texRecompileTimerRef.current);
      if (opts?.immediate) {
        void runTexCompile(opts);
        return;
      }
      texRecompileTimerRef.current = window.setTimeout(() => {
        void runTexCompile(opts);
      }, 400);
    },
    [runTexCompile],
  );
  scheduleTexCompileRef.current = scheduleTexCompile;

  // Source changed: mark PDF stale; only auto-compile when user explicitly enabled `auto` AND is viewing PDF/split.
  const notifyTexSourceChanged = useCallback(() => {
    setTexPdfStale(true);
    if (texCompileModeRef.current === "auto" && showTexPdfRef.current) {
      scheduleTexCompile();
    }
  }, [scheduleTexCompile]);
  notifyTexSourceChangedRef.current = notifyTexSourceChanged;

  // Discover LaTeX project when opening a `.tex` file (instant metadata-only scan; strictly isolates state across papers)
  useEffect(() => {
    window.clearTimeout(texRecompileTimerRef.current);
    if (!file || fileKind(file) !== "tex" || !adapter.texProject) {
      texProjectPendingRef.current = null;
      texProjectRef.current = null;
      texRootRef.current = "";
      setTexProject(null);
      setTexRoot("");
      setTexCompileResult(null);
      setSourceErrorsOpen(false);
      setTexPdfVersion(null);
      setTexPdfStale(false);
      setTexProjectThreads([]);
      setTexProjectMarks([]);
      setThreadPdfBoxes(new Map());
      setMarkPdfBoxes(new Map());
      return;
    }
    // Switching to a different LaTeX paper immediately invalidates previous paper's PDF/marks/threads/errors!
    const sameProject = Boolean(texProjectRef.current?.projectFiles.includes(file));
    if (!sameProject) {
      texCompileSeqRef.current += 1;
      activeTexBuildIdRef.current = null;
      setTexCompiling(false);
      texProjectRef.current = null;
      texRootRef.current = "";
      setTexProject(null);
      setTexRoot("");
      setTexCompileResult(null);
      setSourceErrorsOpen(false);
      setTexPdfVersion(null);
      setTexPdfStale(false);
      setTexProjectThreads([]);
      setTexProjectMarks([]);
      setThreadPdfBoxes(new Map());
      setMarkPdfBoxes(new Map());
    }
    let alive = true;
    let probePromise: Promise<TexProjectInfo | null> | null = null;
    probePromise = (async () => {
      try {
        const proj = await adapter.texProject!(workdir, file);
        if (!alive || fileRef.current !== file) return null;
        const switchedRoot = Boolean(texRootRef.current && texRootRef.current !== proj.rootFile);
        texProjectRef.current = proj;
        texRootRef.current = proj.rootFile;
        setTexProject(proj);
        setTexRoot(proj.rootFile);
        if (!sameProject || switchedRoot) {
          setTexPdfVersion(proj.pdfVersion ?? null);
          setTexCompileResult(null);
          setSourceErrorsOpen(false);
          setTexPdfStale(false);
          setTexProjectThreads([]);
          setTexProjectMarks([]);
          setThreadPdfBoxes(new Map());
          setMarkPdfBoxes(new Map());
        } else if (proj.pdfVersion) {
          setTexPdfVersion(proj.pdfVersion);
        }
        void refreshTexAnnotations(proj.rootFile);
        return proj;
      } catch {
        // leave source mode usable even if project inspection fails
        return null;
      } finally {
        if (probePromise && texProjectPendingRef.current?.promise === probePromise) {
          texProjectPendingRef.current = null;
        }
      }
    })();
    texProjectPendingRef.current = { file, promise: probePromise };
    void probePromise;
    return () => {
      alive = false;
      window.clearTimeout(texRecompileTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adapter, workdir, file]);

  // Batch forward-SyncTeX all project threads & marks whenever PDF refreshes or annotations change
  const [texPageSizesVersion, setTexPageSizesVersion] = useState(0);
  useEffect(() => {
    if (!paneVisible || !showTexPdf || !file || !texPdfVersion || !adapter.texForwardSync) return;
    const threadList = effectiveThreads.filter((t) => t.scope === "selection");
    const markList = effectiveMarks;
    const targets: Array<{ file: string; startLine: number; endLine?: number }> = [];
    const metaKeys: Array<{ kind: "thread" | "mark"; id: string }> = [];
    for (const t of threadList) {
      const start = t.resolvedRange?.startLine ?? t.anchor?.hintStartLine;
      const end = t.resolvedRange?.endLine ?? t.anchor?.hintEndLine;
      if (start) {
        targets.push({ file: t.file, startLine: start, ...(end ? { endLine: end } : {}) });
        metaKeys.push({ kind: "thread", id: t.id });
      }
    }
    for (const m of markList) {
      const start = m.resolvedRange?.startLine ?? m.anchor.hintStartLine;
      const end = m.resolvedRange?.endLine ?? m.anchor.hintEndLine;
      if (start) {
        targets.push({ file: m.file, startLine: start, ...(end ? { endLine: end } : {}) });
        metaKeys.push({ kind: "mark", id: m.id });
      }
    }
    if (targets.length === 0) {
      setThreadPdfBoxes(new Map());
      setMarkPdfBoxes(new Map());
      return;
    }
    let alive = true;
    void adapter
      .texForwardSync({
        workdir,
        file,
        rootFile: texRoot || undefined,
        targets,
        ...(Object.keys(texPageSizesRef.current).length > 0 ? { pageSizes: texPageSizesRef.current } : {}),
      })
      .then((res) => {
        if (!alive || !res.synctexReady) return;
        const tMap = new Map<string, TexForwardSyncHit[]>();
        const mMap = new Map<string, TexForwardSyncHit[]>();
        for (let i = 0; i < metaKeys.length; i++) {
          const item = metaKeys[i]!;
          const hits = res.hits[i] ?? [];
          if (hits.length === 0) continue;
          if (item.kind === "thread") tMap.set(item.id, hits);
          else mMap.set(item.id, hits);
        }
        setThreadPdfBoxes(tMap);
        setMarkPdfBoxes(mMap);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [paneVisible, showTexPdf, file, texRoot, texPdfVersion, effectiveThreads, effectiveMarks, adapter, workdir, texPageSizesVersion]);

  const jumpToSourceLine = useCallback(
    (targetFile: string, line: number, openCmdK?: { from: number; to: number; mode: CmdKMode }) => {
      if (effectiveTexView === "pdf") {
        setTexViewMode(canTexSplit ? "split" : "source");
      }
      if (targetFile && targetFile !== fileRef.current) {
        pendingJumpLineRef.current = { file: targetFile, line, ...(openCmdK ? { openCmdK } : {}) };
        void openFile(targetFile);
        return;
      }
      const view = editor.current?.view;
      if (!view) return;
      const lineNo = Math.max(1, Math.min(view.state.doc.lines, line));
      const ln = view.state.doc.line(lineNo);
      if (openCmdK) {
        const from = Math.max(0, Math.min(view.state.doc.length, openCmdK.from));
        const to = Math.max(from, Math.min(view.state.doc.length, openCmdK.to));
        view.dispatch({ selection: { anchor: from, head: to }, effects: EditorView.scrollIntoView(from, { y: "center" }) });
        setCmdk({ ...CMDK_IDLE, sessionId: ++cmdkSessionIdRef.current, open: true, from, to, mode: openCmdK.mode, top: Math.max(8, anchorTopRef.current(from)) });
      } else {
        view.dispatch({ selection: { anchor: ln.from }, effects: EditorView.scrollIntoView(ln.from, { y: "center" }) });
        view.focus();
      }
    },
    [effectiveTexView, canTexSplit, openFile],
  );

  const jumpSourceToPdf = useCallback(async () => {
    const current = fileRef.current;
    const view = editor.current?.view;
    if (!current || fileKind(current) !== "tex" || !view || !adapter.texForwardSync) return;
    const head = view.state.selection.main.head;
    const line = view.state.doc.lineAt(head).number;
    if (effectiveTexView === "source") setTexViewMode(canTexSplit ? "split" : "pdf");
    try {
      const res = await adapter.texForwardSync({
        workdir,
        file: current,
        rootFile: texRootRef.current || undefined,
        targets: [{ file: current, startLine: line, endLine: line }],
        ...(Object.keys(texPageSizesRef.current).length > 0 ? { pageSizes: texPageSizesRef.current } : {}),
      });
      const hit = res.hits[0]?.[0];
      if (hit && hit.rects.length > 0) {
        setTexFlash({ page: hit.page, rects: hit.rects, seq: Date.now() });
      }
    } catch {
      // ignore if synctex not ready yet
    }
  }, [adapter, workdir, effectiveTexView, canTexSplit]);

  // Shortcuts in LaTeX mode: `⌘⇧J` SyncTeX jump to PDF, `⌘B` non-blocking background compile
  useEffect(() => {
    if (kind !== "tex" || !texSupported) return;
    const onKey = (e: KeyboardEvent) => {
      if (!paneVisibleRef.current) return;
      if (CommentDraftController.isComposing(e)) return;
      const target = e.target as HTMLElement | null;
      const inAuxiliaryInput =
        CommentDraftController.isTextInputTarget(target) && !target?.closest?.(".cm-content");
      if (inAuxiliaryInput) return;
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "j") {
        e.preventDefault();
        void jumpSourceToPdf();
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        scheduleTexCompile({ immediate: true });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [kind, texSupported, jumpSourceToPdf, scheduleTexCompile]);

  const texLoadedPdfRef = useRef<PdfLoadedIdentity | null>(null);

  const isStalePdfInteraction = useCallback(
    (
      startFile: string,
      startOpenSeq: number,
      expectedRoot: string,
      expectedVersion: string | null,
      expectedDocGen: number | undefined,
    ): boolean => {
      if (fileRef.current !== startFile || openSeqRef.current !== startOpenSeq) return true;
      const activeRoot = texRootRef.current || startFile;
      if (expectedRoot && activeRoot !== expectedRoot) return true;
      if (expectedVersion !== null && (texPdfVersionRef.current || null) !== expectedVersion) return true;
      if (expectedDocGen !== undefined && texLoadedPdfRef.current && texLoadedPdfRef.current.docGen !== expectedDocGen) {
        return true;
      }
      return false;
    },
    [],
  );

  const handlePdfJumpToSource = useCallback(
    async (
      page: number,
      x: number,
      y: number,
      pageSize: { width: number; height: number },
      identity?: PdfLoadedIdentity,
    ) => {
      const current = fileRef.current;
      if (!current || !adapter.texInverseSync) return;
      const startOpenSeq = openSeqRef.current;
      const expectedRoot = identity?.rootFile ?? (texRootRef.current || current);
      const expectedVersion = identity ? identity.pdfVersion : (texPdfVersionRef.current || null);
      const expectedDocGen = identity?.docGen;
      if (isStalePdfInteraction(current, startOpenSeq, expectedRoot, expectedVersion, expectedDocGen)) return;
      try {
        const res = await adapter.texInverseSync({
          workdir,
          file: current,
          rootFile: expectedRoot || undefined,
          page,
          x,
          y,
          kind: "jump",
          pageSize,
        });
        if (isStalePdfInteraction(current, startOpenSeq, expectedRoot, expectedVersion, expectedDocGen)) return;
        if (res.hit) jumpToSourceLine(res.hit.file, res.hit.line);
      } catch {
        // ignore
      }
    },
    [adapter, workdir, jumpToSourceLine, isStalePdfInteraction],
  );

  const handlePdfTextAction = useCallback(
    async (action: "comment" | "mark" | "edit" | "ask", payload: PdfSelectionPayload) => {
      const current = fileRef.current;
      if (!current || !adapter.texInverseSync) return;
      const startOpenSeq = openSeqRef.current;
      const expectedRoot = payload.rootFile ?? (texRootRef.current || current);
      const expectedVersion = payload.pdfVersion !== undefined ? payload.pdfVersion : (texPdfVersionRef.current || null);
      const expectedDocGen = payload.docGen;
      if (isStalePdfInteraction(current, startOpenSeq, expectedRoot, expectedVersion, expectedDocGen)) return;
      try {
        const res = await adapter.texInverseSync({
          workdir,
          file: current,
          rootFile: expectedRoot || undefined,
          page: payload.page,
          x: payload.x,
          y: payload.y,
          rects: payload.rects,
          selectedText: payload.selectedText,
          kind: "text",
          pageSize: payload.pageSize,
        });
        // Drop stale SyncTeX results if user switched files, changed rootFile, or recompiled in flight.
        if (isStalePdfInteraction(current, startOpenSeq, expectedRoot, expectedVersion, expectedDocGen)) return;
        const hit = res.hit;
        const targetFile = hit?.file ?? current;
        const currentPdfVersion = expectedVersion || texPdfVersionRef.current || undefined;
        const baseAnchor: TextQuoteAnchor = hit?.anchor ?? {
          exact: payload.selectedText,
          prefix: "",
          suffix: "",
          hintStartLine: hit?.line ?? 1,
          hintEndLine: hit?.line ?? 1,
          pdfHint: { page: payload.page, rects: payload.rects, kind: "text" },
        };
        const anchor: TextQuoteAnchor = baseAnchor.pdfHint
          ? {
              ...baseAnchor,
              pdfHint: {
                ...baseAnchor.pdfHint,
                ...(currentPdfVersion ? { pdfVersion: currentPdfVersion } : {}),
              },
            }
          : baseAnchor;
        const range: ResolvedRange = {
          from: anchor.hintStartOffset ?? 0,
          to: (anchor.hintStartOffset ?? 0) + anchor.exact.length,
          startLine: hit?.startLine ?? hit?.line ?? 1,
          endLine: hit?.endLine ?? hit?.line ?? 1,
        };
        if (action === "comment") {
          startDraft(anchor, range, payload.panelTop, targetFile);
        } else if (action === "mark") {
          setCmdk(CMDK_IDLE);
          setMarkPop({ target: { anchor, range }, top: Math.max(8, payload.panelTop), targetFile });
        } else {
          if (!hit?.anchor || typeof hit.anchor.hintStartOffset !== "number") {
            setError("未能通过 SyncTeX 精确定位到对应 TeX 源码，请切换到源码视图手动选中后再使用 Cmd+K。");
            return;
          }
          jumpToSourceLine(targetFile, range.startLine, { from: range.from, to: range.to, mode: action });
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [adapter, workdir, jumpToSourceLine, isStalePdfInteraction],
  );

  const handlePdfRegionComment = useCallback(
    async (payload: PdfRegionPayload) => {
      const current = fileRef.current;
      if (!current || !adapter.texInverseSync) return;
      const startOpenSeq = openSeqRef.current;
      const expectedRoot = payload.rootFile ?? (texRootRef.current || current);
      const expectedVersion = payload.pdfVersion !== undefined ? payload.pdfVersion : (texPdfVersionRef.current || null);
      const expectedDocGen = payload.docGen;
      if (isStalePdfInteraction(current, startOpenSeq, expectedRoot, expectedVersion, expectedDocGen)) return;
      try {
        const res = await adapter.texInverseSync({
          workdir,
          file: current,
          rootFile: expectedRoot || undefined,
          page: payload.page,
          x: payload.rect.x + payload.rect.w / 2,
          y: payload.rect.y + payload.rect.h / 2,
          rect: payload.rect,
          kind: "region",
          pageSize: payload.pageSize,
        });
        if (isStalePdfInteraction(current, startOpenSeq, expectedRoot, expectedVersion, expectedDocGen)) return;
        const hit = res.hit;
        const targetFile = hit?.file ?? current;
        const currentPdfVersion = expectedVersion || texPdfVersionRef.current || undefined;
        const baseAnchor: TextQuoteAnchor = hit?.anchor ?? {
          exact: `[PDF P${payload.page} 区域批注]`,
          prefix: "",
          suffix: "",
          hintStartLine: hit?.line ?? 1,
          hintEndLine: hit?.line ?? 1,
          pdfHint: { page: payload.page, rects: [payload.rect], kind: "region" },
        };
        const anchor: TextQuoteAnchor = baseAnchor.pdfHint
          ? {
              ...baseAnchor,
              pdfHint: {
                ...baseAnchor.pdfHint,
                ...(currentPdfVersion ? { pdfVersion: currentPdfVersion } : {}),
              },
            }
          : baseAnchor;
        const range: ResolvedRange = {
          from: anchor.hintStartOffset ?? 0,
          to: (anchor.hintStartOffset ?? 0) + anchor.exact.length,
          startLine: hit?.startLine ?? hit?.line ?? 1,
          endLine: hit?.endLine ?? hit?.line ?? 1,
        };
        startDraft(anchor, range, payload.panelTop, targetFile);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [adapter, workdir, isStalePdfInteraction],
  );

  const handleAskAiFixErrors = useCallback(
    (errors: TexDiagnostic[]) => {
      if (!onCompose || errors.length === 0) return;
      const summary = errors
        .slice(0, 6)
        .map((e) => `- ${e.file ?? texRootRef.current ?? fileRef.current ?? "main.tex"}${e.line ? `:${e.line}` : ""}: ${e.message}`)
        .join("\n");
      const rootName = texRootRef.current || fileRef.current || "main.tex";
      const text = `LaTeX 编译报错，请帮我检查并修复以下错误：\n${summary}`;
      onCompose({
        text,
        summary: {
          label: "LaTeX 编译错误",
          title: rootName,
          detail: `${errors.length} 处错误`,
          body: errors[0]?.message ?? "",
        },
      });
    },
    [onCompose],
  );

  const activeMarkKinds = useMemo(
    () => MARK_KINDS.filter((k) => visibleMarkKinds[k]),
    [visibleMarkKinds],
  );
  const allMarksVisible = activeMarkKinds.length === MARK_KINDS.length;

  // highlighter marks: follow the per-kind visibility switches and the open card
  useEffect(() => {
    editor.current?.view.dispatch({ effects: setMarksVisibleKindsEffect.of(activeMarkKinds) });
  }, [activeMarkKinds, adapter, workdir]);
  useEffect(() => {
    editor.current?.view.dispatch({ effects: setActiveMarkEffect.of(markPop?.markId ?? null) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markPop?.markId]);
  useEffect(() => {
    if (!markPop) return;
    const onKey = (event: KeyboardEvent) => {
      if (!paneVisibleRef.current) return;
      if (event.defaultPrevented || CommentDraftController.isComposing(event)) return;
      if (CommentDraftController.isCancelShortcut(event)) {
        event.preventDefault();
        setMarkPop(null);
        return;
      }
      if (event.key === "Escape") {
        // Never dismiss while typing inside the mark reason input (Esc belongs to IME).
        if (CommentDraftController.isTextInputTarget(event.target)) return;
        setMarkPop(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [markPop]);

  const markCounts = useMemo(() => {
    const counts: Record<MarkKind, number> = { keep: 0, like: 0, note: 0, ai_tone: 0, rewrite: 0 };
    let orphaned = 0;
    for (const mark of effectiveMarks) {
      if (mark.orphaned || (!showTexPdf && (!mark.resolvedRange || mark.resolvedRange.to <= mark.resolvedRange.from))) orphaned += 1;
      else counts[mark.kind] += 1;
    }
    const actionableTotal = counts.ai_tone + counts.rewrite;
    return { counts, orphaned, actionableTotal };
  }, [effectiveMarks, showTexPdf]);
  const editingMark = markPop?.markId ? effectiveMarks.find((m) => m.id === markPop.markId) ?? null : null;

  const markCard = markPop && file && (editingMark || markPop.target) ? (
    <MarkCard
      key={markPop.markId ?? "new"}
      top={markPop.top}
      kind={editingMark?.kind ?? "like"}
      note={editingMark?.note ?? ""}
      excerpt={editingMark?.anchor.exact ?? markPop.target?.anchor.exact ?? ""}
      existing={!!editingMark}
      originalQuote={editingMark?.originalQuote}
      pending={!!editingMark?.orphaned}
      candidate={markPop.target?.anchor.exact ?? editingMark?.candidate?.quote}
      onReselect={editingMark?.orphaned ? () => {
        setMarkPop(null);
        setMarkError(null);
        setRelinkId(editingMark.id);
      } : undefined}
      onConfirmLocation={editingMark?.orphaned && (markPop.target || editingMark.candidate) ? (kind, note) => {
        const candidate = editingMark.candidate;
        const doc = getDoc();
        const anchor = markPop.target?.anchor ?? (candidate && doc.slice(candidate.range.from, candidate.range.to) === candidate.quote
          ? buildAnchor(doc, candidate.range.from, candidate.range.to).anchor : undefined);
        if (!anchor) { setMarkError("候选文字已变化，请重新选择。"); return; }
        void markActionsRef.current.update(editingMark.id, { kind, note: note || null, anchor });
      } : undefined}
      busy={markBusy}
      error={markError}
      onClose={() => { setMarkPop(null); setMarkError(null); setRelinkId(null); }}
      onSave={(kind, note) => {
        if (editingMark) void markActionsRef.current.update(editingMark.id, { kind, note: note || null });
        else if (markPop.target) void markActionsRef.current.save({ target: markPop.target, kind, note: note || undefined, targetFile: markPop.targetFile });
      }}
      onRemove={editingMark ? () => void markActionsRef.current.remove(editingMark.id) : undefined}
    />
  ) : null;

  const MARK_SHORTCUTS: Record<MarkKind, string> = {
    keep: "⌘⇧1",
    like: "⌘⇧2",
    note: "⌘⇧3",
    ai_tone: "⌘⇧4",
    rewrite: "⌘⇧5",
  };
  const sendActionableMarksToAi = () => {
    const path = fileRef.current;
    if (!path || markCounts.actionableTotal === 0) return;
    const pointer = buildPointer({
      workdir,
      file: path,
      threads: [],
      marks: effectiveMarks,
      intent: "discuss",
      revision: baselineHash,
      humanEdits: humanEditsSummary,
    });
    if (onCompose) onCompose(pointer);
    else void copyToClipboard(pointer.text, "待改标记指令");
    if (railOverlay) setRailPinned(false);
    void ensureWatchedOnSendToAi(path);
  };

  const clearActionableMarks = async () => {
    const path = fileRef.current;
    if (!path || markBusy) return;
    // Match exact non-orphaned scope shown in `markCounts.actionableTotal` and restrict to current file/project
    const allowedFiles = new Set<string>([path, ...(texProjectRef.current?.projectFiles ?? [])]);
    const actionable = effectiveMarks.filter(
      (m) =>
        !m.orphaned &&
        (ACTIONABLE_MARK_KINDS as readonly string[]).includes(m.kind) &&
        allowedFiles.has(m.file || path),
    );
    if (actionable.length === 0) return;
    setMarkBusy(true);
    setMarkError(null);
    let deletedCount = 0;
    try {
      let latestCurrentMarks: Mark[] | null = null;
      for (const m of actionable) {
        const tf = m.file || path;
        const res = await adapter.removeMark({ workdir, file: tf, id: m.id });
        deletedCount += 1;
        if (tf === fileRef.current) latestCurrentMarks = res.marks;
      }
      if (latestCurrentMarks !== null) applyMarks(latestCurrentMarks, getDoc());
      if (fileRef.current && fileKind(fileRef.current) === "tex") void refreshTexAnnotationsRef.current();
      setMarkPop(null);
      showToast(`已清空 ${deletedCount} 条待改标记`);
    } catch (e) {
      if (deletedCount > 0 && fileRef.current && fileKind(fileRef.current) === "tex") {
        void refreshTexAnnotationsRef.current();
      }
      setError(
        deletedCount > 0
          ? `已清空 ${deletedCount}/${actionable.length} 条，中途出错：${e instanceof Error ? e.message : String(e)}`
          : e instanceof Error
            ? e.message
            : String(e),
      );
    } finally {
      setMarkBusy(false);
    }
  };

  const [markDockMenuOpen, setMarkDockMenuOpen] = useState(false);
  useEffect(() => {
    if (markCounts.actionableTotal === 0 && markDockMenuOpen) setMarkDockMenuOpen(false);
  }, [markCounts.actionableTotal, markDockMenuOpen]);
  useEffect(() => {
    if (!markDockMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest?.(".ds-mark-dock-more")) setMarkDockMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMarkDockMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [markDockMenuOpen]);

  const markDock =
    effectiveMarks.length > 0 && !reviewState && !historyCompare ? (
      <div
        className={`ds-mark-dock${activeMarkKinds.length === 0 ? " ds-mark-dock-off" : ""}`}
        role="region"
        aria-label="荧光笔标记操作条"
      >
        <div className="ds-mark-dock-chips" role="group" aria-label="荧光笔标记筛选">
          {[...ACTIONABLE_MARK_KINDS, ...REFERENCE_MARK_KINDS].map((k) => {
            const count = markCounts.counts[k];
            const shown = visibleMarkKinds[k];
            if (count === 0 && shown) return null;
            return (
              <button
                key={k}
                type="button"
                className={`ds-mark-chip ds-mark-${k}${shown ? "" : " ds-mark-chip-off"}`}
                title={`${MARK_LABELS[k]}：${MARK_MEANINGS[k]} (${MARK_SHORTCUTS[k]}) · 点击单独${shown ? "隐藏" : "显示"}（不影响发给 AI）`}
                onClick={() => setVisibleMarkKinds((prev) => ({ ...prev, [k]: !prev[k] }))}
                aria-pressed={shown}
              >
                <span className="ds-mark-swatch" />
                {MARK_LABELS[k]} {count}
              </button>
            );
          })}
          {!allMarksVisible && (
            <button
              type="button"
              className="ds-mark-chip ds-mark-chip-reset"
              title="恢复显示全部荧光笔标记"
              onClick={() => setVisibleMarkKinds({ keep: true, like: true, note: true, ai_tone: true, rewrite: true })}
            >
              全部显示
            </button>
          )}
        </div>
        {markCounts.orphaned > 0 && (
          <details className="ds-mark-orphans ds-mark-orphans-up">
            <summary>待定位 {markCounts.orphaned}</summary>
            <div className="ds-mark-orphan-list">
              {effectiveMarks
                .filter((mark) => mark.orphaned)
                .map((mark) => (
                  <button
                    key={mark.id}
                    type="button"
                    className="ds-btn"
                    title={mark.anchor.exact}
                    onClick={(event) => {
                      event.currentTarget.closest("details")?.removeAttribute("open");
                      setMarkPop({ markId: mark.id, top: 8 });
                    }}
                  >
                    {MARK_LABELS[mark.kind]} · {mark.anchor.exact.slice(0, 36)}
                  </button>
                ))}
            </div>
          </details>
        )}
        {markCounts.actionableTotal > 0 && (
          <>
            <span className="ds-mark-dock-sep" aria-hidden="true" />
            <button
              type="button"
              className="ds-mark-chip ds-mark-chip-send"
              title="将文中划出的「AI 味重 / 需重写」待改标记一键发给 AI 批量修改（无需写批注）"
              onClick={sendActionableMarksToAi}
            >
              发给 AI 修改 ({markCounts.actionableTotal})
            </button>
            <span className="ds-mark-dock-more">
              <button
                type="button"
                className={`ds-btn ds-icon-btn ds-mark-dock-more-btn${markDockMenuOpen ? " ds-on" : ""}`}
                aria-label="更多标记操作"
                aria-expanded={markDockMenuOpen}
                title="更多标记操作"
                onClick={(event) => {
                  event.stopPropagation();
                  setMarkDockMenuOpen((v) => !v);
                }}
              >
                <MoreIcon />
              </button>
              {markDockMenuOpen && (
                <div className="ds-mark-dock-menu" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    className="ds-btn ds-mark-dock-danger"
                    disabled={markBusy}
                    title="一键清空全部「AI 味重 / 需重写」待改标记"
                    onClick={() => {
                      setMarkDockMenuOpen(false);
                      void clearActionableMarks();
                    }}
                  >
                    清空待改 ({markCounts.actionableTotal})
                  </button>
                </div>
              )}
            </span>
          </>
        )}
      </div>
    ) : null;

  const activeLines = activeThread?.resolvedRange ? { from: activeThread.resolvedRange.startLine, to: activeThread.resolvedRange.endLine } : null;

  const partitioned = useMemo(() => partitionThreads(effectiveThreads), [effectiveThreads]);
  const pendingCount = partitioned.pending.length;
  const aiHandledCount = partitioned.aiHandled.length;
  const openCount = pendingCount + aiHandledCount;
  // Right list rail stays collapsed by default; single highlights & drafts float cleanly beside the text.
  const railVisible = railPinned;
  const canPinSide = bodyWidth >= RAIL_DOCK_MIN_WIDTH;
  const railOverlay = isRailOverlay(bodyWidth, rightDockPinned);
  const workbenchOverlay = isRailOverlay(bodyWidth, workbenchPinned);
  const currentWatchedItem = useMemo(
    () => (file ? watchlist?.items.find((i) => i.file === file) ?? null : null),
    [file, watchlist],
  );
  const isCurrentExplicitFile = Boolean(file && watchlist?.manifest.files.includes(file));
  const pendingWatchDiffCount = useMemo(
    () => (watchlist?.items ?? []).filter((i) => i.exists && (i.hasExternalDiff || i.hasConflict || i.isNew)).length,
    [watchlist],
  );

  // Explicit Watchlist mutation wrappers
  const handleWatchAddFile = useCallback(
    async (targetFile: string) => {
      if (!adapter.watchlistAdd) return;
      try {
        const next = await adapter.watchlistAdd({ workdir, file: targetFile });
        setWatchlist(next);
        setWatchlistError(null);
        setWatchlistCorrupted(false);
      } catch (e) {
        setWatchlistErrFrom(e);
      }
    },
    [adapter, workdir, setWatchlistErrFrom],
  );
  const handleWatchRemoveFile = useCallback(
    async (targetFile: string) => {
      if (!adapter.watchlistRemove) return;
      try {
        const next = await adapter.watchlistRemove({ workdir, file: targetFile });
        setWatchlist(next);
        setWatchlistError(null);
        setWatchlistCorrupted(false);
      } catch (e) {
        setWatchlistErrFrom(e);
      }
    },
    [adapter, workdir, setWatchlistErrFrom],
  );
  const handleWatchAddDir = useCallback(
    async (targetDir: string) => {
      if (!adapter.watchlistAdd) return;
      try {
        const next = await adapter.watchlistAdd({ workdir, dir: targetDir });
        setWatchlist(next);
        setWatchlistError(null);
        setWatchlistCorrupted(false);
        showToast(targetDir ? `已开始追踪目录：${targetDir}` : "已开始追踪当前工作区全部文档");
      } catch (e) {
        setWatchlistErrFrom(e);
      }
    },
    [adapter, workdir, showToast, setWatchlistErrFrom],
  );
  const handleWatchRemoveDir = useCallback(
    async (targetDir: string) => {
      if (!adapter.watchlistRemove) return;
      try {
        const next = await adapter.watchlistRemove({ workdir, dir: targetDir });
        setWatchlist(next);
        setWatchlistError(null);
        setWatchlistCorrupted(false);
      } catch (e) {
        setWatchlistErrFrom(e);
      }
    },
    [adapter, workdir, setWatchlistErrFrom],
  );
  const handleWatchResetBaseline = useCallback(
    async (targetFiles?: string[]) => {
      if (!adapter.watchlistResetBaseline) return;
      try {
        const next = await adapter.watchlistResetBaseline({ workdir, ...(targetFiles ? { files: targetFiles } : {}) });
        setWatchlist(next);
        setWatchlistError(null);
        setWatchlistCorrupted(false);
        showToast(
          next.skippedDirtyCount > 0
            ? `已重设 ${next.resetCount} 份文档基线（跳过 ${next.skippedDirtyCount} 份未保存草稿）`
            : `已重设 ${next.resetCount} 份文档基线`,
        );
      } catch (e) {
        setWatchlistErrFrom(e);
      }
    },
    [adapter, workdir, showToast, setWatchlistErrFrom],
  );
  const handleWatchClearClean = useCallback(async () => {
    if (!adapter.watchlistClearClean) return;
    try {
      const next = await adapter.watchlistClearClean(workdir);
      setWatchlist(next);
      setWatchlistError(null);
      setWatchlistCorrupted(false);
      if (next.removedCount > 0) showToast(`已清理 ${next.removedCount} 份干净的单文件追踪项`);
    } catch (e) {
      setWatchlistErrFrom(e);
    }
  }, [adapter, workdir, showToast, setWatchlistErrFrom]);
  const handleWatchRecover = useCallback(async () => {
    if (!adapter.watchlistRecover) return;
    try {
      const next = await adapter.watchlistRecover(workdir);
      setWatchlist(next);
      setWatchlistError(null);
      setWatchlistCorrupted(false);
      showToast(next.backupFile ? `已备份损坏清单至 ${next.backupFile} 并重置` : "已重置追踪清单");
    } catch (e) {
      setWatchlistErrFrom(e);
    }
  }, [adapter, workdir, showToast, setWatchlistErrFrom]);

  const handleToggleCurrentWatch = useCallback(async () => {
    const path = fileRef.current;
    if (!path || !adapter.watchlistAdd || !adapter.watchlistRemove) return;
    if (currentWatchedItem) {
      await handleWatchRemoveFile(path);
      showToast(
        isCurrentExplicitFile
          ? "已停止追踪当前文档"
          : `已单独排除当前文档（不再受目录规则「${currentWatchedItem.sourceDir || "根目录"}」追踪）`,
      );
      return;
    }
    await handleWatchAddFile(path);
    showToast("已加入追踪（关闭或切换 Tab 后仍保留基线与 Diff）");
  }, [adapter, isCurrentExplicitFile, currentWatchedItem, handleWatchAddFile, handleWatchRemoveFile, showToast]);

  const toggleWorkbenchDrawer = useCallback(() => {
    setWorkbenchOpen((prev) => {
      const next = !prev;
      if (next && bodyWidth < 820 && railOverlay) {
        setRailPinned(false);
        setHistoryOpen(false);
      }
      return next;
    });
  }, [bodyWidth, railOverlay]);

  // Global shortcut `⌘\` (or `Ctrl+\`) toggles the floating vertical workbench sidebar.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!paneVisibleRef.current || event.defaultPrevented || CommentDraftController.isComposing(event)) return;
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key === "\\") {
        event.preventDefault();
        toggleWorkbenchDrawer();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleWorkbenchDrawer]);

  // Dismiss the Notion-style floating comment popover on ⌘., outside click, or Esc in pure view mode.
  // While composing a draft or focused in any text input, Esc is reserved 100% for Chinese IME.
  const hasFloatingComment = !railVisible && !reviewState && (draftSnap.draft !== null || activeThread !== undefined);
  useEffect(() => {
    if (!hasFloatingComment) return;
    const onKey = (event: KeyboardEvent) => {
      if (!paneVisibleRef.current) return;
      if (event.defaultPrevented || CommentDraftController.isComposing(event)) return;
      if (CommentDraftController.isCancelShortcut(event)) {
        event.preventDefault();
        if (draftSnap.draft) cancelDraft();
        else setActiveId(null);
        return;
      }
      if (event.key !== "Escape") return;
      if (cmdkRef.current.open || markPop !== null) return;
      if (draftSnap.draft !== null || CommentDraftController.isTextInputTarget(event.target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setActiveId(null);
    };
    const onDown = (event: MouseEvent) => {
      if (!paneVisibleRef.current) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest?.(".ds-float-comment, .ds-comment-mark, .ds-insertion-mark, .ds-capsule, .ds-context-menu, .ds-empty-line-hint, .ds-pdf-hl")) {
        return;
      }
      if (activeIdRef.current !== null) setActiveId(null);
      if (draftSnap.draft && !draftComposingRef.current && (draftCtl.current?.snapshot.text ?? "").trim().length === 0) {
        cancelDraft();
      }
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown, true);
    };
  }, [hasFloatingComment, draftSnap.draft, markPop]);

  // Dismiss floating left workbench or right comment/history drawers on outside click (non-drag) or layered Esc.
  const hasFloatingLeft = workbenchOpen && workbenchOverlay && !showWorkbenchPage;
  const hasFloatingRight = (railVisible || historyOpen) && railOverlay;
  useEffect(() => {
    if (!hasFloatingLeft && !hasFloatingRight) return;
    const onKey = (event: KeyboardEvent) => {
      if (!paneVisibleRef.current || event.defaultPrevented || CommentDraftController.isComposing(event)) return;
      if (event.key !== "Escape") return;
      // Strict Esc layering: higher overlays (Cmd+K / MarkCard / FloatingComment) consume Esc first.
      if (cmdkRef.current.open || markPop !== null || hasFloatingComment) return;
      if (CommentDraftController.isTextInputTarget(event.target) || draftSnap.draft !== null) return;
      event.preventDefault();
      if (hasFloatingRight) {
        setRailPinned(false);
        setHistoryOpen(false);
      } else if (hasFloatingLeft) {
        setWorkbenchOpen(false);
      }
    };
    // R-2: Track pointer-down coordinates so real drag-selections never dismiss drawers, while a
    // subsequent plain click cleanly dismisses even if an older selection was previously highlighted.
    let downPos: { x: number; y: number } | null = null;
    const onMouseDown = (event: MouseEvent) => {
      downPos = { x: event.clientX, y: event.clientY };
    };
    const onClick = (event: MouseEvent) => {
      if (!paneVisibleRef.current) return;
      const start = downPos;
      downPos = null;
      const moved = start ? Math.hypot(event.clientX - start.x, event.clientY - start.y) : 0;
      const sel = typeof window !== "undefined" ? window.getSelection() : null;
      if (moved > 4 || (moved > 1 && sel && !sel.isCollapsed)) return;
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (hasFloatingLeft && !target.closest?.(".ds-workbench, .ds-wb-trigger, .ds-watch-toggle, .ds-rail")) {
        setWorkbenchOpen(false);
      }
      if (
        hasFloatingRight &&
        draftSnap.draft === null &&
        !target.closest?.(".ds-rail, .ds-rail-toggle, .ds-history-toggle, .ds-workbench, .ds-wb-trigger, .ds-float-comment, .ds-markcard, .ds-cmdk, .ds-capsule, .ds-context-menu, .ds-popover, .ds-post-review-bar")
      ) {
        setRailPinned(false);
        setHistoryOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onMouseDown, true);
      document.removeEventListener("click", onClick, true);
    };
  }, [hasFloatingLeft, hasFloatingRight, hasFloatingComment, draftSnap.draft, markPop]);

  const floatingComment = hasFloatingComment && file ? (
    <FloatingCommentPopover
      key={draftSnap.draft ? `draft-${draftSnap.draft.range.from}` : activeThread?.id ?? "none"}
      top={commentPopTop}
      author={author}
      openCount={openCount}
      thread={draftSnap.draft ? null : activeThread ?? null}
      draft={draftSnap.draft}
      draftText={draftCtl.current?.snapshot.text ?? draftSnap.text}
      draftSubmitting={draftSnap.submitting}
      draftError={draftSnap.error}
      onDraftText={(t) => draftCtl.current?.setTextSilent(t)}
      onDraftComposingChange={(c) => {
        draftComposingRef.current = c;
      }}
      onDraftSubmit={() => void submitDraft()}
      onDraftCancel={cancelDraft}
      onReply={async (threadId, body) => {
        const tf = threadFileOf(threadId);
        await mutate(() => adapter.replyComment({ workdir, file: tf, threadId, body, author, role: "human" }));
        if (kind === "tex") void refreshTexAnnotations();
      }}
      onResolve={async (threadId, status) => {
        const tf = threadFileOf(threadId);
        await mutate(() => adapter.resolveComment({ workdir, file: tf, threadId, status }));
        if (kind === "tex") void refreshTexAnnotations();
      }}
      onEditMessage={async (threadId, messageId, body) => {
        const tf = threadFileOf(threadId);
        await mutate(() => adapter.editMessage({ workdir, file: tf, threadId, messageId, body }));
        if (kind === "tex") void refreshTexAnnotations();
      }}
      onDeleteMessage={async (threadId, messageId) => {
        try {
          const tf = threadFileOf(threadId);
          const res = await adapter.deleteMessage({ workdir, file: tf, threadId, messageId });
          if (tf === fileRef.current) {
            const nextDoc = res.updatedDocText ?? getDoc();
            if (res.updatedDocText) replaceDoc(res.updatedDocText);
            applyThreads(res.threads, nextDoc);
          }
          if (kind === "tex") void refreshTexAnnotations();
          if (res.removedThread && activeIdRef.current === threadId) setActiveId(null);
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }}
      onDeleteThread={async (threadId) => {
        try {
          const tf = threadFileOf(threadId);
          const res = await adapter.deleteThread({ workdir, file: tf, threadId });
          if (tf === fileRef.current) {
            const nextDoc = res.updatedDocText ?? getDoc();
            if (res.updatedDocText) replaceDoc(res.updatedDocText);
            applyThreads(res.threads, nextDoc);
          }
          if (kind === "tex") void refreshTexAnnotations();
          if (activeIdRef.current === threadId) setActiveId(null);
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }}
      onReviewSuggestion={file && fileKind(file) === "md" ? (thread, edit) => {
        if (dirtyRef.current || reviewState || review || conflict || cmdk.open) {
          setError("请先保存当前编辑或完成进行中的审阅，再打开这条建议。");
          return;
        }
        const original = getDoc();
        const candidate = proposedDocument(original, thread, edit);
        if (candidate === null) { setError("建议引用的原文已经改变或有多个匹配，请在讨论中重新核对。"); return; }
        setModeTracked("read");
        setRailPinned(false);
        setReviewState({ original, candidate, units: buildReview(original, candidate), accepted: new Set(), rejected: new Set(), source: "candidate", baseHash: baselineHashRef.current });
      } : undefined}
      onOpenRail={() => setRailPinned(true)}
      onClose={() => {
        if (draftSnap.draft) cancelDraft();
        else setActiveId(null);
      }}
    />
  ) : null;
  const [moreOpen, setMoreOpen] = useState(false);
  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest?.(".ds-more")) setMoreOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMoreOpen(false);
    };
    document.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [moreOpen]);
  const [importFiles, setImportFiles] = useState<string[] | null>(null);
  const [importSource, setImportSource] = useState("");
  const [importNotice, setImportNotice] = useState("");
  const openImport = async () => {
    const path = fileRef.current;
    if (!path) return;
    setImportNotice("");
    setImportSource("");
    try {
      const result = await adapter.listFiles(workdir);
      if (fileRef.current === path) setImportFiles(result.files.filter((name) => name !== path));
    } catch (error) {
      setImportNotice(String(error));
    }
  };
  const importHighlights = async () => {
    const path = fileRef.current;
    if (!path || !importSource || markBusy) return;
    setMarkBusy(true);
    try {
      const result = await adapter.importMarks(workdir, path, importSource);
      if (fileRef.current !== path) return;
      applyMarks(result.marks, getDoc());
      setImportNotice(result.added ? `已带入 ${result.added} 条荧光笔标记。` : "没有新增的荧光笔标记。");
      setImportFiles(null);
    } catch (error) {
      setImportNotice(String(error));
    } finally {
      setMarkBusy(false);
    }
  };
  useEffect(() => { setImportFiles(null); setImportNotice(""); }, [file, workdir]);
  /** Model chosen for Cmd+K (null = follow the host default); persisted, so the choice sticks. */
  const [inlineModel, setInlineModel] = useState<InlineModelPreference>(() => loadInlineModelPreference());
  const inlineModelRef = useRef<InlineModelPreference>(inlineModel);
  inlineModelRef.current = inlineModel;
  useEffect(() => observeSharedModel(setInlineModel), []);

  /** Conflict banner: stash the draft with explicit restore/copy controls, review disk changes against baseline. */
  const reviewDiskChanges = () => {
    if (!conflict) return;
    const path = fileRef.current;
    window.clearTimeout(dirtySyncTimer.current);
    if (path) {
      setStashedDraft({ file: path, text: getDoc() });
    }
    setDirty(false);
    dirtyRef.current = false;
    setConflict(null);
    setError(null);
    if (path) {
      void adapter.watchSync({ workdir, file: path, editorDirty: false }).catch(() => {});
    }
    enterReview(conflict.baselineText, conflict.diskText, conflict.diskHash);
  };

  /** Restore the stashed local draft back into the editor (exiting merge view cleanly, ready to edit/save). */
  const restoreStashedDraft = () => {
    const stash = stashedDraftRef.current;
    const path = fileRef.current;
    if (!stash || !path || stash.file !== path) return;
    editor.current?.mergeDiff.exit();
    setReview(null);
    replaceDoc(stash.text);
    editRevisionRef.current += 1;
    setDirty(true);
    dirtyRef.current = true;
    setStashedDraft(null);
    reanchor();
    void adapter.watchSync({ workdir, file: path, editorDirty: true, localDraftText: stash.text }).catch(() => {});
    showToast("已恢复暂存的本地草稿（未保存，按 ⌘S 写入磁盘）");
  };

  /** Conflict banner: the human wins; disk := local text (strictly requires conflict.diskHash so newer disk edits can never be blindly clobbered). */
  const keepLocalOverwriteDisk = async () => {
    const path = fileRef.current;
    if (!path || !conflict) return;
    if (!conflict.diskHash) {
      showToast("正在校验最新磁盘版本，请稍后再试");
      void reconcileSyncRef.current({ persistDirty: true });
      return;
    }
    const reqRev = editRevisionRef.current;
    const text = getDoc();
    window.clearTimeout(dirtySyncTimer.current);
    try {
      const res = await adapter.resolveSync({
        workdir,
        file: path,
        content: text,
        baselineContent: text,
        remainingChunks: 0,
        expectedHash: conflict.diskHash,
      });
      if (fileRef.current !== path) return;
      setBaselineHash(res.baselineHash);
      setConflict(null);
      setStashedDraft((cur) => (cur?.file === path ? null : cur));
      setError(null);
      editor.current?.mergeDiff.exit();
      setReview(null);
      if (editRevisionRef.current === reqRev) {
        window.clearTimeout(dirtySyncTimer.current);
        if (res.updatedDocText) replaceDoc(res.updatedDocText);
        setDirty(false);
        dirtyRef.current = false;
      } else {
        setDirty(true);
        dirtyRef.current = true;
        void reconcileSyncRef.current({ persistDirty: true });
      }
    } catch (e) {
      if (e instanceof HttpError && (e.code === "VERSION_CONFLICT" || e.status === 409)) {
        showToast("磁盘上已出现更新的外部修改，已为你刷新最新冲突");
        void reconcileSyncRef.current({ persistDirty: true });
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
  };

  const toolbar = (
    <div className="ds-toolbar" role="toolbar">
      {!showWorkbenchPage && (
        <button
          type="button"
          className={`ds-btn ds-icon-btn ds-wb-trigger${workbenchOpen ? " ds-on" : ""}`}
          onClick={toggleWorkbenchDrawer}
          aria-expanded={workbenchOpen}
          aria-label="打开或收起文档工作台"
          title={
            pendingWatchDiffCount > 0
              ? `文档与追踪工作台（⌘\\）· ${pendingWatchDiffCount} 份待审变更`
              : "文档与追踪工作台（⌘\\）"
          }
        >
          <SidebarIcon />
          {pendingWatchDiffCount > 0 && <span className="ds-wb-trigger-dot" aria-hidden="true" />}
        </button>
      )}
      {file && watchlistSupported && (
        <button
          type="button"
          className={`ds-btn ds-icon-btn ds-watch-toggle${currentWatchedItem ? " ds-watch-on" : ""}`}
          onClick={() => void handleToggleCurrentWatch()}
          aria-pressed={Boolean(currentWatchedItem)}
          aria-label={currentWatchedItem ? "已追踪当前文档基线" : "加入追踪清单"}
          title={
            isCurrentExplicitFile
              ? "已显式追踪基线（关闭 Tab 仍监听 AI 改动）· 点击停止追踪"
              : currentWatchedItem
                ? `已由目录规则「${currentWatchedItem.sourceDir || "根目录"}」追踪 · 点击单独排除此文档`
                : "未加入追踪清单 · 点击显式追踪此文档基线与 Diff"
          }
        >
          <WatchIcon active={Boolean(currentWatchedItem)} />
        </button>
      )}
      {kind === "md" && (
        <span className="ds-seg" role="tablist">
          {(["live", "read"] as ViewMode[]).map((m) => (
            <button key={m} type="button" role="tab" aria-selected={mode === m} className={mode === m ? "ds-on" : ""} onClick={() => setMode(m)} disabled={reviewState !== null}>
              {m === "live" ? "编辑" : "预览"}
            </button>
          ))}
        </span>
      )}
      {kind === "tex" && texSupported && (
        <span className="ds-seg" role="tablist" aria-label="LaTeX 视图切换">
          <button type="button" role="tab" aria-selected={effectiveTexView === "source"} className={effectiveTexView === "source" ? "ds-on" : ""} onClick={() => setTexViewMode("source")}>
            源码
          </button>
          <button type="button" role="tab" aria-selected={effectiveTexView === "pdf"} className={effectiveTexView === "pdf" ? "ds-on" : ""} onClick={() => setTexViewMode("pdf")}>
            PDF
          </button>
          {canTexSplit && (
            <button type="button" role="tab" aria-selected={effectiveTexView === "split"} className={effectiveTexView === "split" ? "ds-on" : ""} onClick={() => setTexViewMode("split")}>
              分栏
            </button>
          )}
        </span>
      )}
      {kind === "tex" && texSupported && (
        texCompiling ? (
          <button
            type="button"
            className="ds-btn ds-tex-compile-btn ds-tex-compiling"
            onClick={() => void cancelTexCompile()}
            title="正在后台低优先级编译 PDF，不影响继续阅读和编辑；点击可取消"
          >
            编译中… ✕
          </button>
        ) : (
          <button
            type="button"
            className={`ds-btn ds-tex-compile-btn${texPdfStale ? " ds-tex-stale" : ""}`}
            onClick={() => scheduleTexCompile({ immediate: true })}
            title={texPdfStale ? "源码有新改动，点击后台重新编译 PDF（⌘B）" : "后台编译 PDF（⌘B）"}
          >
            {texPdfStale ? "● 编译" : "编译"}
          </button>
        )
      )}
      {kind === "tex" &&
        texSupported &&
        !texCompiling &&
        !showTexPdf &&
        !sourceErrorsOpen &&
        texCompileResult &&
        !texCompileResult.compiled &&
        texCompileResult.toolchain !== "existing-pdf" &&
        texCompileResult.errors.length > 0 && (
          <button
            type="button"
            className="ds-pdf-status ds-pdf-status-err"
            onClick={() => setSourceErrorsOpen(true)}
            title="展开最近的 LaTeX 编译错误详情"
          >
            {texCompileResult.errors.length} 个错误 ▾
          </button>
        )}
      {kind === "tex" && showTexSource && texProject && texProject.projectFiles.length > 1 && (
        <select
          className="ds-pdf-select"
          aria-label="切换论文分章文件"
          title="切换当前查看的 .tex 分章文件"
          value={file ?? ""}
          onChange={(e) => {
            if (e.target.value && e.target.value !== file) void openFile(e.target.value);
          }}
        >
          {texProject.projectFiles.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
      )}
      {kind === "tex" && showTexSource && texSupported && (texCompileResult?.synctexReady || texProject?.synctexReady) && (
        <button type="button" className="ds-btn" onClick={() => void jumpSourceToPdf()} title="将当前光标行同步定位到 PDF（⌘⇧J）">
          定位 PDF
        </button>
      )}
      <span className="ds-spacer" />
      {relinkId && <button type="button" className="ds-btn" onClick={() => setRelinkId(null)}>选中文字后点「标记」 · 取消</button>}
      {dirty && (
        <span className="ds-status ds-status-dirty">
          ● 未保存
          <button type="button" className="ds-btn ds-btn-primary" onClick={() => void save()} disabled={busy || review !== null}>
            保存 ⌘S
          </button>
        </span>
      )}
      <button
        type="button"
        className={`ds-btn ds-icon-btn ds-rail-toggle ${railVisible ? "ds-on" : ""}`}
        onClick={() => {
          setRailPinned((v) => {
            const next = !v;
            if (next) {
              setHistoryOpen(false);
              if (bodyWidth < 820 && workbenchOverlay) setWorkbenchOpen(false);
            }
            return next;
          });
        }}
        aria-expanded={railVisible}
        aria-label={`${railVisible ? "收起" : "打开"}批注栏，${openCount} 条未解决`}
        title={
          aiHandledCount > 0 && pendingCount > 0
            ? `${railVisible ? "收起" : "打开"}批注栏 · ${pendingCount} 条待处理 · ${aiHandledCount} 条 AI 已处理`
            : aiHandledCount > 0
              ? `${railVisible ? "收起" : "打开"}批注栏 · ${aiHandledCount} 条 AI 已处理待归档`
              : `${railVisible ? "收起" : "打开"}批注栏 · ${openCount} 条未解决`
        }
      >
        <CommentIcon />
        {openCount > 0 && (
          <span className={`ds-rail-badge${pendingCount === 0 && aiHandledCount > 0 ? " ds-rail-badge-handled" : ""}`}>
            {pendingCount > 0 ? pendingCount : aiHandledCount}
          </span>
        )}
      </button>
      {historySupported && (
        <button
          type="button"
          className={`ds-btn ds-icon-btn ds-history-toggle ${historyOpen || historyCompare ? "ds-on" : ""}`}
          onClick={() => {
            setHistoryOpen((v) => {
              const next = !v;
              if (next) {
                setRailPinned(false);
                if (bodyWidth < 820 && workbenchOverlay) setWorkbenchOpen(false);
              }
              return next;
            });
          }}
          aria-expanded={historyOpen}
          aria-label={`${historyOpen ? "收起" : "打开"}版本历史`}
          title={`${historyOpen ? "收起" : "打开"}版本历史`}
        >
          <HistoryIcon />
        </button>
      )}
      {/* File actions, storage format and raw source view live in one clean overflow menu */}
      <span className="ds-more">
        <button type="button" className={`ds-btn ds-icon-btn ${moreOpen ? "ds-on" : ""}`} aria-label="更多" title="更多" onClick={() => setMoreOpen((v) => !v)}>
          <MoreIcon />
        </button>
        {moreOpen && (
          <div className="ds-popover ds-popover-menu" role="menu">
            {file && (
              <>
                <span className="ds-popover-label">文件</span>
                {adapter.revealFile && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="ds-btn"
                      onClick={() => {
                        setMoreOpen(false);
                        void handleRevealFile("reveal", "doc");
                      }}
                    >
                      {revealMenuLabel}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="ds-btn"
                      onClick={() => {
                        setMoreOpen(false);
                        void handleRevealFile("open", "doc");
                      }}
                    >
                      用默认应用打开
                    </button>
                    {kind === "tex" && texPdfVersion && (
                      <button
                        type="button"
                        role="menuitem"
                        className="ds-btn"
                        onClick={() => {
                          setMoreOpen(false);
                          void handleRevealFile("reveal", "pdf");
                        }}
                      >
                        {revealPdfMenuLabel}
                      </button>
                    )}
                  </>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className="ds-btn"
                  onClick={() => {
                    const full = docMeta.absPath ?? `${workdir.replace(/\/$/, "")}/${file}`;
                    setMoreOpen(false);
                    void copyToClipboard(full, "完整路径");
                  }}
                >
                  复制完整路径
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ds-btn"
                  onClick={() => {
                    setMoreOpen(false);
                    void copyToClipboard(file, "相对路径");
                  }}
                >
                  复制相对路径
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ds-btn"
                  onClick={() => {
                    const link = docMeta.fileUrl ?? `file://${encodeURI(`${workdir.replace(/\/$/, "")}/${file}`)}`;
                    setMoreOpen(false);
                    void copyToClipboard(link, "文档链接");
                  }}
                >
                  复制文档链接
                </button>
                {file && onOpenNativePreview && (
                  <button
                    type="button"
                    role="menuitem"
                    className="ds-btn"
                    onClick={() => {
                      setMoreOpen(false);
                      onOpenNativePreview(file);
                    }}
                  >
                    在原生预览中打开
                  </button>
                )}
                {onToggleDefaultOpen && (
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={Boolean(defaultOpenEnabled)}
                    className={`ds-btn ${defaultOpenEnabled ? "ds-on" : ""}`}
                    onClick={() => {
                      setMoreOpen(false);
                      if (dirtyRef.current) {
                        showToast("请先保存当前未保存修改，再切换默认打开方式");
                        return;
                      }
                      const next = !defaultOpenEnabled;
                      if (onToggleDefaultOpen(next) === false) {
                        showToast("其他打开的 Doc Studio 标签页有未保存修改，请先保存后再切换");
                        return;
                      }
                      showToast(next ? "已开启：左键单击 .md / .tex 默认用 Doc Studio 打开" : "已关闭默认接管：左键恢复 DSH 原生预览");
                    }}
                  >
                    {defaultOpenEnabled ? "✓ " : ""}左键默认用 Doc Studio 打开
                  </button>
                )}
                <div className="ds-menu-divider" role="separator" />
              </>
            )}
            {kind === "tex" && texSupported && (
              <>
                <span className="ds-popover-label">LaTeX 编译方式</span>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={texCompileMode === "manual"}
                  className={`ds-btn ${texCompileMode === "manual" ? "ds-on" : ""}`}
                  onClick={() => {
                    updateTexCompileMode("manual");
                    setMoreOpen(false);
                    showToast("已切换为手动编译（按 ⌘B 或点「编译」触发）");
                  }}
                >
                  {texCompileMode === "manual" ? "✓ " : ""}手动编译（默认，不自动卡顿）
                </button>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={texCompileMode === "auto"}
                  className={`ds-btn ${texCompileMode === "auto" ? "ds-on" : ""}`}
                  onClick={() => {
                    updateTexCompileMode("auto");
                    setMoreOpen(false);
                    showToast("已开启保存时自动编译（仅 PDF / 分栏视图生效）");
                  }}
                >
                  {texCompileMode === "auto" ? "✓ " : ""}保存时自动编译（仅 PDF/分栏）
                </button>
                {file && onOpenNativePreview && (
                  <button
                    type="button"
                    role="menuitem"
                    className="ds-btn"
                    onClick={() => {
                      setMoreOpen(false);
                      onOpenNativePreview(file);
                    }}
                  >
                    在原生预览中打开
                  </button>
                )}
                {onToggleDefaultOpen && (
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={Boolean(defaultOpenEnabled)}
                    className={`ds-btn ${defaultOpenEnabled ? "ds-on" : ""}`}
                    onClick={() => {
                      setMoreOpen(false);
                      if (dirtyRef.current) {
                        showToast("请先保存当前未保存修改，再切换默认打开方式");
                        return;
                      }
                      const next = !defaultOpenEnabled;
                      if (onToggleDefaultOpen(next) === false) {
                        showToast("其他打开的 Doc Studio 标签页有未保存修改，请先保存后再切换");
                        return;
                      }
                      showToast(next ? "已开启：左键单击 .md / .tex 默认用 Doc Studio 打开" : "已关闭默认接管：左键恢复 DSH 原生预览");
                    }}
                  >
                    {defaultOpenEnabled ? "✓ " : ""}左键默认用 Doc Studio 打开
                  </button>
                )}
                <div className="ds-menu-divider" role="separator" />
              </>
            )}
            {kind === "md" && (
              <button
                type="button"
                role="menuitem"
                className={`ds-btn ${mode === "source" ? "ds-on" : ""}`}
                onClick={() => {
                  setMode(mode === "source" ? "live" : "source");
                  setMoreOpen(false);
                }}
              >
                源码模式{mode === "source" ? "（已开启）" : ""}
              </button>
            )}
            <button type="button" role="menuitem" className="ds-btn" disabled={!file || dirty || !!reviewState} title={dirty ? "请先保存当前文档，再从上一版带入标记" : reviewState ? "请先完成修改审阅" : "从同目录下的上一版文档带入荧光笔标记"} onClick={() => void openImport()}>从上一版带入荧光笔标记</button>
            {importFiles && (
              <div className="ds-import-marks" role="group" aria-label="从上一版带入荧光笔标记">
                <select aria-label="上一版文件" value={importSource} onChange={(event) => setImportSource(event.target.value)}>
                  <option value="">{importFiles.length ? "选择上一版文件" : "没有其他文档"}</option>
                  {importFiles.map((path) => <option key={path} value={path}>{path}</option>)}
                </select>
                <button type="button" className="ds-btn" disabled={!importSource || markBusy || dirty} onClick={() => void importHighlights()}>带入</button>
              </div>
            )}
            {importNotice && <span className="ds-popover-label" role="status">{importNotice}</span>}
            <span className="ds-popover-label">批注存储</span>
            {(["sidecar", "inline"] as StorageMode[]).map((m) => (
              <button
                key={m}
                type="button"
                role="menuitemradio"
                aria-checked={storageMode === m}
                className={`ds-btn ${storageMode === m ? "ds-on" : ""}`}
                onClick={() => {
                  void switchStorage(m);
                  setMoreOpen(false);
                }}
                title={m === "sidecar" ? "批注存于 .ds-comments/*.json（正文保持干净）" : "批注以块注释写入正文"}
              >
                {storageMode === m ? "● " : "○ "}
                {m === "sidecar" ? "Sidecar（独立文件）" : "Inline（写入正文）"}
              </button>
            ))}
          </div>
        )}
      </span>
    </div>
  );

  // Chunk-level review of the editor merge view: each chunk carries inline「✓ 接受 / ✕ 放弃」controls;
  // this bar provides an overview, prev/next chunk jump, and bulk accept/reject.
  const total = review?.remaining ?? 0;
  const goChunk = (dir: -1 | 1) => {
    if (!merge) return;
    if (dir > 0) merge.next();
    else merge.prev();
  };
  const cmdkOwnsMergeDiff = cmdk.open && cmdk.mode === "edit" && (cmdk.phase === "streaming" || cmdk.phase === "done");
  const hasCurrentStash = stashedDraft !== null && stashedDraft.file === file;
  const reviewBar = review && merge && !cmdkOwnsMergeDiff && (
    <div className="ds-review-bar" role="region" aria-label="外部变更审阅">
      <span className="ds-review-title">
        外部变更 · 剩余 {total} 处{hasCurrentStash ? " · 本地草稿已暂存" : ""}
      </span>
      <span className="ds-spacer" />
      {hasCurrentStash && (
        <>
          <button type="button" className="ds-btn" onClick={restoreStashedDraft} title="放弃审阅并恢复之前暂存的本地草稿">
            恢复本地草稿
          </button>
          <button type="button" className="ds-btn" onClick={() => void copyToClipboard(stashedDraft.text, "暂存的本地草稿")}>
            复制草稿
          </button>
        </>
      )}
      <button type="button" className="ds-btn ds-icon-btn" onClick={() => goChunk(-1)} title="跳到上一处修改" aria-label="上一处">
        ‹
      </button>
      <button type="button" className="ds-btn ds-icon-btn" onClick={() => goChunk(1)} title="跳到下一处修改" aria-label="下一处">
        ›
      </button>
      <button type="button" className="ds-btn ds-btn-accept" onClick={() => merge.acceptAll()} title="接受全部剩余修改">
        全部接受
      </button>
      <button type="button" className="ds-btn ds-btn-reject" onClick={() => merge.rejectAll()} title="放弃全部剩余修改并恢复原文">
        全部放弃
      </button>
    </div>
  );

  const stashedDraftBar = hasCurrentStash && !review && (
    <div className="ds-review-bar" role="region" aria-label="暂存的本地草稿">
      <span className="ds-review-title">你有一份此前冲突时暂存的本地草稿（{stashedDraft.text.length} 字）</span>
      <span className="ds-spacer" />
      <button type="button" className="ds-btn ds-btn-primary" onClick={restoreStashedDraft}>
        恢复本地草稿
      </button>
      <button type="button" className="ds-btn" onClick={() => void copyToClipboard(stashedDraft.text, "暂存的本地草稿")}>
        复制草稿
      </button>
      <button type="button" className="ds-btn" onClick={() => setStashedDraft(null)}>
        丢弃草稿
      </button>
    </div>
  );

  const conflictBar = conflict && (
    <div className="ds-conflict-bar" role="alertdialog" aria-label="编辑冲突">
      <strong>检测到 {conflict.count} 处冲突</strong>
      <span>外部修改与您未保存的编辑触及同一段落，已保留您的输入。</span>
      <span className="ds-spacer" />
      <button type="button" className="ds-btn ds-btn-primary" onClick={reviewDiskChanges}>
        审阅磁盘变更（暂存本地草稿）
      </button>
      <button type="button" className="ds-btn" onClick={() => void keepLocalOverwriteDisk()}>
        保留本地修改并覆盖磁盘
      </button>
    </div>
  );

  const cmdkPanel = cmdk.open && file ? (
            <CmdKPanel
              sessionId={cmdk.sessionId}
              mode={cmdk.mode}
              onModeChange={(m) => {
                cmdkInstructionRef.current = "";
                setCmdk((c) => ({ ...c, mode: m, instruction: "", buffer: "", phase: "idle", error: null, meta: null }));
              }}
              instruction={cmdk.instruction}
              onInstructionChange={(v) => {
                cmdkInstructionRef.current = v;
              }}
              phase={cmdk.phase}
              buffer={cmdk.buffer}
              thinking={cmdk.thinking}
              meta={cmdk.meta}
              error={cmdk.error}
              top={cmdk.top}
              fileKind={kind}
              isInsertion={cmdk.from === cmdk.to}
              modelPicker={{
                value: inlineModel,
                current: inlineModels?.current ?? null,
                models: inlineModels?.models ?? [],
                loading: inlineModelsLoading,
                error: inlineModelsError,
                onChange: (next) => {
                  setInlineModel(next);
                  updateSharedModel(next);
                },
                onRetry: () => void loadInlineModels(),
              }}
              onSubmit={submitCmdK}
              onRetry={submitCmdK}
              onAbort={() => void session.current?.abort().then(() => setCmdk(CMDK_IDLE))}
              onConfirm={() => void session.current?.confirm().then(() => setCmdk(CMDK_IDLE)).catch(() => {})}
              onClose={() => {
                session.current?.dismiss();
                setCmdk(CMDK_IDLE);
              }}
              onInsertBelow={insertAnswerBelow}
              onSaveAsComment={(text) => void saveAnswerAsComment(text)}
            />
  ) : null;

  const postReviewBar = autoArchiveNotice && !review && !reviewState && (
    <div className="ds-post-review-bar" role="status" aria-label="批注自动归档提示">
      <span className="ds-post-review-text">{autoArchiveNotice.label}</span>
      <span className="ds-spacer" />
      <button
        type="button"
        className="ds-btn"
        onClick={() => {
          setRailPinned(true);
          setArchiveOpen(true);
          setAutoArchiveNotice(null);
        }}
      >
        查看归档
      </button>
      <button
        type="button"
        className="ds-btn"
        onClick={() => {
          const ids = autoArchiveNotice.ids;
          setAutoArchiveNotice(null);
          void batchResolve(ids, "open");
        }}
      >
        撤销
      </button>
      <button type="button" className="ds-btn" onClick={() => setAutoArchiveNotice(null)}>
        知道了
      </button>
    </div>
  );

  const historyBar = historyCompare && merge && (
    <div className="ds-history-bar" role="region" aria-label="版本历史对比">
      <span className="ds-history-bar-title">
        历史对比 · {new Date(historyCompare.snapshot.createdAt).toLocaleString([], { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
        {historyCompare.snapshot.label ? `（${historyCompare.snapshot.label}）` : ""}
      </span>
      <span className="ds-history-bar-sub">
        {historyCompare.snapshotContent === historyCompare.currentContent
          ? "与当前版本完全一致"
          : historyCompare.pickedCount > 0
            ? `已挑选恢复 ${historyCompare.pickedCount} 处 · 剩余 ${historyCompare.remaining} 处差异`
            : `共 ${historyCompare.remaining} 处差异（点「↩ 恢复此块」可逐块捞回）`}
      </span>
      <span className="ds-spacer" />
      {historyCompare.remaining > 0 && (
        <>
          <button type="button" className="ds-btn ds-icon-btn" onClick={() => goChunk(-1)} title="上一处差异" aria-label="上一处差异">
            ‹
          </button>
          <button type="button" className="ds-btn ds-icon-btn" onClick={() => goChunk(1)} title="下一处差异" aria-label="下一处差异">
            ›
          </button>
        </>
      )}
      {historyCompare.pickedCount > 0 && (
        <button
          type="button"
          className="ds-btn ds-btn-primary"
          disabled={historyBusy}
          onClick={() => void applyHistoryRestore("picked", false)}
          title="将逐块挑回的结果写回当前文档（当前版本会自动备份）"
        >
          应用已选恢复
        </button>
      )}
      {historyCompare.snapshotContent !== historyCompare.currentContent && (
        <button
          type="button"
          className={historyCompare.pickedCount > 0 ? "ds-btn" : "ds-btn ds-btn-primary"}
          disabled={historyBusy}
          onClick={() => void applyHistoryRestore("full", false)}
          title="将整篇文档恢复为此历史版本（当前版本会自动备份）"
        >
          整篇恢复此版本
        </button>
      )}
      {historyCompare.group && historyCompare.group.files.length > 1 && (
        <button
          type="button"
          className="ds-btn"
          disabled={historyBusy}
          onClick={() => void applyHistoryRestore("full", true)}
          title={`同时恢复此项目里程碑下的全部 ${historyCompare.group.files.length} 个 .tex 文件`}
        >
          恢复整个项目（{historyCompare.group.files.length} 文件）
        </button>
      )}
      {historyCompare.snapshotContent !== historyCompare.currentContent && (
        <button
          type="button"
          className="ds-btn"
          disabled={historyBusy}
          onClick={() => void sendHistoryDiffToAi(historyCompare.snapshot)}
          title="把此历史版本到当前版本的精简手改 Diff 发给 AI，让它理解你的修改偏好"
        >
          发差异给 AI
        </button>
      )}
      {adapter.historyExport && (
        <button
          type="button"
          className="ds-btn"
          disabled={historyBusy}
          onClick={() => void handleHistoryExport(historyCompare.snapshot.id)}
          title="在同目录另存一份独立副本，不修改当前文件"
        >
          另存副本
        </button>
      )}
      <button type="button" className="ds-btn" onClick={exitHistoryCompare}>
        退出对比
      </button>
    </div>
  );

  const sourceTexErrorBar =
    kind === "tex" &&
    !showTexPdf &&
    sourceErrorsOpen &&
    texCompileResult &&
    !texCompileResult.compiled &&
    texCompileResult.toolchain !== "existing-pdf" &&
    texCompileResult.errors.length > 0 ? (
      <div className="ds-pdf-errors" role="alert">
        <div className="ds-pdf-errors-head">
          <span>{texPdfVersion ? "LaTeX 编译未通过（已保留上一份可读 PDF）" : "LaTeX 编译未通过"}</span>
          <span className="ds-spacer" />
          {onCompose && (
            <button
              type="button"
              className="ds-btn ds-btn-primary"
              onClick={() => handleAskAiFixErrors(texCompileResult.errors)}
            >
              发给 AI 修复
            </button>
          )}
          <button type="button" className="ds-btn" onClick={() => setSourceErrorsOpen(false)}>
            收起
          </button>
        </div>
        <ul className="ds-pdf-error-list">
          {texCompileResult.errors.map((err, idx) => (
            <li key={idx} className="ds-pdf-error-item">
              {(err.file || err.line) && (
                <button
                  type="button"
                  className="ds-pdf-error-loc"
                  onClick={() => jumpToSourceLine(err.file ?? texRoot ?? file ?? "", err.line ?? 1)}
                >
                  {err.file ?? texRoot ?? file}
                  {err.line ? `:L${err.line}` : ""}
                </button>
              )}
              <span className="ds-pdf-error-msg">{err.message}</span>
            </li>
          ))}
        </ul>
      </div>
    ) : null;

  const pdfVisibleThreads = useMemo(
    () => visibleEditorThreads(effectiveThreads, { activeId, showAiHandled: aiHandledOpen }),
    [effectiveThreads, activeId, aiHandledOpen],
  );
  const pdfVisibleMarks = useMemo(
    () => (activeMarkKinds.length > 0 ? effectiveMarks.filter((m) => visibleMarkKinds[m.kind]) : []),
    [activeMarkKinds.length, effectiveMarks, visibleMarkKinds],
  );

  const readOnlyReviewProp = useMemo(() => {
    if (!reviewState) return undefined;
    return {
      original: reviewState.original,
      candidate: reviewState.candidate,
      units: reviewState.units,
      accepted: reviewState.accepted,
      rejected: reviewState.rejected,
      external: reviewState.source === "external",
      focusId,
      onDecide: (unitId: string, decisionKind: "accepted" | "rejected") => {
        const unit = reviewState.units.find((u) => u.id === unitId);
        if (unit) decide(unit, decisionKind);
        setReviewIndex((i) => Math.max(0, Math.min(i, pendingUnits.length - 2)));
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewState, focusId, pendingUnits.length]);

  const nextReviewBar = nextReviewPrompt && !review && !reviewState && (
    <div className="ds-next-review-bar" role="status" aria-label="下一份待审文档">
      <span>
        本文件变更已审完 · 还有 {nextReviewPrompt.remainingCount} 份待审变更/新增
      </span>
      <span className="ds-spacer" />
      <button
        type="button"
        className="ds-btn ds-btn-primary"
        onClick={() => {
          const target = nextReviewPrompt.nextFile;
          setNextReviewPrompt(null);
          void openFile(target);
        }}
      >
        审阅下一份：{nextReviewPrompt.nextFile.slice(nextReviewPrompt.nextFile.lastIndexOf("/") + 1)}
      </button>
      <button type="button" className="ds-btn" onClick={() => setNextReviewPrompt(null)}>
        关闭
      </button>
    </div>
  );

  return (
    <div ref={rootRef} className={["ds-studio", review || historyCompare ? "ds-studio-review" : "", className].filter(Boolean).join(" ")}>
      {!showWorkbenchPage && toolbar}
      {historyBar}
      {!historyCompare && reviewBar}
      {!historyCompare && stashedDraftBar}
      {sourceTexErrorBar}
      {nextReviewBar}
      {postReviewBar}
      {conflictBar}
      {error && (
        <div className="ds-rail-orphans ds-alert-bar" role="alert">
          <span className="ds-alert-text">{error}</span>
          <button type="button" className="ds-btn" onClick={() => setError(null)}>
            关闭
          </button>
        </div>
      )}
      <div className={`ds-body${effectiveTexView === "split" ? " ds-body-tex-split" : ""}`} ref={bodyRef}>
        {showWorkbenchPage && (
          <WorkbenchSidebar
            variant="page"
            workdir={workdir}
            currentFile={file}
            files={workspaceFiles}
            filesLoading={workspaceFilesLoading}
            watchlist={watchlist}
            watchlistLoading={watchlistLoading}
            watchlistError={watchlistError}
            watchlistCorrupted={watchlistCorrupted}
            onRecoverCorrupted={adapter.watchlistRecover ? handleWatchRecover : undefined}
            onRefresh={() => {
              void refreshWorkspaceFiles();
              void refreshWatchlist();
            }}
            onSelectFile={(target) => void openFile(target)}
            onOpenInNewTab={onOpenInNewTab}
            onAddFile={handleWatchAddFile}
            onRemoveFile={handleWatchRemoveFile}
            onAddDir={handleWatchAddDir}
            onRemoveDir={handleWatchRemoveDir}
            onResetBaseline={handleWatchResetBaseline}
            onClearClean={handleWatchClearClean}
            onSendMultiFileToAi={
              onCompose
                ? (pointer) => {
                    onCompose(pointer);
                    showToast("已将多文件批注指令插入左侧对话");
                  }
                : (pointer) => void copyToClipboard(pointer.text, "多文件批注指令")
            }
          />
        )}
        {!showWorkbenchPage && workbenchOpen && (
          <WorkbenchSidebar
            variant="drawer"
            workdir={workdir}
            currentFile={file}
            files={workspaceFiles}
            filesLoading={workspaceFilesLoading}
            watchlist={watchlist}
            watchlistLoading={watchlistLoading}
            watchlistError={watchlistError}
            pinned={workbenchPinned && canPinSide}
            canPin={canPinSide}
            onTogglePin={() => updateWorkbenchPinned(!workbenchPinned)}
            onClose={() => setWorkbenchOpen(false)}
            onRefresh={() => {
              void refreshWorkspaceFiles();
              void refreshWatchlist();
            }}
            onSelectFile={(target) => {
              if (target === file) {
                if (workbenchOverlay) setWorkbenchOpen(false);
                return;
              }
              void openFile(target).then((ok) => {
                if (ok && workbenchOverlay) setWorkbenchOpen(false);
              });
            }}
            onOpenInNewTab={onOpenInNewTab}
            onAddFile={handleWatchAddFile}
            onRemoveFile={handleWatchRemoveFile}
            onAddDir={handleWatchAddDir}
            onRemoveDir={handleWatchRemoveDir}
            onResetBaseline={handleWatchResetBaseline}
            onClearClean={handleWatchClearClean}
            onSendMultiFileToAi={
              onCompose
                ? (pointer) => {
                    if (workbenchOverlay) setWorkbenchOpen(false);
                    onCompose(pointer);
                    showToast("已将多文件批注指令插入左侧对话");
                  }
                : (pointer) => void copyToClipboard(pointer.text, "多文件批注指令")
            }
            className={!workbenchOverlay ? "ds-workbench-pinned" : ""}
          />
        )}
        <div
          className="ds-editor-pane"
          style={{
            display:
              showWorkbenchPage ||
              (historyCompare === null &&
                ((kind === "md" && (mode === "read" || (reviewState !== null && !review))) ||
                  (kind === "tex" && !showTexSource)))
                ? "none"
                : "flex",
          }}
          ref={editorPane}
        >
          <div ref={editorHost} className="ds-editor-mount" />
          {cmdk.open && file && mode !== "read" && (!showTexPdf || showTexSource) && cmdkPanel}
          {mode !== "read" && !reviewState && (!showTexPdf || showTexSource) && markCard}
          {mode !== "read" && !reviewState && !showTexPdf && floatingComment}
          {mode !== "read" && (!showTexPdf || showTexSource) && markDock}
        </div>
        {showTexPdf && file && (
          <div className="ds-editor-pane">
            <PdfReviewView
              pdfUrl={texPdfVersion ? adapter.texPdfUrl?.(workdir, file, texRoot || undefined, texPdfVersion) ?? null : null}
              pdfVersion={texPdfVersion}
              workerUrl={adapter.texWorkerUrl?.() ?? null}
              compiling={texCompiling}
              pdfStale={texPdfStale}
              compileMode={texCompileMode}
              compileResult={texCompileResult}
              project={texProject}
              engine={texEngine}
              rootFile={texRoot || file}
              onEngineChange={(next) => {
                setTexEngine(next);
                setTexPdfStale(true);
              }}
              onRootChange={(nextRoot) => {
                setTexRoot(nextRoot);
                setTexPdfStale(true);
              }}
              onRecompile={() => scheduleTexCompile({ immediate: true })}
              onCompileModeChange={(next) => updateTexCompileMode(next)}
              threads={pdfVisibleThreads}
              marks={pdfVisibleMarks}
              activeId={activeId}
              threadPdfBoxes={threadPdfBoxes}
              markPdfBoxes={markPdfBoxes}
              flashTarget={texFlash}
              onPageSizes={(sizes) => {
                texPageSizesRef.current = sizes;
                setTexPageSizesVersion((v) => v + 1);
              }}
              onLoadedIdentity={(id) => {
                texLoadedPdfRef.current = id;
              }}
              onJumpToSource={(p, x, y, ps, id) => void handlePdfJumpToSource(p, x, y, ps, id)}
              onTextAction={(action, payload) => void handlePdfTextAction(action, payload)}
              onRegionComment={(payload) => void handlePdfRegionComment(payload)}
              onSelectThread={(id, panelTop) => {
                setMarkPop(null);
                setActiveId(id);
                if (!railPinnedRef.current) setCommentPopTop(Math.max(8, panelTop));
              }}
              onOpenMark={(id) => {
                setCmdk(CMDK_IDLE);
                setMarkPop({ markId: id, top: 24 });
              }}
              onJumpError={(diag) => {
                jumpToSourceLine(diag.file ?? texRoot ?? file, diag.line ?? 1);
              }}
              onAskAiFixErrors={onCompose ? handleAskAiFixErrors : undefined}
            />
            {effectiveTexView === "pdf" && !reviewState && markCard}
            {showTexPdf && !reviewState && floatingComment}
            {effectiveTexView === "pdf" && markDock}
          </div>
        )}
        {kind === "md" && historyCompare === null && (mode === "read" || (reviewState !== null && !review)) && file && (
          <div className="ds-editor-pane">
            <ReadOnlyView
              file={file}
              content={markedText ?? getDoc()}
              resolveAssetUrl={resolveAssetUrl}
              threads={displayedThreads}
              marks={activeMarkKinds.length > 0 ? displayedMarks?.filter((m) => visibleMarkKinds[m.kind]) : undefined}
              activeId={activeId}
              onOpenMark={reviewState ? undefined : (id) => {
                const mark = marks.find((m) => m.id === id);
                if (mark) { setCmdk(CMDK_IDLE); setMarkPop({ markId: id, top: Math.max(8, mark.resolvedRange?.startLine ? anchorTopRef.current(mark.resolvedRange.from) : 8) }); }
              }}
              onPickMark={reviewState ? undefined : (target, top) => {
                setCmdk(CMDK_IDLE);
                setMarkPop({ target, markId: relinkRef.current ?? undefined, top: Math.max(8, top) });
              }}
              review={readOnlyReviewProp}
              draftRange={draftSnap.draft?.range ?? null}
              onStartDraft={reviewState ? undefined : startDraft}
              onSelectThread={(id, panelTop) => {
                setMarkPop(null);
                setActiveId(id);
                if (!railPinnedRef.current && panelTop !== undefined) {
                  setCommentPopTop(Math.max(8, panelTop));
                }
              }}
              onHeight={(h) => setViewportHeight(h)}
              onCmdK={reviewState ? undefined : (from, to, mode: CmdKMode, top) => {
                if (historyCompareRef.current !== null) {
                  showToast("请先退出历史对比模式，再使用 Cmd+K");
                  return;
                }
                // both Ask and Edit stay in the preview: the edit becomes a word-level review when it finishes
                setCmdk({ ...CMDK_IDLE, sessionId: ++cmdkSessionIdRef.current, open: true, from, to, mode, top });
              }}
            />
            {cmdk.open && cmdkPanel}
            {!reviewState && markCard}
            {!reviewState && floatingComment}
            {markDock}
            {reviewState && (
              <div className="ds-review-bar ds-review-inline" role="region" aria-label="修改审阅">
                <span className="ds-review-title">
                  {reviewState.source === "external" ? "外部修改" : "AI 修改建议"} · {pendingUnits.length ? `第 ${Math.min(reviewIndex + 1, pendingUnits.length)} / ${pendingUnits.length} 处待审` : "已审完"}
                </span>
                <span className="ds-spacer" />
                <button type="button" className="ds-btn ds-icon-btn" aria-label="上一处" title="上一处" disabled={reviewIndex <= 0 || !pendingUnits.length} onClick={() => setReviewIndex((i) => Math.max(0, i - 1))}>
                  ‹
                </button>
                <button type="button" className="ds-btn ds-icon-btn" aria-label="下一处" title="下一处" disabled={reviewIndex >= pendingUnits.length - 1} onClick={() => setReviewIndex((i) => Math.min(pendingUnits.length - 1, i + 1))}>
                  ›
                </button>
                <button
                  type="button"
                  className="ds-btn ds-btn-accept"
                  disabled={pendingUnits.length === 0 || finishingReview}
                  title="接受全部剩余修改并立即完成合并"
                  onClick={() => decideAll("accepted")}
                >
                  全部接受
                </button>
                <button
                  type="button"
                  className="ds-btn ds-btn-reject"
                  disabled={pendingUnits.length === 0 || finishingReview}
                  title="放弃全部剩余修改并立即恢复原文"
                  onClick={() => decideAll("rejected")}
                >
                  全部放弃
                </button>
                {pendingUnits.length === 0 && (
                  <button type="button" className="ds-btn ds-btn-primary" disabled={finishingReview} onClick={() => void finishReview()}>
                    {finishingReview ? "保存中…" : "重试保存"}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        {historyOpen && !railVisible && historySupported && (
          <HistoryPanel
            snapshots={historySnapshots}
            loading={historyLoading}
            busy={historyBusy}
            error={historyError}
            activeSnapshotId={historyCompare?.snapshot.id ?? null}
            currentBaselineHash={baselineHash}
            texProjectFileCount={kind === "tex" ? texProject?.projectFiles.length ?? 0 : 0}
            onSelect={(snap) => void enterHistoryCompare(snap)}
            onCreateMilestone={handleCreateMilestone}
            onTogglePin={handleTogglePin}
            onRenameLabel={handleRenameLabel}
            onSendDiff={sendHistoryDiffToAi}
            onDistillPreferences={() => {
              const path = fileRef.current;
              const prompt = [
                "请帮我复盘近期积累的人类手改记录，提炼一份简洁可复用的「个人写作偏好与去 AI 味准则」（供后续写作参考）：",
                ...(path ? [`当前文档：${path}`] : []),
                ...(workdir && !workdir.startsWith("playground:") ? [`工作目录：${workdir}`] : []),
                "",
                "请按以下步骤操作：",
                "1. 先调用 `doc_history_edit_pairs` 读取近期高价值的「AI 原稿 → 人类手改」成对修改样本；",
                "2. 同时调用 `marks_list` 查看我标过的「佳作（正样本）」和「AI 味重 / 需重写（负样本）」；",
                "3. 按文体（如中文汇报 / 英文学术论文）归纳出 5–10 条具体、可执行的表达偏好和避坑清单（附 1–2 个前后对照例句），先给我审阅确认，不要直接修改正文。",
              ].join("\n");
              const pointer: ComposerPointer = {
                text: prompt,
                summary: {
                  label: "总结改稿偏好",
                  title: path ?? workdir,
                  detail: "从历史手改 Diff 蒸馏写作规范",
                  body: "调用 doc_history_edit_pairs + marks_list 归纳个人写作偏好",
                },
              };
              if (onCompose) {
                onCompose(pointer);
                showToast("已将「总结改稿偏好」指令插入左侧对话");
              } else {
                void copyToClipboard(prompt, "总结改稿偏好指令");
              }
            }}
            onRefresh={() => void loadHistory()}
            onClose={() => {
              if (historyCompare) exitHistoryCompare();
              setHistoryOpen(false);
            }}
            dockPinned={rightDockPinned && canPinSide}
            canDockPin={canPinSide}
            onToggleDockPin={() => updateRightDockPinned(!rightDockPinned)}
            className={railOverlay ? "ds-rail-overlay" : ""}
          />
        )}
        {railVisible && (
        <CommentRail
          threads={effectiveThreads}
          marks={effectiveMarks}
          anchors={anchors}
          activeId={activeId}
          activeLines={activeLines}
          viewportHeight={viewportHeight}
          workdir={workdir}
          file={file ?? ""}
          author={author}
          onSelect={(id) => setActiveId(id)}
          onReviewSuggestion={file && fileKind(file) === "md" ? (thread, edit) => {
            if (dirtyRef.current || reviewState || review || conflict || cmdk.open) {
              setError("请先保存当前编辑或完成进行中的审阅，再打开这条建议。");
              return;
            }
            const original = getDoc();
            const candidate = proposedDocument(original, thread, edit);
            if (candidate === null) { setError("建议引用的原文已经改变或有多个匹配，请在讨论中重新核对。"); return; }
            setModeTracked("read");
            setRailPinned(false);
            setReviewState({ original, candidate, units: buildReview(original, candidate), accepted: new Set(), rejected: new Set(), source: "candidate", baseHash: baselineHashRef.current });
          } : undefined}
          onReply={async (threadId, body) => {
            const tf = threadFileOf(threadId);
            await mutate(() => adapter.replyComment({ workdir, file: tf, threadId, body, author, role: "human" }));
            if (kind === "tex") void refreshTexAnnotations();
          }}
          onResolve={async (threadId, status, note) => {
            const tf = threadFileOf(threadId);
            await mutate(() => adapter.resolveComment({ workdir, file: tf, threadId, status, resolutionNote: note }));
            if (kind === "tex") void refreshTexAnnotations();
          }}
          onBatchResolve={batchResolve}
          showAiHandled={aiHandledOpen}
          onShowAiHandledChange={setAiHandledOpen}
          archiveOpen={archiveOpen}
          onArchiveOpenChange={setArchiveOpen}
          reviewActive={review !== null || reviewState !== null}
          onHandOff={(ids) => {
            for (const id of ids) sentRoundIdsRef.current.add(id);
            if (railOverlay) setRailPinned(false);
            if (fileRef.current) void ensureWatchedOnSendToAi(fileRef.current);
          }}
          onStartNewRound={() => {
            void autoArchiveRef.current("已自动归档上一轮");
          }}
          onAddFileNote={async (body) => {
            await mutate(() => adapter.addComment({ workdir, file: file ?? "", scope: "file", body, author, role: "human" }));
            if (kind === "tex") void refreshTexAnnotations();
          }}
          onEditMessage={async (threadId, messageId, body) => {
            const tf = threadFileOf(threadId);
            await mutate(() => adapter.editMessage({ workdir, file: tf, threadId, messageId, body }));
            if (kind === "tex") void refreshTexAnnotations();
          }}
          onDeleteMessage={async (threadId, messageId) => {
            try {
              const tf = threadFileOf(threadId);
              const res = await adapter.deleteMessage({ workdir, file: tf, threadId, messageId });
              if (tf === fileRef.current) {
                const nextDoc = res.updatedDocText ?? getDoc();
                if (res.updatedDocText) replaceDoc(res.updatedDocText);
                applyThreads(res.threads, nextDoc);
              }
              if (kind === "tex") void refreshTexAnnotations();
              // the whole thread went away → restore the thread; otherwise restore just this message
              if (res.removedThread) return { thread: res.removedThread };
              return { message: res.deletedMessage };
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e));
              return null;
            }
          }}
          onRestoreMessage={async (thread, message) => {
            await mutate(() => adapter.restoreMessage({ workdir, file: thread.file || file || "", thread, message }));
            if (kind === "tex") void refreshTexAnnotations();
          }}
          onDeleteThread={async (threadId) => {
            try {
              const tf = threadFileOf(threadId);
              const res = await adapter.deleteThread({ workdir, file: tf, threadId });
              if (tf === fileRef.current) {
                const nextDoc = res.updatedDocText ?? getDoc();
                if (res.updatedDocText) replaceDoc(res.updatedDocText);
                applyThreads(res.threads, nextDoc);
              }
              if (kind === "tex") void refreshTexAnnotations();
              if (activeId === threadId) setActiveId(null);
              return res.removed;
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e));
              return null;
            }
          }}
          onRestoreThread={async (thread) => {
            await mutate(() => adapter.restoreThread({ workdir, file: thread.file || file || "", thread }));
            if (kind === "tex") void refreshTexAnnotations();
          }}
          revision={baselineHash}
          humanEdits={humanEditsSummary}
          onCompose={(pointer) => {
            if (onCompose) onCompose(pointer);
            else void navigator.clipboard?.writeText(pointer.text);
          }}
          onSuggest={(pointer) => {
            if (onCompose) onCompose(pointer);
          }}
          draft={draftSnap.draft}
          draftY={draftY}
          draftDraftText={draftCtl.current?.snapshot.text ?? draftSnap.text}
          draftSubmitting={draftSnap.submitting}
          draftError={draftSnap.error}
          onDraftText={(t) => draftCtl.current?.setTextSilent(t)}
          onDraftComposingChange={(c) => {
            draftComposingRef.current = c;
          }}
          onDraftSubmit={() => void submitDraft()}
          onDraftCancel={cancelDraft}
          pinned={rightDockPinned && canPinSide}
          canPin={canPinSide}
          onTogglePin={() => updateRightDockPinned(!rightDockPinned)}
          onClose={() => setRailPinned(false)}
          className={railOverlay ? "ds-rail-overlay" : ""}
        />
        )}
      </div>
      {toast && (
        <div className="ds-toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  );
});

/** Kind picker (one-click grouped popup for new marks) & edit card (existing mark). */
function MarkCard(props: {
  top: number;
  kind: MarkKind;
  note: string;
  excerpt: string;
  existing: boolean;
  originalQuote?: string;
  pending: boolean;
  candidate?: string;
  onReselect?(): void;
  onConfirmLocation?(kind: MarkKind, note: string): void;
  busy: boolean;
  error: string | null;
  onClose(): void;
  onSave(kind: MarkKind, note: string): void;
  onRemove?(): void;
}) {
  const [kind, setKind] = useState<MarkKind>(props.kind);
  const [note, setNote] = useState(props.note);
  useEffect(() => { setKind(props.kind); setNote(props.note); }, [props.kind, props.note]);
  const dirty = !props.existing || kind !== props.kind || note !== props.note;
  const shortcuts: Record<MarkKind, string> = {
    keep: "⌘⇧1",
    like: "⌘⇧2",
    note: "⌘⇧3",
    ai_tone: "⌘⇧4",
    rewrite: "⌘⇧5",
  };
  const renderOption = (k: MarkKind) => (
    <button
      key={k}
      type="button"
      role={props.existing ? "radio" : "menuitem"}
      aria-checked={props.existing ? kind === k : undefined}
      disabled={props.busy}
      className={`ds-mark-opt ds-mark-${k}${props.existing && kind === k ? " ds-on" : ""}`}
      onClick={() => {
        if (!props.existing) {
          // One-click instant mark for new selections (zero typing required; optional note respected if already typed)
          props.onSave(k, note);
        } else {
          setKind(k);
        }
      }}
    >
      <span className="ds-mark-swatch" />
      <span className="ds-mark-opt-body">
        <span className="ds-mark-opt-label">{MARK_LABELS[k]}</span>
        <span className="ds-mark-opt-hint">{MARK_MEANINGS[k]}</span>
      </span>
      <span className="ds-mark-opt-key">{shortcuts[k]}</span>
    </button>
  );
  return (
    <div
      className="ds-markcard"
      style={{ top: `clamp(8px, ${props.top}px, max(8px, calc(100% - 400px)))` }}
      role="dialog"
      aria-label={props.existing ? "编辑标记" : "选择荧光笔标记"}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (CommentDraftController.isComposing(e)) return;
        if (CommentDraftController.isCancelShortcut(e)) {
          e.preventDefault();
          props.onClose();
          return;
        }
        if (e.key === "Escape" && !CommentDraftController.isTextInputTarget(e.target)) {
          e.preventDefault();
          props.onClose();
        }
      }}
    >
      <div className="ds-markcard-title">
        <span>{props.existing ? "编辑标记" : "选择标记（单击即标）"}</span>
        <span className="ds-spacer" />
        <button type="button" className="ds-btn ds-icon-btn" aria-label="关闭" onClick={props.onClose}>✕</button>
      </div>
      <div className="ds-markcard-group-label">待改（发给 AI 批量重写）</div>
      <div className="ds-markcard-list" role={props.existing ? "radiogroup" : "menu"} aria-label="待改型标记">
        {ACTIONABLE_MARK_KINDS.map(renderOption)}
      </div>
      <div className="ds-markcard-sep" role="separator" />
      <div className="ds-markcard-group-label">参考信号（风格与保护）</div>
      <div className="ds-markcard-list" role={props.existing ? "radiogroup" : "menu"} aria-label="参考型标记">
        {REFERENCE_MARK_KINDS.map(renderOption)}
      </div>
      {props.existing && (
        <>
          {props.originalQuote && props.originalQuote !== props.excerpt && <div className="ds-markcard-excerpt" title={props.originalQuote}>最初标记 · {props.originalQuote}</div>}
          <div className="ds-markcard-excerpt" title={props.excerpt}>{props.pending ? `上次关联 · ${props.excerpt}` : props.excerpt}</div>
          {props.pending && <div className="ds-markcard-excerpt" title={props.candidate}>{props.candidate ? `候选文字 · ${props.candidate}` : "找不到合适的候选文字。"}</div>}
          {props.onReselect && <button type="button" className="ds-btn" disabled={props.busy} onClick={props.onReselect}>重新选择文字</button>}
        </>
      )}
      <input
        className="ds-markcard-note"
        value={note}
        aria-label="标记理由（可选）"
        placeholder={props.existing ? "一句话理由（可选，AI 会参考）" : "可选：先写一句话理由，再点上方类型即标"}
        maxLength={500}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => {
          if (CommentDraftController.isComposing(e)) return;
          if (CommentDraftController.isCancelShortcut(e)) {
            e.preventDefault();
            e.stopPropagation();
            props.onClose();
            return;
          }
          if (e.key === "Enter" && !props.busy) {
            if (props.onConfirmLocation) props.onConfirmLocation(kind, note);
            else if (props.existing && dirty) props.onSave(kind, note);
            else if (!props.existing) props.onSave("ai_tone", note);
          }
        }}
      />
      {props.error && <div className="ds-markcard-error">{props.error}</div>}
      {props.existing && (
        <div className="ds-markcard-actions">
          <button type="button" className="ds-btn ds-btn-danger" disabled={props.busy} onClick={props.onRemove}>移除标记</button>
          <span className="ds-spacer" />
          <button type="button" className="ds-btn" onClick={props.onClose}>取消</button>
          {props.onConfirmLocation && <button type="button" className="ds-btn ds-btn-primary" disabled={props.busy} onClick={() => props.onConfirmLocation?.(kind, note)}>确认关联</button>}
          <button type="button" className={props.onConfirmLocation ? "ds-btn" : "ds-btn ds-btn-primary"} disabled={props.busy || !dirty} onClick={() => props.onSave(kind, note)}>
            {props.busy ? "保存中…" : "保存"}
          </button>
        </div>
      )}
    </div>
  );
}
