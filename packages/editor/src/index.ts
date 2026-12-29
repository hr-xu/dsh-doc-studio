/**
 * @dsh-doc-studio/editor
 *
 * Pure front-end, single-core CodeMirror 6 editor package. No DSH imports here:
 * the Web client (`src/client`) wraps it for the DSH slots, the Vite playground
 * drives it with an in-memory adapter.
 */
export { EDITOR_VERSION } from "./version.js";

// model
export type {
  TextQuoteAnchor,
  CommentMessage,
  CommentThread,
  ResolvedRange,
  StorageMode,
  DocPayload,
  FileListPayload,
  AddCommentInput,
  ReplyInput,
  ResolveInput,
  ThreadMutationResult,
  DocStudioAdapter,
  ComposerPointer,
  SyncWatchInput,
  SyncState,
  SyncResolveInput,
  SyncResolveResult,
  StudioEvent,
  UploadAssetInput,
  UploadAssetResult,
} from "./types.js";
export { isSupportedFile, fileKind } from "./types.js";

// anchoring
export { buildAnchor, resolveAnchor, fuzzyResolve, resolveThreads, lineAt, ANCHOR_CONTEXT, FUZZY_TOLERANCE } from "./anchor.js";

// external-change review + sync
export { MergeDiffController, MergeDecisionAnnotation, acceptAllChunks, rejectAllChunks, nextDiffChunk, prevDiffChunk, remainingChunks } from "./extensions/merge-diff.js";
export type { MergeDiffOptions, ResolveProgress } from "./extensions/merge-diff.js";
export { merge3 } from "./merge3.js";
export { InlineEditSession, cmdKKeymap, cmdKHandlers, contextWindows, CMD_K_USER_EVENT, CONTEXT_LINES, EDIT_FLUSH_INTERVAL_MS } from "./extensions/cmd-k.js";
export type { InlineRun, InlineSessionPhase, InlineEditSessionSnapshot, InlineEditSessionDeps, CmdKHandlers } from "./extensions/cmd-k.js";
export { CommentRail } from "./components/CommentRail.js";
export type { CommentRailProps } from "./components/CommentRail.js";
export { HistoryPanel } from "./components/HistoryPanel.js";
export type { HistoryPanelProps } from "./components/HistoryPanel.js";
export type {
  SnapshotReason,
  SnapshotEntry,
  MilestoneGroup,
  HistorySnapshotPayload,
  HistoryRestoreInput,
  HistoryRestoreResult,
  HistoryExportResult,
  FileRevealInput,
  FileRevealResult,
  WatchlistManifest,
  WatchedItemStatus,
  WatchlistDirSummary,
  WatchlistState,
} from "./types.js";
export { isAgentHandledThread, sortThreadsForDisplay, partitionThreads, visibleEditorThreads, previousRoundThreadIds, normalizeWheelDeltaY } from "./thread-state.js";
export type { PartitionedThreads } from "./thread-state.js";
export { CmdKPanel } from "./components/CmdKPanel.js";
export type { CmdKPanelProps, CmdKMode } from "./components/CmdKPanel.js";
export { MarkdownLite } from "./components/MarkdownLite.js";
export { buildDomSourceMap, DRAFT_HIGHLIGHT } from "./components/ReadOnlyView.js";
export { resolveRenderedSelectionToSource, visibleMap, visibleCharsOfLine, isTableSeparator } from "./markdown-source-map.js";
export { buildLivePreview, livePreviewField, renderMermaid, scopeMermaidSvg } from "./extensions/md-live-preview.js";
export {
  BoundedLruCache,
  katexHtmlCache,
  mermaidSvgCache,
  tableHtmlCache,
  widgetMetricsCache,
  macroSignature,
  shortHashKey,
  scopeSvgIds,
} from "./render-cache.js";
export type { CacheStats, WidgetMetrics } from "./render-cache.js";
export {
  clampPdfDpr,
  estimatePdfCanvasBytes,
  PdfPriorityQueue,
  PdfResidencyManager,
  DEFAULT_MAX_RESIDENT_PAGES,
  DEFAULT_MAX_RESIDENT_BYTES,
  DEFAULT_MAX_TEXT_PAGES,
  DEFAULT_MAX_SINGLE_PAGE_PIXELS,
} from "./pdf-perf.js";
export type { PriorityTaskHandle, PdfResidencyConfig, PdfWindowPlanInput, PdfWindowPlan } from "./pdf-perf.js";
export {
  MAX_IMAGE_UPLOAD_BYTES,
  MAX_FALLBACK_LINE_CHARS,
  MAX_IMAGE_TOKEN_CHARS,
  MAX_FALLBACK_IMAGES_PER_LINE,
  parseMarkdownImageDest,
  looksLikeImageSrc,
  parseSafeImageSizing,
  parseSafeWidthHint,
  buildSafeImageStyle,
  parseHtmlImgTag,
  matchMarkdownImageAt,
  matchHtmlImgAt,
  scanFallbackImagesOnLine,
  isSupportedImageFile,
  hasDragImageCandidate,
  inspectDroppedFiles,
  extractPastedImageFiles,
  extractDroppedImageFiles,
  computeTexImagePath,
  isTexEngineUnsafeImageExt,
  buildInsertedImageSnippet,
} from "./image-syntax.js";
export type { ParsedHtmlImg, FallbackImageMatch } from "./image-syntax.js";
export { buildMathDecorations } from "./extensions/math-preview.js";
export { showFloatingMenu, pointerHandlers } from "./extensions/comments.js";
export { marksExtension, marksField, marksInRange, setMarksEffect, setActiveMarkEffect, marksHandlers, applyMarkKind } from "./extensions/marks.js";
export type { MarkEntry, MarkTarget, MarksHandlers } from "./extensions/marks.js";
export { MARK_KINDS, ACTIONABLE_MARK_KINDS, REFERENCE_MARK_KINDS, isActionableMarkKind, MARK_LABELS, MARK_MEANINGS } from "./types.js";
export type { Mark, MarkKind, MarkMutationResult, SetMarkInput, RemoveMarkInput, InlineMarkRef } from "./types.js";
export type { FloatingMenuItem } from "./extensions/comments.js";
export { isRailOverlay, RAIL_DOCK_MIN_WIDTH } from "./components/DocStudioView.js";
export { WorkbenchSidebar, SidebarIcon, WatchIcon, buildFileTree, sortWatchedItems, buildMultiFilePointer } from "./components/WorkbenchSidebar.js";
export type { WorkbenchSidebarProps, TreeDirNode, TreeFileNode } from "./components/WorkbenchSidebar.js";
export type { ReviewState } from "./components/DocStudioView.js";
export { buildReview, applyReview, reviewMarkdown, wordSegments, splitBlocks, cleanupInlineSegments } from "./review-model.js";
export type { ReviewUnit, ReviewUnitMode, Segment, DocBlock, BlockKind } from "./review-model.js";
export { pointAtRaw } from "./components/ReadOnlyView.js";
export { renderMarkdownHtml } from "./components/ReadOnlyView.js";
export { mockInlineAnswer } from "./api.js";
export type { Merge3Result } from "./merge3.js";
export { parseSseFrames, subscribeSse } from "./sse.js";
export type { SseFrame, SseSubscribeOptions } from "./sse.js";

// adapters
export { createHttpAdapter, createMockAdapter, detectAdapter } from "./api.js";
export type { HttpAdapterOptions, MockAdapterExtras, MockDocStudioAdapter } from "./api.js";

// extensions
export { createDocStudioEditor, studioTheme } from "./extensions/doc-studio.js";
export type { DocStudioEditor, DocStudioEditorOptions, DocStudioEditorHandlers, PendingImageTarget, TrackedImageRange, EditorMode, DocKind } from "./extensions/doc-studio.js";
export { markdownLivePreview } from "./extensions/md-live-preview.js";
export { texMode } from "./extensions/tex-mode.js";
export { scanMath, renderKatex, mathPreview, MathWidget, envTex } from "./extensions/math-preview.js";
export {
  commentsExtension,
  commentsField,
  commentsHandlers,
  selectionTooltipField,
  setCommentsEffect,
  setActiveCommentEffect,
  setDraftRangeEffect,
  showContextMenu,
  closeContextMenu,
  measureAnchors,
  CAPSULE_BUTTONS,
  CAPSULE_FLIP_PX,
} from "./extensions/comments.js";
export type { CommentEntry, CommentsState, AnchorY, CommentsHandlers, DraftRange, CmdKMode as CommentsCmdKMode } from "./extensions/comments.js";
export { CommentDraftController } from "./comment-draft.js";
export type { PendingDraft, DraftSnapshot, DraftControllerDeps } from "./comment-draft.js";

// components
export { DocStudioView } from "./components/DocStudioView.js";
export type { DocStudioViewProps, DocStudioViewHandle, ViewMode } from "./components/DocStudioView.js";
export { ReadOnlyView } from "./components/ReadOnlyView.js";
export { layoutRail } from "./components/rail-layout.js";
export type { RailItem, RailLayout } from "./components/rail-layout.js";

// composer pointer
export { buildPointer, buildPointerPrompt } from "./pointer.js";
export { loadInlineModelPreference, saveInlineModelPreference, sameModel, modelLabel } from "./inline-model-preference.js";
export type { InlineModelPreference } from "./inline-model-preference.js";
export type { InlineModelRef, InlineModelsResult, InlineEditInput, InlineEditCallbacks, InlineEditMeta } from "./types.js";
export { ModelPicker } from "./components/CmdKPanel.js";
export type { ModelPickerProps } from "./components/CmdKPanel.js";

// samples (playground / tests)
export {
  SAMPLE_MD,
  SAMPLE_TEX,
  SAMPLE_MD_PATH,
  SAMPLE_TEX_PATH,
  SAMPLE_FILES,
  PRESET_THREADS,
  PLAYGROUND_WORKDIR,
  createMockStore,
} from "./samples.js";
export type { MockStore } from "./samples.js";
