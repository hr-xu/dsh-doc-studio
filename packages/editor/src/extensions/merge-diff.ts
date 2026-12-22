/**
 * External-change red/green review built on `@codemirror/merge#unifiedMergeView`.
 *
 * One `Compartment` per editor: `enter(original)` mounts the merge view with the
 * approved baseline as `original` and the disk text as `doc`; every human
 * Accept/Reject decision is detected (programmatic chunk transactions carry no
 * `Transaction.userEvent`, typing/paste always do) and reported through
 * `onProgress({ content, baselineContent, remainingChunks })` so the host can
 * write the decision back to disk (Reject ⇒ disk reverts to human-approved text).
 * `remainingChunks === 0` ⇒ the controller leaves review mode.
 */
import { Annotation, ChangeSet, Compartment, EditorState, Transaction, type Extension } from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import {
  acceptChunk,
  getChunks,
  getOriginalDoc,
  goToNextChunk,
  goToPreviousChunk,
  rejectChunk,
  unifiedMergeView,
  updateOriginalDoc,
  uncollapseUnchanged,
} from "@codemirror/merge";

export type MergeDiffMode = "external" | "history";

export interface ResolveProgress {
  /** Current working text (`view.state.doc`). */
  content: string;
  /** Comparison baseline (`getOriginalDoc(view.state)`). */
  baselineContent: string;
  /** Chunks still to review. */
  remainingChunks: number;
  /** What the human just did. */
  kind: "accept" | "reject" | "reject-all" | "accept-all";
  /** Which review mode owns this decision. */
  mode: MergeDiffMode;
}

export interface MergeDiffOptions {
  collapseUnchanged?: boolean;
  onProgress?: (progress: ResolveProgress) => void;
  /** Review mode entered / left. */
  onActiveChange?: (active: boolean, remaining: number) => void;
}

export function remainingChunks(state: EditorState): number {
  return getChunks(state)?.chunks.length ?? 0;
}

/** Mount/unmount unifiedMergeView on one editor without remounting it. */
export class MergeDiffController {
  private active = false;
  private mode: MergeDiffMode = "external";
  private lastDoc: string;
  private lastOriginal: string;
  private suppress = false;
  private collapse: boolean;

  constructor(
    readonly view: EditorView,
    /** The compartment the editor already carries (mounted with `[]`). */
    readonly compartment: Compartment,
    private readonly options: MergeDiffOptions = {},
  ) {
    this.collapse = options.collapseUnchanged ?? false;
    this.lastDoc = view.state.doc.toString();
    this.lastOriginal = this.lastDoc;
  }

  /** Feed from the editor's `EditorView.updateListener`; only acts while in review mode. */
  handleUpdate(update: ViewUpdate): void {
    {
      if (!this.active || this.suppress) return;
      const state = update.state;
      const doc = state.doc.toString();
      const original = getOriginalDoc(state).toString();
      if (update.transactions.some((tr) => tr.annotation(ExternalSyncAnnotation) === true)) {
        this.lastDoc = doc;
        this.lastOriginal = original;
        return;
      }
      const remaining = remainingChunks(state);
      let accepted = false;
      let rejected = false;
      let all = false;
      for (const tr of update.transactions) {
        if (tr.annotation(ExternalSyncAnnotation) === true) continue;
        // `@codemirror/merge` tags its own chunk controls: acceptChunk → "accept", rejectChunk → "revert".
        const userEvent = tr.annotation(Transaction.userEvent);
        if (tr.effects.some((e) => e.is(updateOriginalDoc)) || userEvent?.includes("accept")) accepted = true;
        if (tr.docChanged && (userEvent === undefined || userEvent.includes("revert"))) rejected = true;
        if (tr.annotation(MergeDecisionAnnotation) === "all") all = true;
      }
      const changed = (accepted || rejected) && (doc !== this.lastDoc || original !== this.lastOriginal);
      this.lastDoc = doc;
      this.lastOriginal = original;
      if (!changed) {
        if (remaining === 0 && this.active && this.mode === "external") this.exit();
        return;
      }
      const kind: ResolveProgress["kind"] = all ? (accepted ? "accept-all" : "reject-all") : accepted ? "accept" : "reject";
      this.options.onProgress?.({ content: doc, baselineContent: original, remainingChunks: remaining, kind, mode: this.mode });
      if (remaining === 0 && this.mode === "external") this.exit();
    }
  }

  get isActive(): boolean {
    return this.active;
  }

  get currentMode(): MergeDiffMode {
    return this.mode;
  }

  get remaining(): number {
    return remainingChunks(this.view.state);
  }

  get originalText(): string {
    return this.active ? getOriginalDoc(this.view.state).toString() : this.lastOriginal;
  }

  private mergeExtension(): Extension {
    return [
      unifiedMergeView({
        original: this.lastOriginal,
        highlightChanges: true,
        gutter: false,
        allowInlineDiffs: true,
        mergeControls: (type, action) => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.dataset.mergeAction = type;
          btn.className = `ds-chunk-btn ds-chunk-${type}`;
          if (this.mode === "history") {
            btn.textContent = type === "reject" ? "↩ 恢复此块" : "保留当前";
            btn.title = type === "reject" ? "将此处恢复为历史版本内容（暂存，点顶部「应用恢复」落盘）" : "保留当前版本的修改";
          } else {
            btn.textContent = type === "accept" ? "✓ 接受" : "✕ 放弃";
            btn.title = type === "accept" ? "接受此处修改" : "放弃此处修改并恢复原文";
          }
          btn.addEventListener("mousedown", (event) => {
            event.preventDefault();
            event.stopPropagation();
            action(event);
          });
          return btn;
        },
        syntaxHighlightDeletions: false,
        // unchanged text is never collapsed unless the human asks for it
        collapseUnchanged: this.collapse ? { margin: 3, minSize: 4 } : undefined,
      }),
      // Higher precedence than `@codemirror/merge`'s `baseTheme`:
      // 1) Keep chunk controls static & styled as a DSH segmented pill (never overlapping headings).
      // 2) Stacked block diffs (`.cm-deletedChunk` + `.cm-changedLine`) use GitHub/Cursor-style
      //    two-tone soft backgrounds with NO strikethrough or underlines; single-line inline diffs
      //    (`.cm-inlineChangedLine`) keep crisp inline strikethrough + green underline.
      EditorView.theme({
        ".cm-deletedChunk": {
          position: "relative",
          zIndex: "3",
          padding: "7px 8px 6px 10px",
          margin: "0",
          borderLeft: "2.5px solid color-mix(in srgb, var(--ds-danger, #dc2626) 52%, transparent)",
          borderRadius: "6px 6px 0 0",
          backgroundColor: "color-mix(in srgb, var(--ds-danger, #dc2626) 6%, transparent)",
        },
        ".cm-deletedChunk:has(.cm-deletedLine)::before": {
          content: this.mode === "history" ? '"历史版本"' : '"原文"',
          position: "absolute",
          top: "7px",
          left: "10px",
          padding: "0 6px",
          borderRadius: "999px",
          fontSize: "10.5px",
          fontWeight: "600",
          lineHeight: "17px",
          letterSpacing: "0.02em",
          color: "var(--ds-danger, #dc2626)",
          backgroundColor: "color-mix(in srgb, var(--ds-danger, #dc2626) 13%, transparent)",
          pointerEvents: "none",
          userSelect: "none",
        },
        ".cm-deletedChunk:has(> .cm-chunkButtons:only-child)": {
          padding: "4px 0 2px",
          margin: "0",
          backgroundColor: "transparent",
          borderLeftColor: "transparent",
        },
        ".cm-deletedChunk .cm-deletedLine, .cm-deletedChunk .cm-deletedLine del": {
          textDecoration: "none",
          backgroundColor: "transparent",
          color: "var(--dsw-alias-label-secondary, #5c6370)",
        },
        "&.cm-merge-b .cm-deletedChunk .cm-deletedText, .cm-deletedChunk .cm-deletedText": {
          textDecoration: "none",
          background: "color-mix(in srgb, var(--ds-danger, #dc2626) 16%, transparent)",
          color: "var(--dsw-alias-label-primary, #14171f)",
          borderRadius: "3px",
          padding: "0 1px",
        },
        "&.cm-merge-b .cm-changedLine": {
          backgroundColor: "color-mix(in srgb, var(--ds-success, #16a34a) 6.5%, transparent)",
          borderLeft: "2.5px solid color-mix(in srgb, var(--ds-success, #16a34a) 55%, transparent)",
          paddingLeft: "8px",
        },
        "&.cm-merge-b .cm-changedLine .cm-changedText": {
          textDecoration: "none",
          background: "color-mix(in srgb, var(--ds-success, #16a34a) 16%, transparent)",
          borderRadius: "3px",
          padding: "0 1px",
        },
        "&.cm-merge-b .cm-inlineChangedLine": {
          backgroundColor: "color-mix(in srgb, var(--ds-success, #16a34a) 4%, transparent)",
          borderLeft: "2.5px solid color-mix(in srgb, var(--ds-accent, #4176e6) 45%, transparent)",
          paddingLeft: "8px",
        },
        "&.cm-merge-b .cm-inlineChangedLine .cm-deletedText": {
          textDecoration: "line-through dashed",
          textDecorationColor: "color-mix(in srgb, var(--ds-danger, #dc2626) 65%, transparent)",
          background: "color-mix(in srgb, var(--ds-danger, #dc2626) 11%, transparent)",
          color: "var(--dsw-alias-label-secondary, #61666b)",
          borderRadius: "3px",
          padding: "0 2px",
        },
        "&.cm-merge-b .cm-inlineChangedLine .cm-changedText": {
          background: "color-mix(in srgb, var(--ds-success, #16a34a) 13%, transparent)",
          textDecoration: "underline",
          textDecorationColor: "color-mix(in srgb, var(--ds-success, #16a34a) 65%, transparent)",
          textDecorationThickness: "1.5px",
          textUnderlineOffset: "3px",
          borderRadius: "3px",
          padding: "0 1px",
        },
        ".cm-deletedChunk .cm-chunkButtons": {
          position: "static",
          insetInlineEnd: "auto",
          display: "flex",
          width: "fit-content",
          marginLeft: "auto",
          marginBottom: "4px",
          padding: "0",
          borderRadius: "8px",
          overflow: "hidden",
          border: "0.5px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1))",
          background: "color-mix(in srgb, var(--dsw-alias-bg-layer-1, #fff) 94%, transparent)",
          boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
          fontFamily: "var(--dsw-font-family, -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif)",
        },
        ".cm-deletedChunk .cm-chunkButtons button": {
          margin: "0",
          padding: "3px 10px",
          border: "0",
          borderRadius: "0",
          background: "transparent",
          fontSize: "11.5px",
          fontWeight: "500",
          lineHeight: "1.35",
          cursor: "pointer",
          transition: "background-color 0.12s, color 0.12s",
        },
        ".cm-deletedChunk .cm-chunkButtons button + button": {
          borderLeft: "0.5px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.08))",
        },
        ".cm-deletedChunk .cm-chunkButtons button.ds-chunk-accept": {
          color: "var(--ds-success, #16a34a)",
          background: "transparent",
        },
        ".cm-deletedChunk .cm-chunkButtons button.ds-chunk-accept:hover": {
          background: "color-mix(in srgb, var(--ds-success, #16a34a) 12%, transparent)",
        },
        ".cm-deletedChunk .cm-chunkButtons button.ds-chunk-reject": {
          color: "var(--dsw-alias-label-secondary, #61666b)",
          background: "transparent",
        },
        ".cm-deletedChunk .cm-chunkButtons button.ds-chunk-reject:hover": {
          color: "var(--ds-danger, #dc2626)",
          background: "color-mix(in srgb, var(--ds-danger, #dc2626) 10%, transparent)",
        },
      }),
    ];
  }

  /** Enter review mode: `original` = baseline (or historical snapshot), current doc = working text. */
  enter(original: string, options: { mode?: MergeDiffMode } = {}): void {
    this.suppress = true;
    this.mode = options.mode ?? "external";
    this.lastOriginal = original;
    this.lastDoc = this.view.state.doc.toString();
    this.view.dispatch({ effects: this.compartment.reconfigure(this.mergeExtension()) });
    this.suppress = false;
    this.active = true;
    this.options.onActiveChange?.(true, this.remaining);
  }

  /** Leave review mode (all chunks decided, or no external diff). */
  exit(): void {
    if (!this.active && this.compartment.get(this.view.state) === undefined) return;
    this.suppress = true;
    this.mode = "external";
    this.lastOriginal = this.view.state.doc.toString();
    this.view.dispatch({ effects: this.compartment.reconfigure([]) });
    this.suppress = false;
    const was = this.active;
    this.active = false;
    if (was) this.options.onActiveChange?.(false, 0);
  }

  /** Replace the comparison baseline without touching the working text. */
  setOriginal(original: string): void {
    if (!this.active) {
      this.lastOriginal = original;
      return;
    }
    // re-mount with the new baseline; the working text is untouched
    this.suppress = true;
    this.lastOriginal = original;
    this.view.dispatch({ effects: this.compartment.reconfigure(this.mergeExtension()) });
    this.suppress = false;
  }

  setCollapse(enabled: boolean): void {
    if (this.collapse === enabled) return;
    this.collapse = enabled;
    if (this.active) {
      this.suppress = true;
      this.view.dispatch({ effects: this.compartment.reconfigure(this.mergeExtension()) });
      this.suppress = false;
    }
  }

  /** Accept the chunk at `pos` (default: cursor). */
  accept(pos?: number): boolean {
    if (!this.active) return false;
    return acceptChunk(this.view, pos);
  }

  /** Reject the chunk at `pos` (default: cursor): doc reverts to the baseline there. */
  reject(pos?: number): boolean {
    if (!this.active) return false;
    return rejectChunk(this.view, pos);
  }

  next(): boolean {
    if (!this.active) return false;
    return goToNextChunk(this.view);
  }

  prev(): boolean {
    if (!this.active) return false;
    return goToPreviousChunk(this.view);
  }

  /** Expand the collapsed unchanged block at `pos`. */
  uncollapse(pos: number): void {
    this.view.dispatch({ effects: uncollapseUnchanged.of(pos) });
  }

  /** Accept every remaining chunk: baseline moves to the working text (same shape as `acceptChunk`). */
  acceptAll(): void {
    if (!this.active) return;
    this.suppress = true;
    const doc = this.view.state.doc;
    const original = getOriginalDoc(this.view.state);
    const changes = ChangeSet.of({ from: 0, to: original.length, insert: doc.toString() }, original.length);
    this.view.dispatch({
      effects: updateOriginalDoc.of({ doc: changes.apply(original), changes }),
      userEvent: "accept",
      annotations: MergeDecisionAnnotation.of("all"),
    });
    this.suppress = false;
    this.report("accept-all");
  }

  /** Reject every remaining chunk: working text reverts to the baseline. */
  rejectAll(): void {
    if (!this.active) return;
    this.suppress = true;
    const original = getOriginalDoc(this.view.state);
    this.view.dispatch({
      changes: { from: 0, to: this.view.state.doc.length, insert: original.toString() },
      userEvent: "revert",
      annotations: MergeDecisionAnnotation.of("all"),
    });
    this.suppress = false;
    this.report("reject-all");
  }

  private report(kind: ResolveProgress["kind"]): void {
    const state = this.view.state;
    const remaining = remainingChunks(state);
    this.options.onProgress?.({ content: state.doc.toString(), baselineContent: getOriginalDoc(state).toString(), remainingChunks: remaining, kind, mode: this.mode });
    if (remaining === 0 && this.mode === "external") this.exit();
  }
}

/** Marks our own Accept-All / Reject-All transactions. */
export const MergeDecisionAnnotation = Annotation.define<string>();

/** Marks programmatic document replacements from external sync so MergeDiff never misclassifies them as a user reject. */
export const ExternalSyncAnnotation = Annotation.define<boolean>();

/** Helpers usable without a controller (pure functions over a view). */
export function acceptAllChunks(view: EditorView): void {
  const doc = view.state.doc;
  const original = getOriginalDoc(view.state);
  const changes = ChangeSet.of({ from: 0, to: original.length, insert: doc.toString() }, original.length);
  view.dispatch({ effects: updateOriginalDoc.of({ doc: changes.apply(original), changes }), userEvent: "accept" });
}
export function rejectAllChunks(view: EditorView): void {
  const original = getOriginalDoc(view.state);
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: original.toString() }, userEvent: "revert" });
}
export function nextDiffChunk(view: EditorView): boolean {
  return goToNextChunk(view);
}
export function prevDiffChunk(view: EditorView): boolean {
  return goToPreviousChunk(view);
}
export { uncollapseUnchanged };
