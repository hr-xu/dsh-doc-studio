/**
 * Highlighter marks (state level, no DOM):
 *  - `marksField` draws one mark decoration per entry and follows edits
 *  - `marksInRange` / `marksForPrompt` turn entries into what the model receives
 *  - `buildPointer` appends marks to the「与 AI 讨论」pointer as signals, not tasks
 */
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { marksField, marksExtension, setMarksEffect, setMarksVisibleEffect, setMarksVisibleKindsEffect, type MarkEntry } from "../src/extensions/marks.js";
import { marksForPrompt } from "../src/extensions/cmd-k.js";
import { buildPointer, buildPointerPrompt } from "../src/pointer.js";
import type { Mark } from "../src/types.js";

const DOC = "Intro line.\nWe suggest rolling out now.\nOnly 40 requests were collected.\n";

function stateOf(entries: MarkEntry[], doc = DOC): EditorState {
  return EditorState.create({ doc, extensions: marksExtension() }).update({ effects: setMarksEffect.of(entries) }).state;
}

const decos = (state: EditorState) => {
  const out: Array<{ from: number; to: number; cls: string; id: string }> = [];
  state.field(marksField).decorations.between(0, state.doc.length, (from, to, value) => {
    out.push({ from, to, cls: String(value.spec.class), id: String(value.spec.attributes["data-mark-id"]) });
  });
  return out;
};

describe("marksField", () => {
  it("draws each entry with its kind class and id; empty (orphaned) entries draw nothing", () => {
    const state = stateOf([
      { id: "k_1", from: 23, to: 31, kind: "like", note: "punchy" }, // "rolling "
      { id: "k_2", from: 45, to: 56, kind: "note" }, // "40 requests"
      { id: "k_3", from: 7, to: 7, kind: "keep" },
    ]);
    expect(decos(state)).toEqual([
      { from: 23, to: 31, cls: "ds-mark ds-mark-like", id: "k_1" },
      { from: 45, to: 56, cls: "ds-mark ds-mark-note", id: "k_2" },
    ]);
  });

  it("follows edits like the text does", () => {
    const before = stateOf([{ id: "k_1", from: 23, to: 31, kind: "keep" }]); // "rolling "
    // the first line ("Intro line.\n", 12 chars) is removed in front of the mark
    const after = before.update({ changes: { from: 0, to: 12 } }).state;
    expect(after.doc.sliceString(11, 19)).toBe("rolling ");
    expect(decos(after)).toEqual([{ from: 11, to: 19, cls: "ds-mark ds-mark-keep", id: "k_1" }]);
  });
});

describe("marksForPrompt", () => {
  it("quotes the current text with 1-based lines and flags marks inside the selection", () => {
    const state = stateOf([
      { id: "k", from: 35, to: 39, kind: "keep" }, // "now."
      { id: "n", from: 45, to: 56, kind: "note", note: "sample size matters" }, // "40 requests" (line 3)
      { id: "far", from: 0, to: 5, kind: "keep" }, // "Intro"
    ]);
    // strongest kind first, then by position; "Intro" lies outside the selection
    expect(marksForPrompt(state, DOC, 0, DOC.length, 35, 50).map((m) => [m.kind, m.quote, m.startLine, m.insideSelection])).toEqual([
      ["keep", "Intro", 1, false],
      ["keep", "now.", 2, true],
      ["note", "40 requests", 3, true],
    ]);
    const hidden = state.update({ effects: setMarksVisibleEffect.of(false) }).state;
    expect(decos(hidden)).toEqual([]);
    expect(marksForPrompt(hidden, DOC, 0, DOC.length, 35, 50)).toEqual(marksForPrompt(state, DOC, 0, DOC.length, 35, 50));
    // per-kind filter hides only deselected kinds visually, while keeping all kinds in AI prompts
    const onlyNote = state.update({ effects: setMarksVisibleKindsEffect.of(["note"]) }).state;
    expect(decos(onlyNote).map((d) => d.id)).toEqual(["n"]);
    expect(marksForPrompt(onlyNote, DOC, 0, DOC.length, 35, 50)).toEqual(marksForPrompt(state, DOC, 0, DOC.length, 35, 50));
    // only marks overlapping the context window go out
    expect(marksForPrompt(state, DOC, 0, 20, 0, 5).map((m) => m.quote)).toEqual(["Intro"]);
  });
});

describe("buildPointer with marks", () => {
  const mark = (patch: Partial<Mark>): Mark => ({
    id: "k_1",
    file: "paper.md",
    kind: "like",
    anchor: { exact: "We suggest rolling out now.", prefix: "", suffix: "" },
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    resolvedRange: { from: 12, to: 41, startLine: 2, endLine: 2 },
    ...patch,
  });
  const threads = [{
    id: "c_1", file: "paper.md", scope: "selection" as const,
    anchor: { exact: "Only 40", prefix: "", suffix: "" },
    status: "open" as const,
    messages: [{ id: "m_1", author: "user", role: "human" as const, body: "is this enough?", createdAt: "2026-12-08T00:00:00.000Z" }],
    updatedAt: "2026-12-08T00:00:00.000Z",
  }];

  it("appends the marks as signals grouped by kind, with lines and notes, and points at marks_list", () => {
    const text = buildPointerPrompt({
      workdir: "/w", file: "paper.md", threads,
      marks: [mark({ note: "punchy" }), mark({ id: "k_2", kind: "keep" }), mark({ id: "k_3", kind: "note", orphaned: true }), mark({ id: "k_4", kind: "note" })],
    });
    expect(text).toContain("它们是信号，不是待办");
    expect(text).toContain("先用 marks_list");
    expect(text.indexOf("【保留】")).toBeLessThan(text.indexOf("【佳作】"));
    expect(text).toContain("【保留】共 1 处——原文一字不改");
    expect(text).toContain("【佳作】共 1 处——按这种风格写新内容");
    expect(text).toContain("-  (L2) We suggest rolling out now. —— punchy");
    expect(text).toContain("【留意】共 1 处");
    expect(text).toContain("另有 1 处标记的原文位置已变化");
    const pointer = buildPointer({ workdir: "/w", file: "paper.md", threads, marks: [mark({})] });
    expect(pointer.summary.label).toBe("批注 ×1 · 标记 ×1");
  });

  it("adds nothing without marks, and nothing for the suggestion intent", () => {
    expect(buildPointerPrompt({ workdir: "/w", file: "paper.md", threads })).not.toContain("荧光笔");
    expect(buildPointerPrompt({ workdir: "/w", file: "paper.md", threads, marks: [mark({})], intent: "suggest" })).not.toContain("荧光笔");
  });

  it("supports 0-comment actionable marks (ai_tone / rewrite) and appends the 1-line human edit reminder", () => {
    const prompt = buildPointerPrompt({
      workdir: "/w",
      file: "paper.md",
      threads: [],
      marks: [
        mark({ id: "k_ai", kind: "ai_tone", anchor: { exact: "This paradigm empowers everything.", prefix: "", suffix: "" } }),
        mark({ id: "k_rw", kind: "rewrite", note: "too vague", anchor: { exact: "It works very well.", prefix: "", suffix: "" } }),
        mark({ id: "k_like", kind: "like", anchor: { exact: "Macro-F1 rises by 16.09%.", prefix: "", suffix: "" } }),
      ],
      humanEdits: {
        baseSnapshotId: "snap_base01",
        addedLines: 4,
        removedLines: 2,
        changedLineRanges: ["L12-L15"],
      },
    });
    expect(prompt).toContain("【待修改内容】");
    expect(prompt).toContain("【AI 味重】共 1 处");
    expect(prompt).toContain("【需重写】共 1 处");
    expect(prompt).toContain("【佳作】共 1 处");
    expect(prompt).toContain("doc_history_read");
    expect(prompt).toContain("snap_base01");
    expect(prompt).not.toContain("comments_list");

    const ptr = buildPointer({
      workdir: "/w",
      file: "paper.md",
      threads: [],
      marks: [mark({ id: "k_ai", kind: "ai_tone" })],
    });
    expect(ptr.summary.label).toBe("待改标记 ×1");
    expect(prompt).toContain('file="paper.md"');
  });

  it("tags multi-file threads/marks with [file], harmonizes discuss+actionable wording, and reports omitted marks over 40", () => {
    const multiPrompt = buildPointerPrompt({
      workdir: "/w",
      file: "main.tex",
      intent: "discuss",
      threads: [
        {
          ...threads[0]!,
          file: "sections/method.tex",
        },
      ],
      marks: [
        ...Array.from({ length: 42 }, (_, i) =>
          mark({
            id: `k_ai_${i}`,
            file: i === 0 ? "sections/intro.tex" : "main.tex",
            kind: "ai_tone",
            anchor: { exact: `AI phrase ${i}`, prefix: "", suffix: "" },
          }),
        ),
      ],
    });
    expect(multiPrompt).toContain("[sections/method.tex]");
    expect(multiPrompt).toContain("[sections/intro.tex]");
    expect(multiPrompt).toContain("同时针对下文标出的【待修改内容】直接改写对应段落");
    expect(multiPrompt).toContain("余下 2 处请调 marks_list 查看");
  });

  it("inlines compact substantive human edit diffs directly and upgrades fence when diff contains triple backticks", () => {
    const inlinePrompt = buildPointerPrompt({
      workdir: "/w",
      file: "paper.md",
      threads,
      humanEdits: {
        baseSnapshotId: "snap_small",
        addedLines: 1,
        removedLines: 1,
        changedLineRanges: ["L4"],
        inlineDiff: "--- paper.md@snap_small\n+++ paper.md (current)\n@@ -4,1 +4,1 @@\n-```ts\n+具体结果快了一倍。",
      },
    });
    expect(inlinePrompt).toContain("````diff");
    expect(inlinePrompt).toContain("+具体结果快了一倍。");
    expect(inlinePrompt).toContain("对齐这种口吻与表达习惯");
    expect(inlinePrompt).not.toContain("doc_history_read");
  });
});
