/**
 * Highlighter marks: persistent attributes of the text (no lifecycle, nothing to resolve).
 *
 *  - `marksField`: StateField<DecorationSet> of `Decoration.mark` (`ds-mark ds-mark-<kind>`,
 *    `data-mark-id`), mapped through `tr.changes` on every edit like the comment marks.
 *  - `marksHandlers`: how the host reacts — pick a kind for a selection, open a mark's card.
 *  - Shortcuts `Mod-Shift-1/2/3` mark the selection (or the word under the caret) directly.
 */
import { Facet, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, keymap, type DecorationSet } from "@codemirror/view";
import { buildAnchor } from "../anchor.js";
import { MARK_KINDS, type MarkKind, type ResolvedRange, type TextQuoteAnchor } from "../types.js";

export interface MarkEntry {
  id: string;
  from: number;
  to: number;
  kind: MarkKind;
  note?: string;
}

export const setMarksEffect = StateEffect.define<MarkEntry[]>();
export const setMarksVisibleEffect = StateEffect.define<boolean>();
/** Choose which mark kinds are visually shown (marks themselves always stay available to AI). */
export const setMarksVisibleKindsEffect = StateEffect.define<readonly MarkKind[]>();
/** The mark whose card is open (drawn stronger). */
export const setActiveMarkEffect = StateEffect.define<string | null>();

export interface MarksHandlers {
  /** User chose「标记」for a selection: pick a kind (and optionally a reason). `kind` is set when a shortcut already chose it. */
  onPickMark?: (target: MarkTarget, kind?: MarkKind) => void;
  /** User clicked an existing mark. */
  onOpenMark?: (id: string) => void;
}

export interface MarkTarget {
  anchor: TextQuoteAnchor;
  range: ResolvedRange;
}

export const marksHandlers = Facet.define<MarksHandlers, MarksHandlers>({
  combine: (values) => values[values.length - 1] ?? {},
});

/** Every mark overlapping [from, to), strongest kind first. */
export function marksInRange(state: EditorState, from: number, to: number): MarkEntry[] {
  const field = state.field(marksField, false);
  if (!field) return [];
  return field.entries
    .filter((mark) => mark.to > mark.from && mark.from < to && mark.to > from)
    .sort((a, b) => MARK_KINDS.indexOf(a.kind) - MARK_KINDS.indexOf(b.kind) || a.from - b.from);
}

function buildDecorations(entries: MarkEntry[], active: string | null, visibleKinds: ReadonlySet<MarkKind>): DecorationSet {
  const ranges = entries
    .filter((entry) => entry.to > entry.from && visibleKinds.has(entry.kind))
    .sort((a, b) => a.from - b.from || a.to - b.to)
    .map((entry) => {
      const cls = ["ds-mark", `ds-mark-${entry.kind}`, entry.id === active ? "ds-mark-active" : ""].filter(Boolean).join(" ");
      return Decoration.mark({ class: cls, attributes: entry.note ? { "data-mark-id": entry.id, title: entry.note } : { "data-mark-id": entry.id } }).range(entry.from, entry.to);
    });
  return Decoration.set(ranges, true);
}

export const marksField = StateField.define<{ entries: MarkEntry[]; active: string | null; visible: boolean; visibleKinds: Set<MarkKind>; decorations: DecorationSet }>({
  create: () => ({ entries: [], active: null, visible: true, visibleKinds: new Set<MarkKind>(MARK_KINDS), decorations: Decoration.none }),
  update(value, tr) {
    let { entries, active, visibleKinds } = value;
    let rebuild = false;
    for (const effect of tr.effects) {
      if (effect.is(setMarksEffect)) {
        entries = effect.value;
        rebuild = true;
      } else if (effect.is(setMarksVisibleEffect)) {
        visibleKinds = new Set<MarkKind>(effect.value ? MARK_KINDS : []);
        rebuild = true;
      } else if (effect.is(setMarksVisibleKindsEffect)) {
        visibleKinds = new Set<MarkKind>(effect.value);
        rebuild = true;
      } else if (effect.is(setActiveMarkEffect)) {
        active = effect.value;
        rebuild = true;
      }
    }
    if (tr.docChanged) {
      if (entries.length === 0 && !rebuild) return value;
      const length = tr.newDoc.length;
      let dropped = false;
      const nextEntries: MarkEntry[] = [];
      for (const entry of entries) {
        const from = Math.min(tr.changes.mapPos(entry.from, 1), length);
        const to = Math.min(tr.changes.mapPos(entry.to, -1), length);
        if (from >= to) {
          dropped = true;
          continue;
        }
        // Only compare text slices when the edit actually touched this mark's range.
        if (tr.changes.touchesRange(entry.from, entry.to) && tr.startState.sliceDoc(entry.from, entry.to) !== tr.newDoc.sliceString(from, to)) {
          dropped = true;
          continue;
        }
        nextEntries.push({ ...entry, from, to });
      }
      entries = nextEntries;
      if (!rebuild && !dropped) {
        const visible = visibleKinds.size > 0;
        return { entries, active, visible, visibleKinds, decorations: visible ? value.decorations.map(tr.changes) : Decoration.none };
      }
      rebuild = true;
    }
    if (!rebuild) return value;
    const visible = visibleKinds.size > 0;
    return { entries, active, visible, visibleKinds, decorations: visible ? buildDecorations(entries, active, visibleKinds) : Decoration.none };
  },
  provide: (field) => EditorView.decorations.from(field, (state) => state.decorations),
});

/** Mark the current selection (or the word under the caret) with `kind`, without asking for a reason. */
export function applyMarkKind(view: EditorView, kind: MarkKind): boolean {
  const handlers = view.state.facet(marksHandlers);
  if (!handlers.onPickMark) return false;
  const sel = view.state.selection.main;
  let from = sel.from;
  let to = sel.to;
  if (sel.empty) {
    const word = view.state.wordAt(sel.head);
    if (!word) return false;
    from = word.from;
    to = word.to;
  }
  const { anchor, range } = buildAnchor(view.state.doc.toString(), from, to);
  handlers.onPickMark({ anchor, range }, kind);
  return true;
}

const markKeymap = keymap.of([
  ...MARK_KINDS.map((kind, index) => ({ key: `Mod-Shift-${index + 1}`, run: (view: EditorView) => applyMarkKind(view, kind) })),
]);

/** All mark-related editor extensions (source and live-preview text runs). */
export function marksExtension(): Extension {
  return [
    marksField,
    markKeymap,
    EditorView.domEventHandlers({
      mousedown(event, view) {
        const target = event.target as HTMLElement | null;
        const mark = target?.closest?.("[data-mark-id]") as HTMLElement | null;
        const id = mark?.dataset.markId;
        if (!id) return false;
        view.dispatch({ effects: setActiveMarkEffect.of(id) });
        view.state.facet(marksHandlers).onOpenMark?.(id);
        return false;
      },
    }),
  ];
}
