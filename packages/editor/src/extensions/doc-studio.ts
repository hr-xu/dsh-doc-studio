/**
 * The single-core editor factory: one CodeMirror 6 instance whose language,
 * live-preview and read-only behaviour are switched through Compartments so
 * `.md` Live / Source and `.tex` never remount (no flicker).
 */
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { Compartment, EditorState, Facet, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { searchKeymap } from "@codemirror/search";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxHighlighting } from "@codemirror/language";
import { assetUrlResolver, markdownLivePreview, mdHighlightStyle } from "./md-live-preview.js";
import { texMode } from "./tex-mode.js";
import { commentsExtension, commentsHandlers, type CommentsHandlers } from "./comments.js";
import { marksExtension, marksHandlers, type MarksHandlers } from "./marks.js";
import { MergeDiffController, type MergeDiffOptions } from "./merge-diff.js";
import { cmdKHandlers, cmdKKeymap } from "./cmd-k.js";

export type EditorMode = "live" | "source";
export type DocKind = "md" | "tex";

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
      studioTheme,
      EditorView.lineWrapping,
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
    getDoc: () => view.state.doc.toString(),
    destroy: () => view.destroy(),
  };
}
