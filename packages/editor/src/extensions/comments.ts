/**
 * Comment highlights, the selection capsule, the in-editor context menu and anchor measurement.
 *
 *  - `commentsField`: StateField<DecorationSet> of `Decoration.mark` with `data-comment-id`,
 *    mapped through `tr.changes` on every edit; also renders the soft draft highlight.
 *  - `selectionTooltipField`: StateField<Tooltip | null> re-evaluated on EVERY transaction
 *    (an empty `computeN([], …)` would be cached once and never follow the selection). The
 *    capsule shows「批注 | 改写 ⌘K | 提问」above a non-empty selection, flips below when
 *    the selection sits within 44px of the editor top, and stays hidden while dragging.
 *  - context menu: `preventDefault` + `stopPropagation`, closes on outside pointerdown /
 *    Escape / scroll (never on window blur).
 *  - `measureAnchors`: y positions of every thread relative to the scroll content.
 */
import { Facet, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, showTooltip, type DecorationSet, type DOMEventHandlers, type Tooltip, type ViewUpdate } from "@codemirror/view";
import { buildAnchor } from "../anchor.js";
import type { ResolvedRange, TextQuoteAnchor } from "../types.js";
import { marksHandlers } from "./marks.js";

export interface CommentEntry {
  id: string;
  from: number;
  to: number;
  status: "open" | "resolved";
  handled?: boolean;
}

export interface DraftRange {
  from: number;
  to: number;
}

export interface CommentsState {
  entries: CommentEntry[];
  active: string | null;
  draft: DraftRange | null;
  decorations: DecorationSet;
}

export const setCommentsEffect = StateEffect.define<CommentEntry[]>();
export const setActiveCommentEffect = StateEffect.define<string | null>();
/** Highlight the range a new comment is being written for (cleared with `null`). */
export const setDraftRangeEffect = StateEffect.define<DraftRange | null>();
/** Forces the capsule to be re-evaluated (e.g. after a drag ends). */
export const refreshSelectionEffect = StateEffect.define<null>();

export type CmdKMode = "edit" | "ask";

export interface CommentsHandlers {
  /** User chose「批注」: open a local draft for the selection (nothing is persisted yet). */
  onStartDraft?: (anchor: TextQuoteAnchor, range: ResolvedRange) => void;
  /** User chose「改写 ⌘K」(edit) or「提问」(ask). */
  onCmdK?: (from: number, to: number, mode?: CmdKMode) => void;
  /** User clicked a highlight. */
  onSelect?: (id: string) => void;
}
export const commentsHandlers = Facet.define<CommentsHandlers, CommentsHandlers>({
  combine: (values) => values[values.length - 1] ?? {},
});

export const CAPSULE_BUTTONS = [
  { kind: "comment", label: "批注", title: "为选中内容添加批注 (⌘⇧M)" },
  { kind: "mark", label: "标记", title: "用荧光笔标记：保留 ⌘⇧1 · 佳作 ⌘⇧2 · 留意 ⌘⇧3" },
  { kind: "edit", label: "改写 ⌘K", title: "用模型精修选中内容" },
  { kind: "ask", label: "提问", title: "针对选中内容提问" },
] as const;
export type CapsuleKind = (typeof CAPSULE_BUTTONS)[number]["kind"];

/** Within this distance of the editor top the capsule is placed below the selection. */
export const CAPSULE_FLIP_PX = 44;

class InsertionMarkerWidget extends WidgetType {
  constructor(
    readonly id: string | null,
    readonly kind: "open" | "resolved" | "handled" | "draft",
    readonly active: boolean,
  ) {
    super();
  }
  override eq(other: InsertionMarkerWidget): boolean {
    return this.id === other.id && this.kind === other.kind && this.active === other.active;
  }
  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    const cls = ["ds-insertion-mark", `ds-insertion-${this.kind}`];
    if (this.active) cls.push("ds-comment-active");
    span.className = cls.join(" ");
    span.contentEditable = "false";
    if (this.id) {
      span.dataset.commentId = this.id;
      span.title = "点击查看此处的插入批注";
      span.textContent = "插入批注";
    } else {
      span.dataset.dsDraft = "1";
      span.title = "正在此处编写插入批注";
      span.textContent = "新批注位置";
    }
    return span;
  }
  override ignoreEvent(): boolean {
    return false;
  }
}

class EmptyLineHintWidget extends WidgetType {
  constructor(
    readonly pos: number,
    readonly hasComment: boolean,
    readonly hasCmdK: boolean,
  ) {
    super();
  }
  override eq(other: EmptyLineHintWidget): boolean {
    return this.pos === other.pos && this.hasComment === other.hasComment && this.hasCmdK === other.hasCmdK;
  }
  override toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "ds-empty-line-hint";
    wrap.contentEditable = "false";
    wrap.setAttribute("aria-hidden", "true");
    if (this.hasComment) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ds-empty-hint-btn";
      btn.textContent = "+ 批注";
      btn.title = "在此空行添加插入点批注 (⌘⇧M)";
      btn.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        startInsertionDraft(view, this.pos);
      });
      wrap.appendChild(btn);
    }
    if (this.hasComment && this.hasCmdK) {
      const sep = document.createElement("span");
      sep.className = "ds-empty-hint-sep";
      sep.textContent = "·";
      wrap.appendChild(sep);
    }
    if (this.hasCmdK) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ds-empty-hint-btn";
      btn.textContent = "⌘K 插入";
      btn.title = "在此处让 AI 直接插入内容 (⌘K)";
      btn.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        view.state.facet(commentsHandlers).onCmdK?.(this.pos, this.pos, "edit");
      });
      wrap.appendChild(btn);
    }
    return wrap;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

function buildEmptyLineHint(view: EditorView): DecorationSet {
  if (!view.hasFocus) return Decoration.none;
  const state = view.state;
  if (state.readOnly) return Decoration.none;
  const sel = state.selection.main;
  if (!sel.empty) return Decoration.none;
  const handlers = state.facet(commentsHandlers);
  const hasComment = !!handlers.onStartDraft;
  const hasCmdK = !!handlers.onCmdK;
  if (!hasComment && !hasCmdK) return Decoration.none;
  const pos = sel.head;
  const line = state.doc.lineAt(pos);
  if (line.text.trim().length > 0) return Decoration.none;
  const cState = state.field(commentsField, false);
  if (cState?.draft) return Decoration.none;
  if (cState?.entries.some((e) => e.from === e.to && e.from >= line.from && e.from <= line.to)) {
    return Decoration.none;
  }
  return Decoration.set([
    Decoration.widget({ widget: new EmptyLineHintWidget(pos, hasComment, hasCmdK), side: 1 }).range(pos),
  ]);
}

const emptyLineHintPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildEmptyLineHint(view);
    }
    update(update: ViewUpdate) {
      if (
        update.selectionSet
        || update.docChanged
        || update.focusChanged
        || update.transactions.some((tr) => tr.effects.some((e) => e.is(setDraftRangeEffect) || e.is(setCommentsEffect)))
      ) {
        this.decorations = buildEmptyLineHint(update.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

function buildDecorations(entries: CommentEntry[], active: string | null, draft: DraftRange | null): DecorationSet {
  const sorted = [...entries].sort((a, b) => a.from - b.from || a.to - b.to);
  const ranges: { from: number; to: number; deco: Decoration }[] = [];
  for (const entry of sorted) {
    if (entry.to < entry.from) continue;
    if (entry.to === entry.from) {
      const kind = entry.status === "resolved" ? "resolved" : entry.handled ? "handled" : "open";
      ranges.push({
        from: entry.from,
        to: entry.from,
        deco: Decoration.widget({ widget: new InsertionMarkerWidget(entry.id, kind, entry.id === active), side: 1 }),
      });
      continue;
    }
    const cls = [
      "ds-comment-mark",
      entry.status === "resolved" ? "ds-comment-resolved" : entry.handled ? "ds-comment-handled" : "ds-comment-open",
    ];
    if (entry.id === active) cls.push("ds-comment-active");
    ranges.push({ from: entry.from, to: entry.to, deco: Decoration.mark({ class: cls.join(" "), attributes: { "data-comment-id": entry.id } }) });
  }
  if (draft) {
    if (draft.to > draft.from) {
      ranges.push({ from: draft.from, to: draft.to, deco: Decoration.mark({ class: "ds-comment-draft-mark", attributes: { "data-ds-draft": "1" } }) });
    } else if (draft.to === draft.from) {
      ranges.push({
        from: draft.from,
        to: draft.from,
        deco: Decoration.widget({ widget: new InsertionMarkerWidget(null, "draft", true), side: 1 }),
      });
    }
  }
  return Decoration.set(ranges.map((r) => (r.from === r.to ? r.deco.range(r.from) : r.deco.range(r.from, r.to))), true);
}

export const commentsField = StateField.define<CommentsState>({
  create: () => ({ entries: [], active: null, draft: null, decorations: Decoration.none }),
  update(value, tr) {
    let { entries, active, draft } = value;
    let rebuild = false;
    for (const effect of tr.effects) {
      if (effect.is(setCommentsEffect)) {
        entries = effect.value;
        rebuild = true;
      } else if (effect.is(setActiveCommentEffect)) {
        active = effect.value;
        rebuild = true;
      } else if (effect.is(setDraftRangeEffect)) {
        draft = effect.value;
        rebuild = true;
      }
    }
    if (tr.docChanged) {
      if (entries.length === 0 && !draft && !rebuild) return value;
      const length = tr.newDoc.length;
      let dropped = false;
      const nextEntries: CommentEntry[] = [];
      for (const entry of entries) {
        if (entry.from === entry.to) {
          const pos = Math.min(tr.changes.mapPos(entry.from, 1), length);
          nextEntries.push({ ...entry, from: pos, to: pos });
          continue;
        }
        const from = Math.min(tr.changes.mapPos(entry.from, 1), length);
        const to = Math.min(tr.changes.mapPos(entry.to, -1), length);
        if (to > from) nextEntries.push({ ...entry, from, to });
        else dropped = true;
      }
      entries = nextEntries;
      if (draft) {
        if (draft.from === draft.to) {
          const pos = Math.min(tr.changes.mapPos(draft.from, 1), length);
          draft = { from: pos, to: pos };
        } else {
          const from = Math.min(tr.changes.mapPos(draft.from, 1), length);
          const to = Math.min(tr.changes.mapPos(draft.to, -1), length);
          if (to > from) draft = { from, to };
          else {
            draft = null;
            dropped = true;
          }
        }
      }
      if (!rebuild && !dropped) {
        return { entries, active, draft, decorations: value.decorations.map(tr.changes) };
      }
      rebuild = true;
    }
    if (!rebuild) return value;
    return { entries, active, draft, decorations: buildDecorations(entries, active, draft) };
  },
  provide: (field) => EditorView.decorations.from(field, (state) => state.decorations),
});

/** Current selection with its anchor, or null when the selection is empty. */
export function selectionAnchor(view: EditorView): { from: number; to: number; anchor: TextQuoteAnchor; range: ResolvedRange } | null {
  const current = view.state.selection.main;
  if (current.empty) return null;
  const { anchor, range } = buildAnchor(view.state.doc.toString(), current.from, current.to);
  return { from: current.from, to: current.to, anchor, range };
}

/** The most recently updated view, so the state-level tooltip code can read geometry. */
let lastView: EditorView | null = null;
/** True between mousedown and mouseup (a drag in progress hides the capsule). */
let pointerDown = false;

/** Capsule placement for a state: above the selection, below when within 44px of the editor top. */
export function capsuleTooltip(state: EditorState): Tooltip | null {
  const sel = state.selection.main;
  if (sel.empty) return null;
  const handlers = state.facet(commentsHandlers);
  if (!handlers.onStartDraft && !handlers.onCmdK) return null;
  // never flash while a drag is in progress; the mouseup handler re-evaluates
  if (pointerDown) return null;
  let above = true;
  if (lastView) {
    try {
      const coords = lastView.coordsAtPos(sel.head, -1);
      const top = lastView.scrollDOM.getBoundingClientRect().top;
      if (coords && coords.top - top < CAPSULE_FLIP_PX) above = false;
    } catch {
      above = true;
    }
  }
  return { pos: sel.head, above, arrow: false, create: createCapsule };
}

/** Stable factory: CM6 keeps the DOM node as long as `create` is the same reference. */
const createCapsule: Tooltip["create"] = (view) => {
  const dom = document.createElement("span");
  dom.className = "ds-capsule";
  dom.setAttribute("role", "toolbar");
  dom.setAttribute("aria-label", "选中操作");
  for (const spec of CAPSULE_BUTTONS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `ds-capsule-btn ds-capsule-${spec.kind}`;
    b.textContent = spec.label;
    b.title = spec.title;
    b.setAttribute("data-action", spec.kind);
    b.addEventListener("mousedown", (event) => event.preventDefault());
    b.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const selection = selectionAnchor(view);
      if (!selection) return;
      const handlers = view.state.facet(commentsHandlers);
      if (spec.kind === "mark") {
        view.state.facet(marksHandlers).onPickMark?.({ anchor: selection.anchor, range: selection.range });
        // collapse the selection so the capsule goes away while the kind picker is open
        view.dispatch({ selection: { anchor: selection.to }, effects: refreshSelectionEffect.of(null) });
      } else if (spec.kind === "comment") {
        handlers.onStartDraft?.(selection.anchor, selection.range);
        // keep the visual anchor: the draft highlight replaces the browser selection
        view.dispatch({ selection: { anchor: selection.to }, effects: [setDraftRangeEffect.of({ from: selection.from, to: selection.to }), setActiveCommentEffect.of(null)] });
      } else {
        handlers.onCmdK?.(selection.from, selection.to, spec.kind);
      }
    });
    dom.appendChild(b);
  }
  return { dom, overlap: true };
};

export const selectionTooltipField = StateField.define<Tooltip | null>({
  create: (state) => capsuleTooltip(state),
  update(value, tr) {
    if (tr.selection === undefined && !tr.docChanged && !tr.effects.some((e) => e.is(refreshSelectionEffect))) return value;
    return capsuleTooltip(tr.state);
  },
  provide: (field) => showTooltip.from(field),
});

/** Re-dispatch a no-op transaction after a drag so the capsule appears on mouse-up. */
/** End the drag: re-evaluate the capsule when the selection is non-empty. */
function endPointerDrag(view: EditorView): void {
  pointerDown = false;
  if (!view.state.selection.main.empty) view.dispatch({ effects: refreshSelectionEffect.of(null) });
}

/** Raw handlers (exported for tests); `pointerTracking` is the extension form. */
export const pointerHandlers: DOMEventHandlers<unknown> = {
  mousedown(_event, view) {
    pointerDown = true;
    // Only dispatch when a capsule is actually showing; avoiding an unnecessary synchronous
    // dispatch on every mousedown keeps native browser drag-selection rock-steady.
    if (view.state.field(selectionTooltipField, false) !== null) {
      view.dispatch({ effects: refreshSelectionEffect.of(null) });
    }
    // The mouse is very often released OUTSIDE `.cm-content` (dragging a sentence to the
    // right margin / bottom edge), where CodeMirror never sees a mouseup: also end the
    // drag on the window's mouseup / dragend / blur, exactly once.
    const onUp = () => {
      window.removeEventListener("dragend", onUp, true);
      window.removeEventListener("blur", onUp);
      endPointerDrag(view);
    };
    window.addEventListener("mouseup", onUp, { once: true, capture: true });
    window.addEventListener("dragend", onUp, { once: true, capture: true });
    window.addEventListener("blur", onUp, { once: true });
    return false;
  },
  mouseup(_event, view) {
    endPointerDrag(view);
    return false;
  },
};
const pointerTracking = EditorView.domEventHandlers(pointerHandlers);

// ---------------- context menu ----------------

let openMenu: HTMLElement | null = null;
let openMenuCleanup: (() => void) | null = null;

export interface FloatingMenuItem {
  id: string;
  label: string;
  run: () => void;
}

/**
 * A floating menu at viewport coordinates (editor right-click and Read-view
 * right-click share it). The system menu is suppressed by the caller; this
 * menu closes on outside pointerdown, Escape or nothing — never on blur.
 */
export function showFloatingMenu(items: FloatingMenuItem[], x: number, y: number, onScrollElement?: HTMLElement | null): HTMLElement | null {
  if (typeof document === "undefined" || items.length === 0) return null;
  closeContextMenu();
  const menu = document.createElement("div");
  menu.className = "ds-context-menu";
  menu.setAttribute("role", "menu");
  for (const entry of items) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ds-context-item";
    button.setAttribute("role", "menuitem");
    button.setAttribute("data-action", entry.id);
    button.textContent = entry.label;
    button.addEventListener("mousedown", (e) => e.preventDefault());
    button.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeContextMenu();
      entry.run();
    });
    menu.appendChild(button);
  }
  const body = document.body as unknown as HTMLElement;
  body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
  // system dark mode must not repaint this surface: bind color-scheme to the host theme
  menu.style.colorScheme = body.hasAttribute("data-ds-dark-theme") ? "dark" : "light";
  openMenu = menu;
  const onPointerDown = (e: PointerEvent) => {
    if (openMenu && e.target instanceof Node && openMenu.contains(e.target)) return;
    closeContextMenu();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") closeContextMenu();
  };
  const onScroll = () => closeContextMenu();
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("keydown", onKey, true);
  onScrollElement?.addEventListener("scroll", onScroll, { passive: true });
  openMenuCleanup = () => {
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("keydown", onKey, true);
    onScrollElement?.removeEventListener("scroll", onScroll);
  };
  return menu;
}

/** Close the context menu and drop its listeners. */
export function closeContextMenu(): void {
  openMenu?.remove();
  openMenu = null;
  openMenuCleanup?.();
  openMenuCleanup = null;
}

/** Open an insertion-point comment draft at a 0-length caret position (e.g. a blank line). */
export function startInsertionDraft(view: EditorView, pos: number): boolean {
  const handlers = view.state.facet(commentsHandlers);
  if (!handlers.onStartDraft) return false;
  const at = Math.max(0, Math.min(pos, view.state.doc.length));
  const { anchor, range } = buildAnchor(view.state.doc.toString(), at, at);
  handlers.onStartDraft(anchor, range);
  view.dispatch({
    selection: { anchor: at },
    effects: [setDraftRangeEffect.of({ from: at, to: at }), setActiveCommentEffect.of(null)],
  });
  return true;
}

/**
 * In-editor right-click menu for a selection or blank/empty insertion point. Always calls
 * `preventDefault` + `stopPropagation` so the system menu never steals focus; the menu
 * closes on an outside `pointerdown`, `Escape` or scroll — never on window `blur`.
 */
export function showContextMenu(view: EditorView, event: MouseEvent): boolean {
  const handlers = view.state.facet(commentsHandlers);
  // never let the system menu appear: it steals focus and kills ours
  event.preventDefault();
  event.stopPropagation();
  let insertionPos: number | null = null;
  // Right-clicking without a selection selects the word under the cursor, or falls back to an insertion point.
  if (view.state.selection.main.empty) {
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
    const word = view.state.wordAt(pos);
    if (word && word.to > word.from) {
      view.dispatch({ selection: { anchor: word.from, head: word.to } });
    } else {
      insertionPos = pos;
      view.dispatch({ selection: { anchor: pos } });
    }
  }
  const selection = selectionAnchor(view);
  if (!selection) {
    const pos = insertionPos ?? view.state.selection.main.head;
    const items: FloatingMenuItem[] = [];
    if (handlers.onStartDraft) items.push({ id: "comment", label: "在此处添加批注 (⌘⇧M)", run: () => startInsertionDraft(view, pos) });
    if (handlers.onCmdK) {
      items.push({ id: "edit", label: "在此处 AI 插入 (⌘K)", run: () => handlers.onCmdK?.(pos, pos, "edit") });
      items.push({ id: "ask", label: "针对上下文提问", run: () => handlers.onCmdK?.(pos, pos, "ask") });
    }
    showFloatingMenu(items, event.clientX, event.clientY, view.scrollDOM);
    return true;
  }
  const items: FloatingMenuItem[] = [];
  if (handlers.onStartDraft) items.push({ id: "comment", label: "添加批注 (⌘⇧M)", run: () => handlers.onStartDraft?.(selection.anchor, selection.range) });
  if (view.state.facet(marksHandlers).onPickMark) items.push({ id: "mark", label: "荧光笔标记… (⌘⇧1/2/3)", run: () => view.state.facet(marksHandlers).onPickMark?.({ anchor: selection.anchor, range: selection.range }) });
  if (handlers.onCmdK) {
    items.push({ id: "edit", label: "AI 改写选区 (⌘K)", run: () => handlers.onCmdK?.(selection.from, selection.to, "edit") });
    items.push({ id: "ask", label: "针对选区提问", run: () => handlers.onCmdK?.(selection.from, selection.to, "ask") });
  }
  items.push({ id: "copy", label: "📋 复制", run: () => void navigator.clipboard?.writeText(view.state.doc.sliceString(selection.from, selection.to)) });
  showFloatingMenu(items, event.clientX, event.clientY, view.scrollDOM);
  return true;
}

/** Select the word at the cursor when the selection is empty; returns the range or null. */
export function rangeOrWord(view: EditorView): { from: number; to: number } | null {
  const sel = view.state.selection.main;
  if (!sel.empty) return { from: sel.from, to: sel.to };
  const word = view.state.wordAt(sel.head);
  if (!word) return null;
  view.dispatch({ selection: { anchor: word.from, head: word.to } });
  return { from: word.from, to: word.to };
}

/** ⌘⇧M: open a comment draft for the selection, the word under the cursor, or an insertion point on a blank line. */
export function startDraftFromView(view: EditorView): boolean {
  const handlers = view.state.facet(commentsHandlers);
  if (!handlers.onStartDraft) return false;
  const range = rangeOrWord(view);
  if (!range) return startInsertionDraft(view, view.state.selection.main.head);
  const { anchor, range: resolved } = buildAnchor(view.state.doc.toString(), range.from, range.to);
  handlers.onStartDraft(anchor, resolved);
  view.dispatch({ effects: setDraftRangeEffect.of({ from: range.from, to: range.to }) });
  return true;
}

/** All comment-related editor extensions. */
export function commentsExtension(): Extension {
  return [
    commentsField,
    emptyLineHintPlugin,
    selectionTooltipField,
    pointerTracking,
    EditorView.updateListener.of((update: ViewUpdate) => {
      lastView = update.view;
    }),
    keymap.of([{ key: "Mod-Shift-m", run: startDraftFromView }, { key: "Cmd-Shift-m", run: startDraftFromView }]),
    EditorView.domEventHandlers({
      mousedown(event, view) {
        const target = event.target as HTMLElement | null;
        const mark = target?.closest?.(".ds-comment-mark, .ds-insertion-mark") as HTMLElement | null;
        if (mark?.dataset.commentId) {
          const id = mark.dataset.commentId;
          view.dispatch({ effects: setActiveCommentEffect.of(id) });
          view.state.facet(commentsHandlers).onSelect?.(id);
          return false;
        }
        return false;
      },
      contextmenu(event, view) {
        return showContextMenu(view, event);
      },
    }),
    EditorView.baseTheme({
      ".cm-tooltip.ds-selection-tooltip, .ds-studio .cm-tooltip": { zIndex: 40 },
      ".ds-capsule": {
        display: "inline-flex",
        gap: "2px",
        padding: "3px",
        "border-radius": "10px",
        background: "color-mix(in srgb, var(--dsw-alias-bg-layer-1, #fff) 92%, transparent)",
        "backdrop-filter": "blur(14px) saturate(1.25)",
        "-webkit-backdrop-filter": "blur(14px) saturate(1.25)",
        "box-shadow": "var(--dsw-elevation-panel, 0 8px 24px rgba(0,0,0,.12))",
        border: "1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))",
        "font-family": "inherit",
        "font-size": "12px",
      },
      ".ds-capsule-btn": {
        border: "0",
        "border-radius": "7px",
        padding: "3px 8px",
        "font-size": "12px",
        cursor: "pointer",
        background: "transparent",
        color: "var(--dsw-alias-label-primary, #111)",
        "white-space": "nowrap",
      },
      ".ds-capsule-btn:hover": { background: "var(--dsw-alias-interactive-bg-hover, rgba(38,49,72,.06))" },
      ".ds-context-menu": {
        position: "fixed",
        zIndex: 1000,
        display: "flex",
        "flex-direction": "column",
        "min-width": "180px",
        padding: "4px",
        "border-radius": "10px",
        background: "var(--dsw-alias-bg-layer-2, #fff)",
        color: "var(--dsw-alias-label-primary, #111)",
        border: "1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08))",
        "box-shadow": "0 10px 30px rgba(0,0,0,.16)",
        "font-family": "inherit",
        "font-size": "13px",
      },
      ".ds-context-item": {
        display: "block",
        width: "100%",
        padding: "7px 10px",
        "text-align": "left",
        border: "0",
        "border-radius": "6px",
        background: "transparent",
        color: "inherit",
        cursor: "pointer",
        "white-space": "nowrap",
      },
      ".ds-context-item:hover": { background: "var(--dsw-alias-interactive-bg-hover, rgba(38,49,72,.06))" },
    }),
  ];
}

export interface AnchorY {
  id: string;
  /** Pixels from the top of the scroll content; `null` when out of the viewport. */
  y: number | null;
  /** Whether an out-of-viewport anchor lies above the viewport. */
  above: boolean;
}

/** Exact DOM locations inside rendered widgets, scoped to their owning editor. */
export const widgetCommentRanges = new WeakMap<EditorView, Map<string, Range>>();

/** Measure each entry's y relative to the editor's scroll content (call inside requestMeasure). */
export function measureAnchors(view: EditorView, extra: Array<{ id: string; from: number; to: number }> = []): AnchorY[] {
  const scroll = view.scrollDOM;
  const scrollRect = scroll.getBoundingClientRect();
  const top = scrollRect.top - scroll.scrollTop;
  const vp = view.viewport;
  const out: AnchorY[] = [];
  const all: Array<{ id: string; from: number; to: number }> = [...view.state.field(commentsField).entries, ...extra];
  for (const entry of all) {
    const from = Math.min(entry.from, view.state.doc.length);
    const to = Math.min(entry.to, view.state.doc.length);
    if (to < vp.from) {
      out.push({ id: entry.id, y: null, above: true });
      continue;
    }
    if (from > vp.to) {
      out.push({ id: entry.id, y: null, above: false });
      continue;
    }
    const pos = Math.max(from, vp.from);
    const coords = widgetCommentRanges.get(view)?.get(entry.id)?.getClientRects()[0] ?? view.coordsAtPos(pos, 1);
    if (!coords) {
      out.push({ id: entry.id, y: null, above: from < vp.from });
      continue;
    }
    out.push({ id: entry.id, y: coords.top - top, above: false });
  }
  return out;
}

/** Lines of a resolved range, 1-based inclusive. */
export function rangeLines(view: EditorView, range: ResolvedRange): { from: number; to: number } {
  const doc = view.state.doc;
  const a = doc.lineAt(Math.min(range.from, doc.length)).number;
  const b = doc.lineAt(Math.min(Math.max(range.from, range.to - 1), doc.length - 1)).number;
  return { from: a, to: Math.max(a, b) };
}

