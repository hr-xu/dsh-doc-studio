/**
 * The single-core editor factory: one CodeMirror 6 instance whose language,
 * live-preview and read-only behaviour are switched through Compartments so
 * `.md` Live / Source and `.tex` never remount (no flicker).
 */
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { Compartment, EditorState, Facet, StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { searchKeymap } from "@codemirror/search";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxHighlighting } from "@codemirror/language";
import { assetUrlResolver, markdownLivePreview, mdHighlightStyle } from "./md-live-preview.js";
import { extractPastedImageFiles, hasDragImageCandidate, inspectDroppedFiles } from "../image-syntax.js";
import { texMode } from "./tex-mode.js";
import { commentsExtension, commentsHandlers, type CommentsHandlers } from "./comments.js";
import { marksExtension, marksHandlers, type MarksHandlers } from "./marks.js";
import { MergeDiffController, type MergeDiffOptions } from "./merge-diff.js";
import { cmdKHandlers, cmdKKeymap } from "./cmd-k.js";

export type EditorMode = "live" | "source";
export type DocKind = "md" | "tex";

export interface PendingImageTarget {
  from: number;
  to: number;
  skippedCount?: number;
}

export interface TrackedImageRange {
  from: number;
  to: number;
  /** True if an edit touched the interior of a non-empty original selection while uploading. */
  touched: boolean;
}

const addPendingImageAnchorEffect = StateEffect.define<{ id: number; from: number; to: number }>();
const removePendingImageAnchorEffect = StateEffect.define<number>();

const pendingImageAnchorsField = StateField.define<ReadonlyMap<number, TrackedImageRange>>({
  create: () => new Map(),
  update(value, tr) {
    let next: Map<number, TrackedImageRange> | null = null;
    if (tr.docChanged && value.size > 0) {
      next = new Map();
      for (const [id, entry] of value) {
        let touched = entry.touched;
        if (!touched && entry.from < entry.to) {
          tr.changes.iterChangedRanges((fromA, toA) => {
            if (fromA < entry.to && toA > entry.from) touched = true;
          });
        }
        const from = tr.changes.mapPos(entry.from, 1);
        const to = entry.from === entry.to ? from : Math.max(from, tr.changes.mapPos(entry.to, -1));
        next.set(id, { from, to, touched });
      }
    }
    for (const effect of tr.effects) {
      if (effect.is(addPendingImageAnchorEffect)) {
        if (!next) next = new Map(value);
        next.set(effect.value.id, { from: effect.value.from, to: effect.value.to, touched: false });
      } else if (effect.is(removePendingImageAnchorEffect)) {
        if (value.has(effect.value) || next?.has(effect.value)) {
          if (!next) next = new Map(value);
          next.delete(effect.value);
        }
      }
    }
    return next ?? value;
  },
});

export interface DocStudioEditorHandlers extends CommentsHandlers {
  /** Zero-allocation per-keystroke notification (avoids calling `doc.toString()` on every edit). */
  onDocMutated?: () => void;
  onDocChanged?: (doc: string) => void;
  onSave?: () => void;
  /** Mod+K over `from..to` (or the current line). */
  onCmdK?(from: number, to: number, mode?: "edit" | "ask"): void;
  /** Esc while the Cmd+K panel owns the keyboard; return true when consumed. */
  onCmdKEscape?(): boolean;
  /** Mod+Enter while an inline edit is pending; return true when consumed. */
  onCmdKConfirm?(): boolean;
  isCmdKBusy?(): boolean;
  /** Pasted or dropped image files to save into `<doc-dir>/.assets/` and insert at the captured target range. */
  onPasteOrDropImages?(files: File[], target: PendingImageTarget): void;
}

export const editorHandlers = Facet.define<DocStudioEditorHandlers, DocStudioEditorHandlers>({
  combine: (values) => values[values.length - 1] ?? {},
});

export const studioTheme = EditorView.theme({
  "&": { height: "100%", fontSize: "var(--ds-font-size, 15px)", backgroundColor: "transparent" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "var(--dsw-font-family, var(--ds-font-family))",
    lineHeight: "var(--ds-line-height, 1.78)",
    overflow: "auto",
  },
  ".cm-content": { padding: "var(--ds-content-padding, 16px 10px 40vh 30px)", caretColor: "var(--dsw-alias-brand-primary, #1f2328)" },
  ".cm-line": { padding: "0 4px" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": {
    backgroundColor: "var(--dsw-alias-bg-document-selection, rgba(59,130,246,.28))",
  },
  ".cm-activeLine": { backgroundColor: "transparent" },
  ".cm-cursor": { borderLeftColor: "var(--dsw-alias-brand-primary, #1f2328)" },
  ".cm-foldGutter .cm-gutterElement": { padding: "0 2px", color: "var(--dsw-alias-label-tertiary, #8a8f98)" },
});

export interface DocStudioEditorOptions {
  doc: string;
  kind: DocKind;
  mode: EditorMode;
  readOnly?: boolean;
  handlers?: DocStudioEditorHandlers;
  /** Highlighter-mark reactions (kind picker, mark card). */
  markHandlers?: MarksHandlers;
  /** Resolve relative or local absolute image paths for Live Preview rendering. */
  resolveAssetUrl?: (src: string) => string | null;
}

export interface DocStudioEditor {
  view: EditorView;
  /** External-change review (unifiedMergeView) mounted on its own Compartment. */
  mergeDiff: MergeDiffController;
  setMode(mode: EditorMode): void;
  setKind(kind: DocKind): void;
  setReadOnly(readOnly: boolean): void;
  /** Temporarily lock editing (inline-edit run in progress). */
  setLocked(locked: boolean): void;
  /** Track a paste/drop target range across document edits while an async upload runs. */
  trackPendingImageRange(from: number, to: number): number;
  readPendingImageRange(id: number): TrackedImageRange | null;
  clearPendingImageRange(id: number): void;
  getDoc(): string;
  destroy(): void;
}

function languageFor(kind: DocKind, mode: EditorMode): Extension {
  if (kind === "tex") return texMode();
  if (mode === "live") return markdownLivePreview();
  return [markdown({ base: markdownLanguage }), syntaxHighlighting(mdHighlightStyle)];
}

function readOnlyExt(): Extension {
  return [EditorState.readOnly.of(true), EditorView.editable.of(false)];
}

export interface DocStudioEditorOptionsExtra {
  mergeDiff?: Omit<MergeDiffOptions, never>;
}

export function createDocStudioEditor(parent: HTMLElement, options: DocStudioEditorOptions & DocStudioEditorOptionsExtra): DocStudioEditor {
  const lang = new Compartment();
  const readOnly = new Compartment();
  const merge = new Compartment();
  const lock = new Compartment();
  let mergeDiff: MergeDiffController | null = null;
  let kind = options.kind;
  let mode = options.mode;
  const handlers = (): DocStudioEditorHandlers => options.handlers ?? {};
  const markHandlers = (): MarksHandlers => options.markHandlers ?? {};
  const state = EditorState.create({
    doc: options.doc,
    extensions: [
      history(),
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
      keymap.of([
        {
          key: "Mod-s",
          run: () => {
            handlers().onSave?.();
            return true;
          },
        },
      ]),
      commentsHandlers.computeN([], () => [handlers()]),
      commentsExtension(),
      marksHandlers.computeN([], () => [markHandlers()]),
      marksExtension(),
      assetUrlResolver.of(options.resolveAssetUrl ?? null),
      cmdKKeymap(),
      cmdKHandlers.computeN([], () => [
        {
          onTrigger: (from, to, mode) => handlers().onCmdK?.(from, to, mode),
          onEscape: () => handlers().onCmdKEscape?.() ?? false,
          onConfirm: () => handlers().onCmdKConfirm?.() ?? false,
          isBusy: () => handlers().isCmdKBusy?.() ?? false,
        },
      ]),
      lock.of([]),
      pendingImageAnchorsField,
      studioTheme,
      EditorView.lineWrapping,
      EditorView.domEventHandlers({
        paste(event, view) {
          if (view.state.readOnly) return false;
          const h = handlers().onPasteOrDropImages;
          if (!h) return false;
          const images = extractPastedImageFiles(event.clipboardData);
          if (images.length === 0) return false;
          event.preventDefault();
          const sel = view.state.selection.main;
          h(images, { from: sel.from, to: sel.to });
          return true;
        },
        dragover(event, view) {
          if (view.state.readOnly) return false;
          if (!handlers().onPasteOrDropImages) return false;
          if (!hasDragImageCandidate(event.dataTransfer)) return false;
          event.preventDefault();
          try {
            if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
          } catch {
            // ignore read-only dropEffect in synthetic test events
          }
          return true;
        },
        drop(event, view) {
          if (view.state.readOnly) return false;
          const h = handlers().onPasteOrDropImages;
          if (!h) return false;
          const { images, skippedCount } = inspectDroppedFiles(event.dataTransfer);
          if (images.length === 0) return false;
          event.preventDefault();
          let pos = view.state.selection.main.head;
          if (typeof view.posAtCoords === "function" && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
            try {
              const hit = view.posAtCoords({ x: event.clientX, y: event.clientY });
              if (typeof hit === "number" && Number.isFinite(hit)) pos = hit;
            } catch {
              // fall back to current cursor offset if layout coords cannot be measured
            }
          }
          h(images, { from: pos, to: pos, ...(skippedCount > 0 ? { skippedCount } : {}) });
          return true;
        },
      }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const h = handlers();
          h.onDocMutated?.();
          if (h.onDocChanged) h.onDocChanged(update.state.doc.toString());
        }
        mergeDiff?.handleUpdate(update);
      }),
      merge.of([]),
      lang.of(languageFor(kind, mode)),
      readOnly.of(options.readOnly ? readOnlyExt() : []),
    ],
  });
  const view = new EditorView({ parent, state });
  const reconfigure = () => view.dispatch({ effects: lang.reconfigure(languageFor(kind, mode)) });
  mergeDiff = new MergeDiffController(view, merge, options.mergeDiff);
  let nextPendingImageId = 1;
  return {
    view,
    mergeDiff,
    setMode(next) {
      if (next === mode) return;
      mode = next;
      reconfigure();
    },
    setKind(next) {
      if (next === kind) return;
      kind = next;
      reconfigure();
    },
    setReadOnly(value) {
      view.dispatch({ effects: readOnly.reconfigure(value ? readOnlyExt() : []) });
    },
    setLocked(value) {
      view.dispatch({ effects: lock.reconfigure(value ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []) });
    },
    trackPendingImageRange(from, to) {
      const id = nextPendingImageId++;
      const docLen = view.state.doc.length;
      const safeFrom = Math.max(0, Math.min(docLen, from));
      const safeTo = Math.max(safeFrom, Math.min(docLen, to));
      view.dispatch({ effects: addPendingImageAnchorEffect.of({ id, from: safeFrom, to: safeTo }) });
      return id;
    },
    readPendingImageRange(id) {
      return view.state.field(pendingImageAnchorsField, false)?.get(id) ?? null;
    },
    clearPendingImageRange(id) {
      if (view.state.field(pendingImageAnchorsField, false)?.has(id)) {
        view.dispatch({ effects: removePendingImageAnchorEffect.of(id) });
      }
    },
    getDoc: () => view.state.doc.toString(),
    destroy: () => view.destroy(),
  };
}
