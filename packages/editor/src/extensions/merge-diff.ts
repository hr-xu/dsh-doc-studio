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

export interface ResolveProgress {
  /** Current working text (`view.state.doc`). */
  content: string;
  /** Comparison baseline (`getOriginalDoc(view.state)`). */
  baselineContent: string;
  /** Chunks still to review. */
  remainingChunks: number;
  /** What the human just did. */
  kind: "accept" | "reject" | "reject-all" | "accept-all";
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
      const remaining = remainingChunks(state);
      let accepted = false;
      let rejected = false;
      let all = false;
      for (const tr of update.transactions) {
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
        if (remaining === 0 && this.active) this.exit();
        return;
      }
      const kind: ResolveProgress["kind"] = all ? (accepted ? "accept-all" : "reject-all") : accepted ? "accept" : "reject";
      this.options.onProgress?.({ content: doc, baselineContent: original, remainingChunks: remaining, kind });
      if (remaining === 0) this.exit();
    }
  }

  get isActive(): boolean {
    return this.active;
  }

  get remaining(): number {
    return remainingChunks(this.view.state);
  }

  get originalText(): string {
    return this.active ? getOriginalDoc(this.view.state).toString() : this.lastOriginal;
  }

  private mergeExtension(): Extension {
    return unifiedMergeView({
      original: this.lastOriginal,
      highlightChanges: true,
      // decisions come from the plugin's own review bar: no built-in (English) buttons, no gutter
      gutter: false,
      allowInlineDiffs: true,
      mergeControls: false,
      syntaxHighlightDeletions: false,
      // unchanged text is never collapsed unless the human asks for it
      collapseUnchanged: this.collapse ? { margin: 3, minSize: 4 } : undefined,
    });
  }

  /** Enter review mode: `original` = approved baseline, current doc = disk text. */
  enter(original: string): void {
    this.suppress = true;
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
    this.options.onProgress?.({ content: state.doc.toString(), baselineContent: getOriginalDoc(state).toString(), remainingChunks: remaining, kind });
    if (remaining === 0) this.exit();
  }
}

/** Marks our own Accept-All / Reject-All transactions. */
export const MergeDecisionAnnotation = Annotation.define<string>();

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
