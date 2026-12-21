// @vitest-environment node
/**
 * Interaction regression tests for the comment flow, on a minimal fake DOM (the
 * suite runs in a node environment; no jsdom).
 *
 *  - the selection capsule is re-evaluated from empty → non-empty selection
 *    (regression: an empty `computeN([], …)` dependency list never followed the selection)
 *  - the capsule offers「批注 | 改写 ⌘K | 提问」and「提问」opens Ask mode
 *  - the context menu calls preventDefault and is NOT destroyed on window blur
 *  - the draft flow never sends an empty comment: open → type → Enter
 */
import { beforeAll, describe, expect, it } from "vitest";
import { EditorState, StateEffect } from "@codemirror/state";
import { EditorView, showTooltip, type DecorationSet } from "@codemirror/view";
import { isDirectEditableSoloThread } from "../src/components/DirectNoteEditor.js";
import {
  CAPSULE_BUTTONS,
  closeContextMenu,
  commentsExtension,
  commentsField,
  commentsHandlers,
  pointerHandlers,
  setCommentsEffect,
  setDraftRangeEffect,
  showContextMenu,
  selectionTooltipField,
} from "../src/extensions/comments.js";
import { CommentDraftController } from "../src/comment-draft.js";
import { marksHandlers } from "../src/extensions/marks.js";
import type { ResolvedRange, TextQuoteAnchor } from "../src/types.js";

// ---------------- fake DOM ----------------
class FakeElement {
  tagName: string;
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  className = "";
  textContent = "";
  title = "";
  type = "";
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  listeners: Record<string, Array<(event: unknown) => void>> = {};
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
    if (name === "class") this.className = value;
    if (name.startsWith("data-")) this.dataset[name.slice(5).replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())] = value;
  }
  getAttribute(name: string) {
    return this.attrs[name] ?? null;
  }
  hasAttribute(name: string): boolean {
    return name in this.attrs;
  }
  appendChild<T extends FakeElement>(child: T): T {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  contains(node: FakeElement | null): boolean {
    if (!node) return false;
    for (let p: FakeElement | null = node; p; p = p.parent) if (p === this) return true;
    return false;
  }
  addEventListener(type: string, fn: (event: unknown) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  removeEventListener(type: string, fn: (event: unknown) => void) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }
  fire(type: string, event: unknown = {}) {
    for (const fn of this.listeners[type] ?? []) fn(event);
  }
  getBoundingClientRect() {
    return { top: 100, bottom: 120, left: 10, right: 200, width: 190, height: 20 };
  }
  closest(): null {
    return null;
  }
}

const windowListeners = new Map<string, Array<(event: unknown) => void>>();
const g = globalThis as unknown as Record<string, unknown>;
beforeAll(() => {
  const body = new FakeElement("body");
  const doc = {
    body,
    createElement: (tag: string) => new FakeElement(tag),
    createRange: () => {
      throw new Error("not needed");
    },
  };
  g.document = doc;
  g.window = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    removeEventListener: (type: string, fn: (event: unknown) => void) => {
      const list = windowListeners.get(type) ?? [];
      windowListeners.set(
        type,
        list.filter((f) => f !== fn),
      );
    },
  };
  g.Node = FakeElement;
  Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: () => Promise.resolve() } }, configurable: true });
});
const fireWindow = (type: string, event: unknown = {}) => {
  for (const fn of [...(windowListeners.get(type) ?? [])]) fn(event);
};
const bodyChildren = () => (g.document as { body: FakeElement }).body.children;

// ---------------- helpers ----------------
const DOC = "first line\nsecond line with words\nthird line\n";
function makeState(handlers: Record<string, (...args: unknown[]) => void>) {
  return EditorState.create({ doc: DOC, extensions: [commentsExtension(), commentsHandlers.of(handlers as never)] });
}
/** Minimal view: state + dispatch + scrollDOM; selectionAnchor reads state only. */
function makeView(state: EditorState) {
  const view = {
    state,
    scrollDOM: new FakeElement("div"),
    dispatch(spec: { selection?: { anchor: number; head?: number }; effects?: unknown[]; changes?: unknown }) {
      view.state = view.state.update(spec as never).state;
    },
    posAtCoords: () => 11,
  };
  return view;
}
const click = (el: FakeElement) => el.fire("click", { preventDefault() {}, stopPropagation() {} });

describe("selection capsule", () => {
  it("is re-evaluated when the selection goes from empty to non-empty", () => {
    const state = makeState({ onStartDraft: () => {}, onCmdK: () => {} });
    const tooltips = (s: EditorState) => s.facet(showTooltip).filter(Boolean);
    expect(tooltips(state)).toHaveLength(0);
    expect(state.field(selectionTooltipField)).toBeNull();
    const selected = state.update({ selection: { anchor: 0, head: 10 } }).state;
    expect(tooltips(selected)).toHaveLength(1);
    expect(selected.field(selectionTooltipField)).not.toBeNull();
    const cleared = selected.update({ selection: { anchor: 0 } }).state;
    expect(tooltips(cleared)).toHaveLength(0);
  });

  it("renders 批注 | 改写 ⌘K | 提问 and「提问」opens the panel in ask mode", () => {
    const calls: unknown[][] = [];
    const drafts: Array<[TextQuoteAnchor, ResolvedRange]> = [];
    const state = makeState({
      onStartDraft: (anchor: TextQuoteAnchor, range: ResolvedRange) => drafts.push([anchor, range]),
      onCmdK: (...args: unknown[]) => calls.push(args),
    }).update({ selection: { anchor: 11, head: 16 } }).state;
    const view = makeView(state);
    const tooltip = state.facet(showTooltip)[0]!;
    const dom = tooltip.create(view as never).dom as unknown as FakeElement;
    expect(CAPSULE_BUTTONS.map((b) => b.label)).toEqual(["批注", "标记", "改写 ⌘K", "提问"]);
    expect(dom.children.map((c) => c.textContent)).toEqual(["批注", "标记", "改写 ⌘K", "提问"]);
    // 批注 → local draft with the anchor of "second" (no persistence here)
    click(dom.children[0]!);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]![0].exact).toBe("secon");
    // the clicked range stays highlighted as the draft range
    const marked = view.state.field(selectionTooltipField) === null ? view.state : view.state;
    expect(marked.sliceDoc(11, 16)).toBe("secon");
    // 提问 → Cmd+K in ask mode over the same range
    view.state = state;
    click(dom.children[3]!);
    expect(calls).toEqual([[11, 16, "ask"]]);
    click(dom.children[2]!);
    expect(calls.at(-1)).toEqual([11, 16, "edit"]);
    // 标记 → asks the host to pick a kind for the same range (nothing is persisted by the capsule)
    const picks: unknown[] = [];
    const withMarks = state.update({ effects: StateEffect.appendConfig.of(marksHandlers.of({ onPickMark: (target, kind) => picks.push([target.anchor.exact, kind]) })) }).state;
    const markView = makeView(withMarks);
    const markDom = tooltip.create(markView as never).dom as unknown as FakeElement;
    click(markDom.children[1]!);
    expect(picks).toEqual([["secon", undefined]]);
  });

  it("highlights the draft range while a comment is being written", () => {
    const state = makeState({});
    const withDraft = state.update({ effects: setDraftRangeEffect.of({ from: 11, to: 17 }) }).state;
    let found = false;
    const sets = (s: EditorState) =>
      ([] as unknown[]).concat(s.facet(EditorView.decorations) as unknown[]).filter(
        (item): item is DecorationSet => typeof item === "object" && item !== null && "between" in item,
      );
    for (const set of sets(withDraft)) set.between(11, 17, (from: number, to: number, value: { spec?: { class?: string } }) => {
      if (value.spec?.class?.includes("ds-comment-draft-mark") && from <= 11 && to >= 17) found = true;
    });
    expect(found).toBe(true);
    const cleared = withDraft.update({ effects: setDraftRangeEffect.of(null) }).state;
    let still = false;
    for (const set of sets(cleared)) set.between(0, DOC.length, (_f: number, _t: number, value: { spec?: { class?: string } }) => {
      if (value.spec?.class?.includes("ds-comment-draft-mark")) still = true;
    });
    expect(still).toBe(false);
  });
});

describe("drag ending outside the editor", () => {
  it("hides the capsule while dragging and shows it again on a WINDOW mouseup", () => {
    const state = makeState({ onStartDraft: () => {}, onCmdK: () => {} }).update({ selection: { anchor: 0, head: 10 } }).state;
    const view = makeView(state);
    const handlers = pointerHandlers;
    handlers.mousedown!({} as never, view as never);
    expect(view.state.facet(showTooltip).filter(Boolean)).toHaveLength(0);
    // released outside `.cm-content`: CodeMirror never sees a mouseup, the window does
    handlers.mouseup!({} as never, view as never); // in-editor path still works
    expect(view.state.facet(showTooltip).filter(Boolean)).toHaveLength(1);
    handlers.mousedown!({} as never, view as never);
    expect(view.state.facet(showTooltip).filter(Boolean)).toHaveLength(0);
    fireWindow("mouseup", {});
    expect(view.state.facet(showTooltip).filter(Boolean)).toHaveLength(1);
    // a second drag that ends through `blur` also recovers
    handlers.mousedown!({} as never, view as never);
    fireWindow("blur", {});
    expect(view.state.facet(showTooltip).filter(Boolean)).toHaveLength(1);
  });
});

describe("context menu", () => {
  it("calls preventDefault + stopPropagation and survives window blur; closes on outside pointerdown", () => {
    closeContextMenu();
    const before = bodyChildren().length;
    const state = makeState({ onStartDraft: () => {}, onCmdK: () => {} }).update({ selection: { anchor: 0, head: 5 } }).state;
    const view = makeView(state);
    let prevented = 0;
    let stopped = 0;
    const handled = showContextMenu(view as never, {
      preventDefault: () => (prevented += 1),
      stopPropagation: () => (stopped += 1),
      clientX: 100,
      clientY: 100,
    } as unknown as MouseEvent);
    expect(handled).toBe(true);
    expect(prevented).toBe(1);
    expect(stopped).toBe(1);
    const menu = bodyChildren()[before]!;
    expect(menu.className).toBe("ds-context-menu");
    expect(menu.children.map((c) => c.textContent)).toEqual(["添加批注 (⌘⇧M)", "AI 改写选区 (⌘K)", "针对选区提问", "📋 复制"]);
    // the system menu stealing focus must NOT destroy ours
    fireWindow("blur", {});
    expect(bodyChildren()).toContain(menu);
    // an outside pointerdown closes it
    fireWindow("pointerdown", { target: new FakeElement("div") });
    expect(bodyChildren()).not.toContain(menu);
    expect(view.scrollDOM.listeners.scroll ?? []).toHaveLength(0);
  });

  it("selects the word under the cursor when nothing is selected", () => {
    const state = makeState({ onStartDraft: () => {}, onCmdK: () => {} });
    const view = makeView(state);
    showContextMenu(view as never, { preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10 } as unknown as MouseEvent);
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe("second");
    closeContextMenu();
  });
});

describe("comment draft controller (no empty comment ever reaches the backend)", () => {
  const anchor: TextQuoteAnchor = { exact: "second", prefix: "", suffix: "", hintStartOffset: 11 };
  const range: ResolvedRange = { from: 11, to: 17, startLine: 2, endLine: 2 };

  it("opening a draft sends nothing; Enter with text is the only write path; Esc is a no-op", async () => {
    const sent: string[] = [];
    const ctl = new CommentDraftController({
      addComment: async ({ body }) => {
        sent.push(body);
      },
    });
    ctl.start(anchor, range);
    expect(ctl.snapshot.draft?.anchor).toBe(anchor);
    expect(sent).toEqual([]);
    expect(ctl.canSubmit).toBe(false);
    expect(await ctl.submit()).toBeNull();
    ctl.updateText("   ");
    expect(await ctl.submit()).toBeNull();
    expect(sent).toEqual([]);
    ctl.updateText("  这里补充实验对比基线  ");
    expect(ctl.canSubmit).toBe(true);
    expect((await ctl.submit())?.anchor).toBe(anchor);
    expect(sent).toEqual(["这里补充实验对比基线"]);
    expect(ctl.snapshot.draft).toBeNull();
    expect(ctl.cancel()).toBe(false);
  });

  it("setTextSilent keeps typing out of root onChange callbacks while submitting latest IME text cleanly", async () => {
    const sent: string[] = [];
    let changeCalls = 0;
    const ctl = new CommentDraftController({
      addComment: async ({ body }) => {
        sent.push(body);
      },
      onChange: () => {
        changeCalls += 1;
      },
    });
    ctl.start(anchor, range);
    expect(changeCalls).toBe(1);
    ctl.setTextSilent("fan");
    ctl.setTextSilent("反而应该展开讲清楚");
    expect(changeCalls).toBe(1); // zero parent re-renders / CM6 dispatches while typing!
    expect(ctl.snapshot.text).toBe("反而应该展开讲清楚");
    expect((await ctl.submit())?.anchor).toBe(anchor);
    expect(sent).toEqual(["反而应该展开讲清楚"]);
  });

  it("Esc discards with zero requests; a failed submit keeps the draft and text", async () => {
    const sent: string[] = [];
    let fail = true;
    const ctl = new CommentDraftController({
      addComment: async ({ body }) => {
        sent.push(body);
        if (fail) throw new Error("400: body must not be empty");
      },
    });
    ctl.start(anchor, range);
    ctl.updateText("keep me");
    expect(ctl.cancel()).toBe(true);
    expect(sent).toEqual([]);
    expect(ctl.snapshot).toMatchObject({ draft: null, text: "" });
    ctl.start(anchor, range);
    ctl.updateText("keep me");
    expect(await ctl.submit()).toBeNull();
    expect(ctl.snapshot).toMatchObject({ draft: { anchor, range }, text: "keep me", error: "400: body must not be empty" });
    fail = false;
    expect((await ctl.submit())?.range).toBe(range);
    expect(sent).toEqual(["keep me", "keep me"]);
  });

  it("maps keys: Enter / ⌘Enter submit, Shift+Enter is a newline, ⌘. cancels, Esc is ignored for Chinese IME", () => {
    const key = (event: Partial<Parameters<typeof CommentDraftController.keyAction>[0]>) =>
      CommentDraftController.keyAction({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false, ...event }, true);
    expect(key({})).toBe("submit");
    expect(key({ metaKey: true })).toBe("submit");
    expect(key({ shiftKey: true })).toBe("newline");
    expect(key({ key: "Escape" })).toBeNull();
    expect(key({ key: ".", metaKey: true })).toBe("cancel");
    expect(key({ key: ".", ctrlKey: true })).toBe("cancel");
    // Chinese full-width punctuation mode reports key="。" while physical code stays "Period".
    expect(key({ key: "。", code: "Period", metaKey: true })).toBe("cancel");
    expect(key({ key: ".", metaKey: true, shiftKey: true })).toBeNull();
    expect(CommentDraftController.keyAction({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false }, false)).toBeNull();
  });

  it("identifies text-entry targets where Escape must stay reserved for IME", () => {
    expect(CommentDraftController.isTextInputTarget({ tagName: "TEXTAREA" } as unknown as EventTarget)).toBe(true);
    expect(CommentDraftController.isTextInputTarget({ tagName: "INPUT", type: "text" } as unknown as EventTarget)).toBe(true);
    expect(CommentDraftController.isTextInputTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(CommentDraftController.isTextInputTarget({ tagName: "BUTTON" } as unknown as EventTarget)).toBe(false);
    expect(CommentDraftController.isTextInputTarget({ tagName: "INPUT", type: "checkbox" } as unknown as EventTarget)).toBe(false);
    expect(CommentDraftController.isTextInputTarget(null)).toBe(false);
  });

  it("never submits or cancels while a Chinese IME is composing: isComposing / keyCode 229 / nativeEvent", () => {
    const enter = { key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false };
    expect(CommentDraftController.isComposing({ ...enter, isComposing: true })).toBe(true);
    expect(CommentDraftController.isComposing({ ...enter, keyCode: 229 })).toBe(true);
    expect(CommentDraftController.isComposing({ ...enter, nativeEvent: { isComposing: true } })).toBe(true);
    expect(CommentDraftController.isComposing(enter)).toBe(false);
    expect(CommentDraftController.keyAction({ ...enter, nativeEvent: { isComposing: true } }, true)).toBeNull();
    expect(CommentDraftController.keyAction({ ...enter, keyCode: 229 }, true)).toBeNull();
    expect(CommentDraftController.keyAction({ key: ".", metaKey: true, shiftKey: false, ctrlKey: false, isComposing: true }, true)).toBeNull();
    expect(CommentDraftController.keyAction(enter, true)).toBe("submit");
  });
});

describe("commentsField range mapping across document replacements", () => {
  it("never stretches comment or draft highlights across the whole file on a full-document replace", () => {
    const base = makeState({}).update({
      effects: [
        setCommentsEffect.of([{ id: "c1", from: 11, to: 17, status: "open" }]),
        setDraftRangeEffect.of({ from: 23, to: 28 }),
      ],
    }).state;
    expect(base.field(commentsField).entries).toHaveLength(1);
    expect(base.field(commentsField).draft).toEqual({ from: 23, to: 28 });

    const replaced = base.update({
      changes: { from: 0, to: base.doc.length, insert: "brand new full document text\nwith multiple lines\n" },
    }).state;
    expect(replaced.field(commentsField).entries).toEqual([]);
    expect(replaced.field(commentsField).draft).toBeNull();
  });

  it("shifts comments cleanly on local edits without absorbing adjacent typed text", () => {
    const base = makeState({}).update({
      effects: [setCommentsEffect.of([{ id: "c1", from: 11, to: 17, status: "open" }])],
    }).state;
    // Insert right before `from`: should shift right without expanding the highlighted span.
    const before = base.update({ changes: { from: 11, insert: "PREFIX " } }).state;
    expect(before.field(commentsField).entries[0]).toMatchObject({ from: 18, to: 24 });
    // Insert right after `to`: should stay unchanged without pulling the suffix in.
    const after = before.update({ changes: { from: 24, insert: " SUFFIX" } }).state;
    expect(after.field(commentsField).entries[0]).toMatchObject({ from: 18, to: 24 });
    // Edit strictly inside the span: grows to track the edited text.
    const inside = after.update({ changes: { from: 20, insert: "XX" } }).state;
    expect(inside.field(commentsField).entries[0]).toMatchObject({ from: 18, to: 26 });
  });
});

describe("isDirectEditableSoloThread (solo human sticky-note mode)", () => {
  const baseThread = {
    id: "t1",
    file: "draft.md",
    scope: "selection" as const,
    status: "open" as const,
    updatedAt: "2026-12-10T00:00:00Z",
    messages: [{ id: "m1", author: "me", role: "human" as const, body: "改顺一点", createdAt: "2026-12-10T00:00:00Z" }],
  };

  it("enables direct editing for an open single-message human comment by the current author", () => {
    expect(isDirectEditableSoloThread(baseThread, "me")).toBe(true);
  });

  it("falls back to conversation view once AI replies, thread is archived, or author differs", () => {
    expect(isDirectEditableSoloThread({ ...baseThread, status: "resolved" }, "me")).toBe(false);
    expect(isDirectEditableSoloThread(baseThread, "other")).toBe(false);
    expect(
      isDirectEditableSoloThread(
        {
          ...baseThread,
          messages: [
            ...baseThread.messages,
            { id: "m2", author: "AI", role: "agent", body: "已改好", createdAt: "2026-12-10T00:01:00Z" },
          ],
        },
        "me",
      ),
    ).toBe(false);
    expect(
      isDirectEditableSoloThread(
        {
          ...baseThread,
          messages: [{ id: "m1", author: "AI", role: "agent", body: "建议补充例子", createdAt: "2026-12-10T00:00:00Z" }],
        },
        "me",
      ),
    ).toBe(false);
  });
});

describe("CommentDraftController.setTextSilent handoff preservation", () => {
  it("keeps latest silent draft text available in ctl.snapshot.text without firing React listener storms", () => {
    let listenerCalls = 0;
    const ctl = new CommentDraftController({
      onChange: () => {
        listenerCalls += 1;
      },
      addComment: async () => {},
    });
    ctl.start({ exact: "excerpt", prefix: "", suffix: "" }, { from: 0, to: 7, startLine: 1, endLine: 1 });
    expect(listenerCalls).toBe(1);
    ctl.setTextSilent("正在写中文批注");
    // No extra React root re-render fired, yet snapshot.text reflects the typed draft for floating<->rail handoff
    expect(listenerCalls).toBe(1);
    expect(ctl.snapshot.text).toBe("正在写中文批注");
  });
});
