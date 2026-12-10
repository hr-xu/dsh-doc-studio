/**
 * Cmd+K inline refinement (Cursor-style) over the selection.
 *
 *  - `Mod-k` (or the「✨ 改写 / 提问」button next to「+ 批注」) opens the panel over
 *    the selection; an empty selection selects the current non-empty line.
 *  - `Edit`: `originalDoc` is locked, `prefixDoc`/`suffixDoc` are frozen, deltas
 *    accumulate into `streamBuffer` and are flushed into the editor every 60ms
 *    as `doc = prefixDoc + streamBuffer + suffixDoc` while the
 *    `MergeDiffController` shows red/green chunks against `originalDoc`.
 *  - `Cmd+Enter` /「✓ 采纳」→ `saveDoc`, baseline refreshed, Diff unmounted.
 *  - `Esc` /「✕ 放弃」(also mid-stream) → `AbortController.abort()`, doc restored
 *    byte-for-byte to `originalDoc`, Diff unmounted — zero residue.
 *  - `Ask`: streamed into the panel only (markdown + KaTeX); the document is
 *    never touched.
 */
import { Facet, Prec, Transaction, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import type { MergeDiffController } from "./merge-diff.js";
import type { DocStudioAdapter, InlineEditInput, InlineMarkRef, InlineEditMeta } from "../types.js";
import { marksInRange } from "./marks.js";
export type { InlineEditMeta };

/** Every programmatic doc change of a session carries this userEvent (never "revert"/"accept"). */
export const CMD_K_USER_EVENT = "input.cmdk";
export const CONTEXT_LINES = 30;
export const EDIT_FLUSH_INTERVAL_MS = 60;

/** Read-only context around `from..to`: up to `lines` whole lines on each side. */
export function contextWindows(doc: string, from: number, to: number, lines = CONTEXT_LINES): { prefixContext: string; suffixContext: string } {
  const lineStarts: number[] = [0];
  for (let i = 0; i < doc.length; i++) if (doc.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const lineIndexOf = (pos: number) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const first = lineIndexOf(from);
  const last = lineIndexOf(Math.max(from, to - 1));
  const prefixStart = lineStarts[Math.max(0, first - lines)]!;
  const suffixEnd = last + 1 + lines < lineStarts.length ? lineStarts[last + 1 + lines]! : doc.length;
  return { prefixContext: doc.slice(prefixStart, from), suffixContext: doc.slice(to, suffixEnd) };
}

export type InlineSessionPhase = "idle" | "streaming" | "done" | "aborted" | "error";

/**
 * Highlighter marks overlapping [windowFrom, windowTo) as the model receives them, strongest
 * kind first. `quote` is the current text (the mark follows the document), lines are 1-based.
 */
export function marksForPrompt(state: EditorState, doc: string, windowFrom: number, windowTo: number, selectionFrom: number, selectionTo: number): InlineMarkRef[] {
  const lineStarts: number[] = [0];
  for (let i = 0; i < doc.length; i++) if (doc.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const lineOf = (pos: number) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  return marksInRange(state, windowFrom, windowTo)
    .map((mark) => ({
      kind: mark.kind,
      quote: doc.slice(mark.from, mark.to),
      ...(mark.note ? { note: mark.note } : {}),
      startLine: lineOf(mark.from),
      endLine: lineOf(Math.max(mark.from, mark.to - 1)),
      insideSelection: mark.to > selectionFrom && mark.from < selectionTo,
    }));
}

export interface InlineRun {
  mode: "edit" | "ask";
  from: number;
  to: number;
  selection: string;
  instruction: string;
  file: string;
  workdir: string;
  fileKind: "md" | "tex";
  originalDoc: string;
  prefixDoc: string;
  suffixDoc: string;
}

export interface InlineEditSessionSnapshot {
  phase: InlineSessionPhase;
  run: InlineRun | null;
  /** Edit: replacement streamed so far. Ask: answer streamed so far. */
  buffer: string;
  /** True while a reasoning model is emitting thinking tokens before text output starts. */
  thinking: boolean;
  meta: InlineEditMeta | null;
  error: string | null;
}

export interface InlineEditSessionDeps {
  view: () => EditorView | undefined;
  mergeDiff: () => MergeDiffController | undefined;
  adapter: () => DocStudioAdapter;
  /** Lock/unlock the editor while an edit is pending. */
  setLocked: (locked: boolean) => void;
  /**
   * Whether the red/green merge view is shown while streaming. In the read view
   * (`false`) the candidate never mounts the editor diff: the finished text becomes
   * a word-level review inside the preview instead.
   */
  showDiff?: () => boolean;
  /** Highlighter marks of the current editor state; those inside the context window go to the model. */
  marks?: () => EditorState | undefined;
  /** Persist the accepted text (default: `adapter.saveDoc`); returns when the baseline is refreshed. */
  persist?: (run: InlineRun, text: string) => Promise<void>;
  onChange: (snapshot: InlineEditSessionSnapshot) => void;
}

function preserveScroll(view: EditorView | undefined, fn: () => void): void {
  const scroller = view?.scrollDOM;
  const top = scroller?.scrollTop;
  fn();
  if (scroller && typeof top === "number") {
    scroller.scrollTop = top;
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        scroller.scrollTop = top;
      });
    }
  }
}

export class InlineEditSession {
  private snapshot: InlineEditSessionSnapshot = { phase: "idle", run: null, buffer: "", thinking: false, meta: null, error: null };
  private aborter: AbortController | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFlushAt = 0;
  /** End offset of the currently written replacement span in `view.state.doc`. */
  private currentEnd = 0;

  constructor(private readonly deps: InlineEditSessionDeps) {}

  get current(): InlineEditSessionSnapshot {
    return this.snapshot;
  }

  get isActive(): boolean {
    return this.snapshot.phase === "streaming" || this.snapshot.phase === "done";
  }

  private set(patch: Partial<InlineEditSessionSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    this.deps.onChange(this.snapshot);
  }

  /** Begin a run for `from..to` of the current document. */
  async start(request: { mode: "edit" | "ask"; instruction: string; from: number; to: number; file: string; workdir: string; fileKind: "md" | "tex"; provider?: string; model?: string }): Promise<void> {
    const view = this.deps.view();
    if (!view) return;
    if (this.isActive) await this.abort();
    const doc = view.state.doc.toString();
    const from = Math.min(request.from, doc.length);
    const to = Math.min(request.to, doc.length);
    const selection = doc.slice(from, to);
    const { prefixContext, suffixContext } = contextWindows(doc, from, to);
    const markState = this.deps.marks?.();
    const markRefs = markState ? marksForPrompt(markState, doc, from - prefixContext.length, to + suffixContext.length, from, to) : [];
    const run: InlineRun = {
      mode: request.mode,
      from,
      to,
      selection,
      instruction: request.instruction,
      file: request.file,
      workdir: request.workdir,
      fileKind: request.fileKind,
      originalDoc: doc,
      prefixDoc: doc.slice(0, from),
      suffixDoc: doc.slice(to),
    };
    this.aborter = new AbortController();
    this.lastFlushAt = 0;
    this.currentEnd = to;
    this.set({ phase: "streaming", run, buffer: "", thinking: false, meta: null, error: null });
    if (run.mode === "edit") {
      this.deps.setLocked(true);
      // mount the merge view against the locked original (zero chunks until deltas arrive),
      // unless the read view will present the result as a word-level review
      if (this.deps.showDiff?.() !== false) {
        preserveScroll(view, () => this.deps.mergeDiff()?.enter(run.originalDoc));
      }
    }
    const input: InlineEditInput = {
      mode: run.mode,
      fileKind: run.fileKind,
      instruction: run.instruction,
      selection: run.selection,
      prefixContext,
      suffixContext,
      ...(markRefs.length > 0 ? { marks: markRefs } : {}),
      ...(request.provider ? { provider: request.provider } : {}),
      ...(request.model ? { model: request.model } : {}),
    };
    try {
      await this.deps.adapter().streamInlineEdit(
        input,
        {
          onMeta: (meta) => this.set({ meta }),
          onThinking: () => {
            if (this.snapshot.phase === "streaming" && this.snapshot.buffer.length === 0 && !this.snapshot.thinking) {
              this.set({ thinking: true });
            }
          },
          onDelta: (text) => this.onDelta(text),
          onDone: (info) => this.onDone(info.fullText),
          onError: (error) => this.set({ phase: "error", thinking: false, error: `${error.code}: ${error.message}` }),
        },
        this.aborter.signal,
      );
      if (this.snapshot.phase === "streaming") this.onDone(this.snapshot.buffer);
    } catch (error) {
      if (this.aborter?.signal.aborted) return; // abort() already restored the document
      if (this.snapshot.phase === "streaming" || this.snapshot.phase === "done") {
        // a failed request must leave nothing behind: partial deltas are rolled back, the
        // editor is unlocked and the review bar is dismissed; the instruction stays for 重试
        this.rollbackEdit();
        this.set({ phase: "error", thinking: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  /** Replace ONLY the local `[run.from, currentEnd]` span (never a 0..doc.length full replace that snaps scroll to top). */
  private dispatchLocalSpan(view: EditorView, run: InlineRun, insert: string): void {
    const doc = view.state.doc;
    const from = run.from;
    const to = this.currentEnd;
    const canSlice =
      from >= 0 &&
      to >= from &&
      to <= doc.length &&
      doc.sliceString(0, from) === run.prefixDoc &&
      doc.sliceString(to) === run.suffixDoc;
    if (canSlice) {
      if (doc.sliceString(from, to) === insert) return;
      preserveScroll(view, () => {
        view.dispatch({
          changes: { from, to, insert },
          annotations: Transaction.userEvent.of(CMD_K_USER_EVENT),
        });
      });
      this.currentEnd = from + insert.length;
      return;
    }
    const next = run.prefixDoc + insert + run.suffixDoc;
    if (next === doc.toString()) {
      this.currentEnd = from + insert.length;
      return;
    }
    preserveScroll(view, () => {
      view.dispatch({
        changes: { from: 0, to: doc.length, insert: next },
        annotations: Transaction.userEvent.of(CMD_K_USER_EVENT),
      });
    });
    this.currentEnd = from + insert.length;
  }

  /** Restore the original text, dismiss the editor diff and unlock editing (no state change by itself). */
  private rollbackEdit(): void {
    const run = this.snapshot.run;
    if (run?.mode !== "edit") return;
    const view = this.deps.view();
    this.aborter?.abort();
    this.aborter = null;
    preserveScroll(view, () => {
      if (this.deps.showDiff?.() !== false) this.deps.mergeDiff()?.exit();
      if (view && view.state.doc.toString() !== run.originalDoc) {
        this.dispatchLocalSpan(view, run, run.selection);
      }
    });
    this.deps.setLocked(false);
  }

  private onDelta(text: string): void {
    if (this.snapshot.phase !== "streaming") return;
    this.set({ buffer: this.snapshot.buffer + text, thinking: false });
    if (this.snapshot.run?.mode === "edit") this.scheduleFlush();
  }

  private scheduleFlush(): void {
    const since = Date.now() - this.lastFlushAt;
    if (since >= EDIT_FLUSH_INTERVAL_MS) {
      this.flushEdit();
      return;
    }
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushEdit();
    }, EDIT_FLUSH_INTERVAL_MS - since);
  }

  /** Surgical local span update (bytes outside `run.from..currentEnd` are never touched). */
  private flushEdit(): void {
    const view = this.deps.view();
    const run = this.snapshot.run;
    if (!view || !run || run.mode !== "edit") return;
    this.lastFlushAt = Date.now();
    this.dispatchLocalSpan(view, run, this.snapshot.buffer);
  }

  private onDone(fullText: string): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.snapshot.run?.mode === "edit") {
      this.set({ buffer: fullText || this.snapshot.buffer, thinking: false });
      this.flushEdit();
    } else {
      this.set({ buffer: fullText || this.snapshot.buffer, thinking: false });
    }
    this.set({ phase: "done" });
  }

  /** Esc: abort the stream (if any) and restore the document byte-for-byte without jumping scroll. */
  async abort(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const run = this.snapshot.run;
    const wasEdit = run?.mode === "edit";
    this.aborter?.abort();
    this.aborter = null;
    if (wasEdit) {
      const view = this.deps.view();
      preserveScroll(view, () => {
        if (this.deps.showDiff?.() !== false) this.deps.mergeDiff()?.exit();
        if (view) {
          const original = run!.originalDoc;
          if (view.state.doc.toString() !== original) {
            this.dispatchLocalSpan(view, run!, run!.selection);
          }
          view.dispatch({ selection: { anchor: run!.from, head: Math.min(run!.to, original.length) } });
        }
      });
      this.deps.setLocked(false);
    }
    this.set({ phase: "aborted", buffer: "", thinking: false, error: null });
  }

  /** Cmd+Enter: keep the streamed text, persist it, refresh the baseline, leave Diff mode. */
  async confirm(): Promise<void> {
    const run = this.snapshot.run;
    if (!run || this.snapshot.phase !== "done") return;
    if (run.mode === "ask") {
      this.set({ phase: "idle", run: null, buffer: "", thinking: false, meta: null, error: null });
      return;
    }
    this.flushEdit();
    const view = this.deps.view();
    const text = view?.state.doc.toString() ?? run.originalDoc;
    preserveScroll(view, () => {
      this.deps.mergeDiff()?.exit();
    });
    this.deps.setLocked(false);
    this.aborter = null;
    this.set({ phase: "idle", run: null, buffer: "", thinking: false, meta: null, error: null });
    try {
      if (this.deps.persist) await this.deps.persist(run, text);
      else await this.deps.adapter().saveDoc(run.workdir, run.file, text);
    } catch (error) {
      this.set({ phase: "error", run: null, buffer: "", thinking: false, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  /** Close the panel without touching the document (Ask mode / idle). */
  dismiss(): void {
    if (this.isActive) {
      void this.abort();
      return;
    }
    this.set({ phase: "idle", run: null, buffer: "", thinking: false, meta: null, error: null });
  }

  /** Cleanly finish an active edit session after the user resolved the mergeDiff chunk directly. */
  finishExternal(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.aborter?.abort();
    this.aborter = null;
    this.deps.setLocked(false);
    this.set({ phase: "idle", run: null, buffer: "", thinking: false, meta: null, error: null });
  }
}

export interface CmdKHandlers {
  /** Open the panel for `from..to`. */
  onTrigger(from: number, to: number, mode?: "edit" | "ask"): void;
  /** Esc while the panel owns it. Returns true when consumed. */
  onEscape(): boolean;
  /** Cmd+Enter while an edit is pending. Returns true when consumed. */
  onConfirm(): boolean;
  /** Whether a run is streaming/done (so Esc is captured). */
  isBusy(): boolean;
}

export const cmdKHandlers = Facet.define<CmdKHandlers, CmdKHandlers>({
  combine: (values) => values[values.length - 1] ?? { onTrigger: () => {}, onEscape: () => false, onConfirm: () => false, isBusy: () => false },
});

/** Mod-k → panel; Esc → abort/rollback; Mod-Enter → confirm. */
export function cmdKKeymap(): Extension {
  return Prec.high(
    keymap.of([
      {
        key: "Mod-k",
        run: (view) => {
          const { from, to } = view.state.selection.main;
          if (from === to) {
            const line = view.state.doc.lineAt(from);
            if (line.text.trim().length === 0) {
              // Blank line: trigger 0-length insertion-point Cmd+K (Cursor-style).
              view.dispatch({ effects: EditorView.scrollIntoView(from, { y: "nearest" }) });
              view.state.facet(cmdKHandlers).onTrigger(from, from);
              return true;
            }
            view.dispatch({ selection: { anchor: line.from, head: line.to }, effects: EditorView.scrollIntoView(line.from, { y: "nearest" }) });
            view.state.facet(cmdKHandlers).onTrigger(line.from, line.to);
          } else {
            view.state.facet(cmdKHandlers).onTrigger(from, to);
          }
          return true;
        },
      },
      {
        key: "Escape",
        run: (view) => (view.composing ? false : view.state.facet(cmdKHandlers).onEscape()),
      },
      {
        key: "Mod-Enter",
        run: (view) => view.state.facet(cmdKHandlers).onConfirm(),
      },
    ]),
  );
}
